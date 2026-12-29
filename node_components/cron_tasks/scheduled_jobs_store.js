/*
 * Storage for scheduled jobs.
 *
 * Local mode (default): jobs are kept in the local NeDB config database, exactly as before.
 *
 * Cluster mode (STATIC_SCHEDULED_JOBS_CLUSTER_ENABLE == "true"): jobs are kept in a shared "quorum" folder,
 * so every webinterface of a FFAStrans farm sees and edits the same jobs. Each scheduled execution (slot)
 * is claimed by creating a claim file exclusively; the file server lets exactly one host succeed,
 * so a slot runs on one host only, and any host that is alive takes over when another one is down.
 *
 * Quorum layout:
 *   jobs\<id>.json              job definition, written when a user saves the job
 *   state\<id>.json             runtime fields (last_start, next_start, ...), written by the schedulers
 *   claims\<id>\<slot>.claim    created exclusively by the host that executes the slot
 */
const fs = require("fs");
const fsp = fs.promises;
const os = require("os");
const path = require("path");
const moment = require("moment");
const logfactory = require("../../shared_modules/logger");

const logger = logfactory.getLogger("scheduler");

//written by the schedulers. In cluster mode they live in state\ and never in jobs\
const RUNTIME_FIELDS = ["last_start", "last_end", "next_start", "last_message", "error_list", "last_pid", "last_job_id", "last_host"];
//a user save must not overwrite these with the (possibly outdated) values the browser sends
const SAVE_PROTECTED_FIELDS = ["last_start", "next_start", "last_message", "error_list"];
const CLAIM_RETENTION_DAYS = 7;
const SLOT_FORMAT = "YYYYMMDD_HHmmss";
const HOSTNAME = os.hostname();

module.exports = {
    isCluster,
    list: async () => isCluster() ? clusterList() : localList(),
    get: async (id) => isCluster() ? clusterGet(id) : localGet(id),
    save: async (job) => isCluster() ? clusterSave(job) : localSave(job),
    update: async (id, field, value) => isCluster() ? clusterUpdate(id, { [field]: value }) : localUpdate(id, { [field]: value }),
    remove: async (id) => isCluster() ? clusterRemove(id) : localRemove(id),
    claim,
};

function isCluster() {
    return String(global.config.STATIC_SCHEDULED_JOBS_CLUSTER_ENABLE) == "true";
}

/* ---------------- local NeDB backend ---------------- */

async function localList() {
    const docs = await global.db.config.findAsync({ "scheduled_jobs": { $exists: true } });
    return docs.map(doc => doc.scheduled_jobs);
}

async function localGet(id) {
    const docs = await global.db.config.findAsync({ "scheduled_jobs.id": id });
    return docs.length ? docs[0].scheduled_jobs : null;
}

async function localSave(job) {
    //preserve existing fields that are not overwritten by the save action
    let existing = await localGet(job.id);
    if (existing) {
        for (const property in job) {
            if (SAVE_PROTECTED_FIELDS.includes(property))
                continue;
            existing[property] = job[property];
        }
    } else {
        existing = job;
    }
    await global.db.config.updateAsync({ "scheduled_jobs.id": existing.id }, { $set: { "scheduled_jobs": existing } }, { upsert: true, multi: false });
    global.db.config.compactDatafile(); //deletes unused stuff from DB file
}

async function localUpdate(id, fields) {
    const setObject = {};
    for (const field in fields)
        setObject["scheduled_jobs." + field] = fields[field];
    await global.db.config.updateAsync({ "scheduled_jobs.id": id }, { $set: setObject }, { upsert: false, multi: false });
    global.db.config.compactDatafile(); //deletes unused stuff from DB file
}

async function localRemove(id) {
    return global.db.config.removeAsync({ "scheduled_jobs.id": id }, { multi: false });
}

/* ---------------- cluster (shared quorum folder) backend ---------------- */

function quorumPath() {
    //empty means: next to the FFAStrans installation, which all farm hosts reach by the same path anyway
    return global.config.STATIC_SCHEDULED_JOBS_QUORUM || path.join(global.config.STATIC_FFASTRANS_PATH, "webinterface_scheduler_quorum");
}

function jobFile(id) { return path.join(quorumPath(), "jobs", safeId(id) + ".json"); }
function stateFile(id) { return path.join(quorumPath(), "state", safeId(id) + ".json"); }
function claimDir(id) { return path.join(quorumPath(), "claims", safeId(id)); }

function safeId(id) {
    return String(id).replace(/[^A-Za-z0-9._-]/g, "_");
}

function pick(obj, fields) {
    const out = {};
    for (const field of fields)
        if (field in obj) out[field] = obj[field];
    return out;
}

function omit(obj, fields) {
    const out = { ...obj };
    for (const field of fields) delete out[field];
    return out;
}

const sleep = (ms) => new Promise(resolve => setTimeout(resolve, ms));

//SMB can briefly refuse access while another host replaces the file, so retry a few times
async function withRetry(fn) {
    for (let attempt = 1; ; attempt++) {
        try {
            return await fn();
        } catch (ex) {
            const transient = ["EBUSY", "EPERM", "EACCES"].includes(ex.code) || ex instanceof SyntaxError;
            if (!transient || attempt >= 5) throw ex;
            await sleep(100 * attempt);
        }
    }
}

async function readJson(file) {
    try {
        return await withRetry(async () => JSON.parse(await fsp.readFile(file, "utf8")));
    } catch (ex) {
        if (ex.code == "ENOENT") return null;
        throw ex;
    }
}

//like readJson, but a missing file is retried for a moment: while another host renames its temp file over the
//target, SMB can briefly report the target as not existing. Treating that as "no state" made an update write only
//its own field and wipe the rest (e.g. last_start, after which the job never became due again).
async function readJsonExisting(file) {
    for (let attempt = 1; ; attempt++) {
        const obj = await readJson(file);
        if (obj || attempt >= 5) return obj; //still missing: genuinely new (e.g. job saved but never run)
        await sleep(100 * attempt);
    }
}

//write to a temp file and rename it over the target, so other hosts never read a half written file
async function writeJson(file, obj) {
    const tmp = file + "." + HOSTNAME + "." + process.pid + ".tmp";
    await fsp.writeFile(tmp, JSON.stringify(obj, null, 2));
    await withRetry(() => fsp.rename(tmp, file));
}

let m_ensuredQuorum = null;
async function ensureQuorum() {
    const quorum = quorumPath();
    if (m_ensuredQuorum == quorum) return;
    await fsp.mkdir(path.join(quorum, "state"), { recursive: true });
    await fsp.mkdir(path.join(quorum, "claims"), { recursive: true });
    try {
        await fsp.mkdir(path.join(quorum, "jobs")); //not recursive: exactly one host succeeds and seeds the new quorum
        const localJobs = await localList();
        logger.info("Created scheduled jobs quorum " + quorum + ", seeding it with " + localJobs.length + " jobs from the local database");
        for (const job of localJobs) {
            await writeJson(jobFile(job.id), omit(job, RUNTIME_FIELDS));
            await writeJson(stateFile(job.id), pick(job, RUNTIME_FIELDS));
        }
    } catch (ex) {
        if (ex.code != "EEXIST") throw ex;
    }
    m_ensuredQuorum = quorum;
}

async function clusterGet(id) {
    await ensureQuorum();
    const definition = await readJson(jobFile(id));
    if (!definition) return null;
    return { ...definition, ...(await readJson(stateFile(id))) };
}

async function clusterList() {
    await ensureQuorum();
    const files = await fsp.readdir(path.join(quorumPath(), "jobs"));
    const jobs = [];
    for (const file of files.filter(f => f.endsWith(".json"))) {
        const job = await clusterGet(path.basename(file, ".json"));
        if (job) jobs.push(job); //null: deleted by another host meanwhile
    }
    return jobs;
}

async function clusterSave(job) {
    await ensureQuorum();
    const existing = await readJson(jobFile(job.id)) || {};
    await writeJson(jobFile(job.id), omit({ ...existing, ...job }, RUNTIME_FIELDS));
}

//updates are read-modify-write; run them one after another per job so this host does not lose its own updates
//(NeDB does the same internally in local mode)
const m_updateQueues = {};
function clusterUpdate(id, fields) {
    const queued = (m_updateQueues[id] || Promise.resolve()).catch(() => { }).then(() => clusterUpdateNow(id, fields));
    m_updateQueues[id] = queued;
    return queued;
}

async function clusterUpdateNow(id, fields) {
    await ensureQuorum();
    if (!fs.existsSync(jobFile(id))) return; //job was deleted, do not leave an orphaned state behind
    const definitionFields = omit(fields, RUNTIME_FIELDS);
    if (Object.keys(definitionFields).length)
        await writeJson(jobFile(id), { ...(await readJson(jobFile(id))), ...definitionFields });
    const stateFields = pick(fields, RUNTIME_FIELDS);
    if (Object.keys(stateFields).length)
        await writeJson(stateFile(id), { ...(await readJsonExisting(stateFile(id))), ...stateFields });
}

async function clusterRemove(id) {
    await ensureQuorum();
    let removed = 1;
    await fsp.unlink(jobFile(id)).catch(ex => { if (ex.code == "ENOENT") removed = 0; else throw ex; });
    await fsp.rm(stateFile(id), { force: true });
    await fsp.rm(claimDir(id), { recursive: true, force: true });
    return removed;
}

/**
 * Decides whether this host executes the given slot of the job.
 * Local mode: always true. Cluster mode: true for exactly one host per slot.
 * @param {object} job the scheduled job
 * @param {Date} slot the due cron time the job is executed for
 */
async function claim(job, slot) {
    if (!isCluster()) return true;
    const dir = claimDir(job.id);
    await fsp.mkdir(dir, { recursive: true });
    const slotName = moment(slot).format(SLOT_FORMAT);
    let handle;
    try {
        handle = await fsp.open(path.join(dir, slotName + ".claim"), "wx"); //exclusive create, decided by the file server
    } catch (ex) {
        if (ex.code != "EEXIST") throw ex;
        //another host executes this slot. Make sure the shared last_start is past the slot, otherwise
        //(e.g. after two hosts wrote the state at the same moment) all hosts would re-evaluate this slot forever
        const current = await clusterGet(job.id);
        if (current && !(new Date(current.last_start) >= slot))
            await clusterUpdate(job.id, { last_start: moment(slot).format("YYYY-MM-DD HH:mm:ss") });
        return false;
    }
    try {
        await handle.writeFile(JSON.stringify({ host: HOSTNAME, pid: process.pid, claimed: new Date().toISOString() }));
    } finally {
        await handle.close();
    }
    logger.info("Claimed slot " + slotName + " of scheduled job " + job.job_name);
    await clusterUpdate(job.id, { last_host: HOSTNAME, last_message: "Started on " + HOSTNAME + " " + moment().format("YYYY-MM-DD HH:mm:ss") });
    await removeOldClaims(dir);
    return true;
}

async function removeOldClaims(dir) {
    const cutoff = moment().subtract(CLAIM_RETENTION_DAYS, "days").format(SLOT_FORMAT);
    for (const file of await fsp.readdir(dir)) {
        if (file.endsWith(".claim") && file < cutoff)
            await fsp.rm(path.join(dir, file), { force: true });
    }
}
