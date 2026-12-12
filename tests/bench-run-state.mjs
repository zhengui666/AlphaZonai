// node tests/bench-run-state.mjs — synthetic SQLite records, no model or data requests.
import assert from 'node:assert/strict';
import {mkdtemp,rm,stat} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {Store,ctx,workflowJob} from '../src/store.ts';
import {closeRun,editRun,indexRun} from '../src/run-state.ts';
import {quantile} from '../src/method.ts';
import {config,startRun} from './workflow-fixture.ts';

const reports=[1,10,100],updates=40;
const generation={index:0,rows:Array.from({length:24},(_,i)=>({
  id:'0.'+i,revisions:[{hypothesis:'fixture '.repeat(256),formula:'price'}],
}))};
const fixture=workflowJob({
  name:'fixture.state',initial:()=>({phase:'seed'}),
  phases:{seed:(task,api,context)=>api.commit(async tx=>{
    const run=await editRun(tx,task.input.id);
    if(run.id==='active'){
      run.status='running';
      run.progress={completed:0,total:200,startedAt:api.now(),timingsMs:{}};
      await indexRun(tx,run);
      return {status:'sleeping',until:api.now()+3_600_000,checkpoint:{phase:'seed'}};
    }
    run.generations.push(generation);
    return closeRun(tx,run,{status:'completed',result:null},api.now());
  },context)},
  abort:(_task,api,context)=>api.commit(()=>({status:'terminal',outcome:{status:'aborted'}}),context),
});

async function measure(directory,n){
  const path=join(directory,n+'.sqlite');
  const h=new Store(path,[fixture]);
  h.db.exec('PRAGMA wal_autocheckpoint=0');
  try{
    const root=h;
    const tasks=await root.commit(async tx=>{
      const ids=[];
      await startRun(tx,fixture,config('active'));
      for(let i=0;i<n;i++)ids.push(await startRun(tx,fixture,config('history-'+i)));
      return ids;
    },ctx);
    h.resume();
    const done=await Promise.all(tasks.map(id=>h.waitForJob(id,ctx)));
    assert.ok(done.every(item=>item.state.outcome.status==='completed'));
    const write=completed=>root.commit(async tx=>{(await editRun(tx,'active')).progress.completed=completed;},ctx);
    for(let i=95;i<=100;i++)await write(i);
      const wal=async()=>(await stat(path+'-wal')).size;
      const initialWal=await wal();
      const times=[];
      for(let i=1;i<=updates;i++){
        const start=performance.now();
        await write(100+i);
        times.push(performance.now()-start);
      }
      return {reports:n,updates,walBytes:((await wal())-initialWal)/updates,
        medianMs:+quantile(times,.5).toFixed(3),p90Ms:+quantile(times,.9).toFixed(3)};

  }finally{await h.close(ctx);}
}
const directory=await mkdtemp(join(tmpdir(),'az-run-state-'));
try{
  const samples=[];
  for(const n of reports)samples.push(await measure(directory,n));
  console.log(JSON.stringify({node:process.version,generationBytes:Buffer.byteLength(JSON.stringify(generation)),samples},null,2));
}finally{await rm(directory,{recursive:true,force:true});}
