import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {randomUUID} from 'node:crypto';
import {ctx,withAbortSignal} from '../src/store.ts';
import {Store} from '../src/store.ts';
import {EvaluationIndex,EvaluationRecord,createEvaluationTask,submitEvaluation,submitEvaluationBatch} from '../src/evaluations.ts';
import {FactorRecord,saveLibraryRevision,setLibraryEvaluation} from '../src/factor-library.ts';
import {publicFactorPins} from '../src/factor-parents.ts';
import type {Driver} from '../src/driver.ts';

test('a fixed revision can be measured without models, survives retries and never overwrites its source',async t=>{
  const dir=await mkdtemp(join(tmpdir(),'az-measure-'));
  const db=join(dir,'alpha.sqlite');
  const revision={...publicFactorPins[0],origin:'local',id:'local:r:0.0@1',runId:'r',candidateId:'0.0',revisionId:'0.0@1',sourceEndNs:'250'};
  const base={id:randomUUID(),kind:'factor',revisionId:revision.id,start:'200',end:'400',horizon:5};
  const control={id:'control:one-step-return',kind:'control',version:'2',direction:-1};
  const crossover={...revision,id:'local:r:0.2@1',candidateId:'0.2',revisionId:'0.2@1'};
  const failed={...revision,id:'local:r:0.1@1',revisionId:'0.1@1'};
  let prepares=0,measurements=0,failOnce=true,snapshotId='snapshot',targetField='close';
  const driver:Driver={keys:['rank_ic','ic'],contract:'',
    prepare:async c=>{prepares++;assert.equal(c.benchmarkPhase,'evaluation');assert.equal(c.benchmarkWindow,undefined);
      return {snapshotId,startNs:String(c.start),endExclusiveNs:String(c.end),targetField,...(c.start==='900'&&{rows:0})};},
    score:async()=>assert.fail('unexpected extra measurement'),
    compare:async(factors,config)=>{
      const {id,code}=factors.at(-1)!;
      assert.equal(config.directions?.[control.id],[revision.id,crossover.id].includes(id)&&config.horizon===5?-1:undefined);
      if(factors.length>1){
        assert.equal(factors[0].id,failed.id);
        assert.equal(config.directions?.[failed.id],1);
        assert.equal(config.benchmarkComparisons,'all');
      }
      assert.equal(code,revision.code);
      if(failOnce){failOnce=false;throw Error('QUANT_WORKER_FAILED');}
      measurements++;
      return {scope:{},comparisons:[],standalone:[control,{id,kind:'candidate',rawScores:{ic:.01,rank_ic:.03}}]};
    },
    event:async(c,options)=>({condition:{targetField:'close',horizon:c.horizon,...options,dropThreshold:.02},eligibleRows:10,
      hits:5,matured:5,missing:0,up:0,flat:0,upRate:0,meanReturn:-.03,overlapping:0,suppressed:0}),
  };
  const task=createEvaluationTask(driver);

  const open=async()=>new Store(db,[task]);
  let harness=await open();
  t.after(async()=>{await harness.close(ctx);await rm(dir,{recursive:true,force:true});});
  let root=harness;
  await root.commit(async tx=>{
    const benchmarks=[{evaluationMode:'time_series',discovery:{standalone:[control,{kind:'baseline',id:crossover.revisionId}]},
      confirmation:{standalone:[{...control,direction:1}]}}];
    tx.db.prepare('INSERT INTO generations VALUES(?,?,?)').run('r',0,JSON.stringify({benchmarks}));
    tx.db.prepare('INSERT INTO candidates VALUES(?,?,?,?,?)').run('r',0,0,'0.0',JSON.stringify({revisions:[{libraryId:revision.id}]}));
    tx.db.prepare('INSERT INTO candidates VALUES(?,?,?,?,?)').run('r',0,2,'0.2',JSON.stringify({revisions:[{libraryId:crossover.id},{libraryId:'local:r:0.2@2'}]}));
    await saveLibraryRevision(tx,revision);
    await setLibraryEvaluation(tx,revision.id,'evaluated',{runId:'r',direction:-1,rawScores:{rank_ic:-.1},scope:{
      dataSource:{data_cls:'nautilus_trader.model.data:Bar'},instrumentField:null,targetField:'close',horizon:5,evaluationMode:'time_series'}});
    await saveLibraryRevision(tx,publicFactorPins[0]);
    await saveLibraryRevision(tx,failed);
    await setLibraryEvaluation(tx,failed.id,'failed',{runId:'r',direction:1,scope:{}});
  },ctx);
  const original=await harness.snapshot(FactorRecord,revision.id,ctx);
  const submit=(raw:Record<string,unknown>)=>root.commit(tx=>submitEvaluation(tx,task,raw,'fixture'),ctx);
  async function wait(id:string){
    const record=await harness.snapshot(EvaluationRecord,id,ctx);
    harness.resume();
    const done=await harness.waitForJob(record!.task,withAbortSignal(AbortSignal.timeout(5000),ctx));
    if(done.state.outcome?.status==='faulted')assert.fail(done.state.outcome.error.message);
    return harness.snapshot(EvaluationRecord,id,ctx);
  }
  await Promise.all([submit(base),submit({...base,data:{},horizon:5})]);
  const record=await wait(base.id);
  assert.equal(record.status,'completed',record.error);
  assert.equal(record.result.rawScores.rank_ic,.03);
  assert.equal(record.result.scores.rank_ic,-.03);
  assert.equal(record.result.overlap,'overlap');
  assert.equal(record.result.scopeMatch,'same');
  await harness.close(ctx);
  harness=await open();
  root=harness;
  await submit(base);
  await wait(base.id);
  assert.equal(measurements,1);
  assert.equal(Object.keys((await harness.snapshot(EvaluationIndex,ctx)).entries).length,1);
  await assert.rejects(submit({...base,start:'199'}),/EVALUATION_ID_CONFLICT/);
  await assert.rejects(submit({...base,id:randomUUID(),directionFrom:base.id,horizon:1}),/BAD_REQUEST/);
  const next=await submit({...base,id:randomUUID(),directionFrom:base.id,start:'500',end:'600'});
  const fixed=await wait(next);
  assert.equal(fixed.result.direction,-1);
  assert.equal(fixed.result.overlap,'later');
  targetField='mid';
  const changed=await wait(await submit({...base,id:randomUUID(),directionFrom:base.id}));
  assert.equal(changed.error,'DIRECTION_SCOPE_CHANGED');
  assert.equal(measurements,2);
  targetField='close';
  const unknown=await wait(await submit({...base,id:randomUUID(),revisionId:publicFactorPins[0].id}));
  assert.equal(unknown.result.scores,undefined);
  const shifted=await wait(await submit({...base,id:randomUUID(),horizon:10}));
  assert.equal(shifted.result.scopeMatch,'changed');
  assert.equal(unknown.result.direction,undefined);
  assert.deepEqual(await harness.snapshot(FactorRecord,revision.id,ctx),original);
  await assert.rejects(submit({...base,id:randomUUID(),referenceIds:null}),{field:'referenceIds',reason:'INVALID_REVISION_IDS'});
  await assert.rejects(submit({...base,id:randomUUID(),referenceIds:[revision.id]}),{field:'referenceIds',reason:'SELF_REFERENCE'});
  const compared={...base,id:randomUUID(),referenceIds:[failed.id,failed.id]};
  const first=await wait(await submit(compared));
  assert.equal(first.status,'completed',first.error);
  assert.deepEqual(first.referenceIds,[failed.id]);
  assert.equal((await harness.snapshot(FactorRecord,failed.id,ctx))?.validation,'failed');
  assert.deepEqual(first.previousMeasurement,{id:base.id,snapshotId:'snapshot',content:'same'});
  await assert.rejects(submit({...base,id:compared.id}),/EVALUATION_ID_CONFLICT/);
  snapshotId='updated';
  const second=await wait(await submit({...compared,id:randomUUID()}));
  assert.deepEqual(second.previousMeasurement,{id:first.id,snapshotId:'snapshot',content:'changed'});
  assert.equal((await harness.snapshot(EvaluationRecord,first.id,ctx))?.snapshot?.snapshotId,'snapshot');
  const prior=await wait(await submit({...base,id:randomUUID(),directionFrom:base.id,start:'10',end:'150'}));
  assert.equal(prior.result.overlap,'earlier');
  const event={kind:'event',start:'200',end:'400',dropThreshold:.02,id:randomUUID()};
  assert.equal((await wait(await submit(event))).result.meanReturn,-.03);
  assert.equal((await wait(await submit({...event,id:randomUUID(),dropThreshold:.01}))).error,'EVENT_CONDITION_MISMATCH');

  const items=[{...base,id:randomUUID()},{...compared,id:randomUUID()},{...base,start:'400',end:'600',id:randomUUID()}];
  const batch=()=>root.commit(tx=>submitEvaluationBatch(tx,task,items,'catalog'),ctx);
  const before=prepares;
  assert.deepEqual(await batch(),items.map(item=>item.id));
  const [a,b,c]=await Promise.all(items.map(item=>wait(item.id)));
  assert.equal(a.task,b.task);
  assert.notEqual(a.task,c.task);
  assert.equal(prepares-before,2);
  assert.equal(b.status,'completed');
  assert.ok(b.exposure.overlaps.some(o=>o.phase==='evaluation'&&o.id===a.id));
  assert.ok(!c.exposure.overlaps.some(o=>o.id===a.id));
  await batch();
  assert.equal(prepares-before,2);
  const calls=measurements;
  const empty=await wait(await submit({...base,id:randomUUID(),start:'900',end:'950'}));
  assert.equal(empty.error,'NO_RESEARCH_OBSERVATIONS');
  assert.equal(empty.snapshot.rows,0);
  assert.equal(measurements,calls);
  await root.commit(async tx=>{
    await saveLibraryRevision(tx,crossover);
    await setLibraryEvaluation(tx,crossover.id,'evaluated',original!.evaluation!);
  },ctx);
  const draft=await wait(await submit({...base,id:randomUUID(),revisionId:crossover.id}));
  assert.equal(draft.status,'completed',draft.error);
  await assert.rejects(root.commit(tx=>submitEvaluationBatch(tx,task,[base,base],'catalog'),ctx),{reason:'DUPLICATE_ID'});
});

test('a retried batch preserves previous failures, per-item retries and a single market snapshot',async t=>{
  let prepares=0,snapshotId='original';
  const faults:string[]=[];
  const task=createEvaluationTask({
    keys:[],contract:'',score:async()=>assert.fail('unexpected score'),
    prepare:async()=>{
      prepares++;
      if(!snapshotId)throw Error('NO_DATA');
      return {snapshotId,targetField:'close'};
    },
    event:async(c,options)=>{
      const fault=faults.shift();
      if(fault==='changed')snapshotId='replacement';
      if(fault)throw Error(fault==='invalid'?'INVALID_EVENT':'QUANT_WORKER_FAILED');
      return {condition:{targetField:'close',horizon:c.horizon,...options},eligibleRows:1,hits:0,matured:0,
        missing:0,up:0,flat:0,upRate:null,meanReturn:null,overlapping:0,suppressed:0};
    },
  });
  const store=new Store(':memory:',[task]);
  t.after(()=>store.close());
  const batch=async()=>{
    const items=[.01,.02,.03].map(dropThreshold=>({kind:'event',start:'200',end:'400',dropThreshold,id:randomUUID()}));
    const ids=await store.commit(tx=>submitEvaluationBatch(tx,task,items,'catalog'));
    const {task:job}=(await store.snapshot(EvaluationRecord,ids[0]))!;
    store.resume();
    const done=await store.waitForJob(job,withAbortSignal(AbortSignal.timeout(5000)));
    const rows=await Promise.all(ids.map(id=>store.snapshot(EvaluationRecord,id)));
    return [done.state.outcome?.status,...rows.map(row=>row?.error??row?.status)];
  };
  faults.push('invalid','retry');
  const prior=await batch();
  faults.push('retry','','retry');
  const partial=await batch();
  faults.push('','changed');
  const changed=await batch();
  snapshotId='';
  prepares=0;
  const missing=await batch();
  assert.deepEqual({prior,partial,changed,missing,prepares},{
    prior:['failed','INVALID_EVENT','completed','completed'],
    partial:['completed','completed','completed','completed'],
    changed:['failed','completed','SNAPSHOT_CHANGED','SNAPSHOT_CHANGED'],
    missing:['failed','NO_DATA','NO_DATA','NO_DATA'],prepares:1,
  });
});
