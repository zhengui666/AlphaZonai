// node tests/bench-run-state.mjs — synthetic Pi documents, no model or data requests.
import assert from 'node:assert/strict';
import {mkdtemp,rm,stat} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {BACKGROUND_CONTEXT as ctx} from '@earendil-works/chord/context';
import {createModels} from '@earendil-works/pi-ai/models';
import {createRegistry,defineExtension,defineTask,Harness} from '@earendil-works/pi-durable';
import {openNodeSqliteStorage} from '@earendil-works/pi-durable/storage/sqlite/node';
import {closeRun,editRun,indexRun} from '../src/run-state.ts';
import {quantile} from '../src/method.ts';
import {config,startRun} from './workflow-fixture.ts';

const reports=[1,10,100],updates=40;
const generation={index:0,rows:Array.from({length:24},(_,i)=>({
  id:'0.'+i,revisions:[{hypothesis:'fixture '.repeat(256),formula:'price'}],
}))};
const fixture=defineTask({
  name:'fixture.state',version:1,initial:()=>({phase:'seed'}),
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
  const registry=createRegistry();
  registry.install(defineExtension({name:'fixture',tasks:[fixture]}));
  const storage=await openNodeSqliteStorage(path,{walAutoCheckpointPages:0});
  const h=await Harness.open(storage,{registry,models:createModels()},ctx);
  try{
    const root=await h.root(ctx);
    const tasks=await root.commit(async tx=>{
      const ids=[];
      await startRun(tx,fixture,config('active'));
      for(let i=0;i<n;i++)ids.push(await startRun(tx,fixture,config('history-'+i)));
      return ids;
    },ctx);
    h.resume();
    const done=await Promise.all(tasks.map(id=>h.waitForTask(id,ctx)));
    assert.ok(done.every(item=>item.state.outcome.status==='completed'));
    const write=completed=>root.commit(async tx=>{(await editRun(tx,'active')).progress.completed=completed;},ctx);
    for(let i=95;i<=100;i++)await write(i);
    const db=new DatabaseSync(path,{readOnly:true});
    try{
      const last=db.prepare('SELECT max(seq) AS seq FROM document_revisions').get().seq;
      const wal=async()=>(await stat(path+'-wal')).size;
      const initialWal=await wal();
      const times=[];
      for(let i=1;i<=updates;i++){
        const start=performance.now();
        await write(100+i);
        times.push(performance.now()-start);
      }
      const writes=db.prepare(`SELECT d.kind, d.key_value, r.kind AS change, count(*) AS revisions,
        sum(length(CAST(r.content AS BLOB))) AS bytes FROM document_revisions r
        JOIN documents d ON d.id=r.document_id WHERE r.seq>? GROUP BY d.id,r.kind`).all(last);
      assert.equal(writes.length,1);
      const [row]=writes;
      assert.equal(JSON.parse(row.kind),'alpha.run');
      assert.equal(JSON.parse(row.key_value),'active');
      assert.equal(row.change,'delta');
      assert.equal(row.revisions,updates);
      return {reports:n,updates,deltaBytes:row.bytes/updates,walBytes:((await wal())-initialWal)/updates,
        medianMs:+quantile(times,.5).toFixed(3),p90Ms:+quantile(times,.9).toFixed(3)};
    }finally{db.close();}
  }finally{await h.close(ctx);}
}
const directory=await mkdtemp(join(tmpdir(),'az-run-state-'));
try{
  const samples=[];
  for(const n of reports)samples.push(await measure(directory,n));
  console.log(JSON.stringify({node:process.version,generationBytes:Buffer.byteLength(JSON.stringify(generation)),samples},null,2));
}finally{await rm(directory,{recursive:true,force:true});}
