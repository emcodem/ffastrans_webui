const store = require("../cron_tasks/scheduled_jobs_store");

module.exports = function(app, passport){
    passport.authenticate('local-login');
    //list all
	app.get('/scheduledjobs', async (req, res) => {
		try{
			var jobs = await store.list();
            res.writeHead(200,{"Content-Type" : "application/JSON"});
            res.write(JSON.stringify(jobs.map(job => ({"scheduled_jobs": job}))));//output json array to client
            res.end();
		}catch (ex){
                console.log("ERROR: unxepected error listing scheduled jobs: " + ex);
                res.status(500);//Send error response here
                res.end("Could not list scheduled jobs: " + ex.message);
		}
	});


    //SAVE back to database
    app.post('/scheduledjobs', async (req, res) => {
            var job = {};
            try{
                job = JSON.parse(req.body['job']);
                console.log("Saving Scheduled Job",job)
            }catch(ex){
                console.error("Error parsing POST request for scheduledjobs: ",ex);
            }
            try{
                await store.save(job); //preserves existing fields that are not overwritten by save action
                res.writeHead(200,{"Content-Type" : "application/JSON"});
                res.write(JSON.stringify("{'success':'true'}"));//output json array to client
                res.end();
            }catch(err){
                console.error("FATAL ERROR; could not save job to database, " + err);
                console.log(job);
                res.status(500);//Send error response here
                res.end("Could not save scheduled job: " + err.message);
            }
    })
    
    //start job NOW
	app.post('/immediateexecute', async (req, res) => {
		try{
            console.log("start: " + req.body.jobid + " from client: " + req.body.socketid)
            var pid = await global.jobScheduler.executeImmediate(req.body.jobid,req.body.socketid)
            res.writeHead(200,{"Content-Type" : "application/JSON"});
            res.write(JSON.stringify({'success':req.body.socketid,"pid":pid}));//output json array to client
            res.end();
            return;                
        
		}catch (ex){
				console.log("ERROR: unxepected error in schedulejobs.js: " + ex);
                res.status(500);//Send error response here
                res.end();
                return;
		}
	});
    
    //delete
    app.delete('/deletescheduledjob', async (req, res) => {

        console.log("Deleting scheduled job " + req.body.jobid + " from DB");
        var err = null, numRemoved = 0;
        try{
            numRemoved = await store.remove(req.body.jobid);
        }catch(ex){
            err = ex;
        }
        if (err || numRemoved == 0){
            console.log("Error deleting user from DB: " + err);
            res.writeHead(500,{"Content-Type" : "application/JSON"});
            res.write("Delete scheduled job error error. Num removed: "+numRemoved+ ", Message: "+ err);//output json array to client
            res.end();
            return;
        }
        //TODO: do we need to check if numRemoved == 1?
        console.log("Deleted " +numRemoved + " jobs user from DB")
        res.writeHead(200,{"Content-Type" : "application/JSON"});
        res.write(JSON.stringify({success:true}));//output json array to client
        res.end();
    })
}