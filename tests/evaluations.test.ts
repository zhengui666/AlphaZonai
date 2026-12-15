import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {randomUUID} from 'node:crypto';
import {ctx,withAbortSignal} from '../src/store.ts';
import {Store} from '../src/store.ts';
import {EvaluationIndex,EvaluationRecord,createEvaluationTask,reconcileEvaluations,submitEvaluation,submitEvaluationBatch} from '../src/evaluations.ts';
import {registerWindow} from '../src/run-state.ts';
import {researchPromptContext,researchScope} from '../src/research-context.ts';
import {evaluationScope,FactorRecord,saveLibraryRevision,setLibraryEvaluation} from '../src/factor-library.ts';
import {publicFactorPins} from '../src/factor-parents.ts';
import type {Driver} from '../src/driver.ts';
import {ScoreResourceError} from '../src/score-resources.ts';

test('reconciling one evaluation keeps the other pending and preserves admission order',async t=>{
  const store=new Store(':memory:');
  t.after(()=>store.close());
  const task=createEvaluationTask({} as Driver);
  const items=[.01,.02].map(dropThreshold=>({kind:'event',start:'200',end:'400',dropThreshold,id:randomUUID()}));
  const ids=await store.commit(tx=>submitEvaluationBatch(tx,task,items,'catalog'));
  await store.commit(tx=>tx.db.exec('DELETE FROM jobs'));
  await store.commit(tx=>reconcileEvaluations(tx,ids[0]));
  const entries=(await store.snapshot(EvaluationIndex))!.entries;
  assert.deepEqual(Object.keys(entries),ids);
  assert.equal(entries[ids[0]].error,'TASK_ORPHANED');
  assert.equal(entries[ids[1]].status,'queued');
  await store.commit(tx=>reconcileEvaluations(tx));
  assert.equal((await store.snapshot(EvaluationRecord,ids[1]))!.error,'TASK_ORPHANED');
});

test('overlap includes the last nanosecond and excludes adjacent windows',async t=>{
  const store=new Store(':memory:');
  t.after(()=>store.close());
  const last=2n**63n-1n;
  const window={startNs:String(last),endExclusiveNs:String(last+1n)};
  await store.commit(async tx=>{
    await registerWindow(tx,'before','evaluation',{startNs:String(last-1n),endExclusiveNs:window.startNs});
    await registerWindow(tx,'same','confirmation',window,'market');
    const history=await registerWindow(tx,'after','evaluation',window,'market');
    assert.deepEqual(history.overlaps,[{id:'same',phase:'confirmation',query:'same',...window}]);
  });
});

test('a fixed revision can be measured without models, survives retries and never overwrites its source',async t=>{
  const dir=await mkdtemp(join(tmpdir(),'az-measure-'));
  const db=join(dir,'alpha.sqlite');
  const revision={...publicFactorPins[0],origin:'local',id:'local:r:0.0@1',runId:'r',candidateId:'0.0',revisionId:'0.0@1',sourceEndNs:'250'};
  const bars=(symbol:string)=>({data_cls:'nautilus_trader.model.data:Bar',identifiers:[symbol+'.SIP-1-MINUTE-LAST-EXTERNAL']});
  const base={id:randomUUID(),kind:'factor',revisionId:revision.id,start:'200',end:'400',horizon:5,data:bars('AAA')};
  const control={id:'control:one-step-return',kind:'control',version:'2',direction:-1};
  const crossover={...revision,id:'local:r:0.2@1',candidateId:'0.2',revisionId:'0.2@1'};
  const failed={...revision,id:'local:r:0.1@1',revisionId:'0.1@1'};
  let prepares=0,measurements=0,joined=0,failOnce=true,snapshotId='snapshot',targetField='close';
  let inferred:Record<string,string>|undefined;
  const driver:Driver={keys:['rank_ic','ic'],contract:'',
    prepare:async c=>{prepares++;assert.equal(c.benchmarkPhase,'evaluation');assert.equal(c.benchmarkWindow,undefined);
      assert.equal(c.evaluationMode,'time_series');
      return {snapshotId,startNs:String(c.start),endExclusiveNs:String(c.end),targetField,fieldUnits:inferred,
        ...(c.start==='900'&&(c.warmupSeconds?{rows:3,warmupRows:3}:{rows:0}))};},
    score:async()=>assert.fail('unexpected extra measurement'),
    compare:async(factors,config,signal,mode)=>{
      assert.equal(mode,'time_series');
      assert.equal(config.evaluationMode,mode);
      const {id,code}=factors.at(-1)!;
      if(factors.length>1&&factors[0].kind==='candidate'){
        joined++;
        assert.equal(config.directions?.[control.id],-1);
        assert.deepEqual(factors.map(f=>f.direction),[-1,1]);
        if(joined===2)throw Error('QUANT_WORKER_FAILED');
        if(joined===3)return {scope:{},comparisons:[],
          standalone:factors.map(({id,kind})=>({id,kind,failure:'EVALUATOR_RESOURCE'}))};
        return {scope:{},standalone:[control,...factors.map(({id,kind})=>({id,kind,rawScores:{ic:.01,rank_ic:.03}}))],
          comparisons:factors.map(f=>({candidateId:f.id,referenceId:control.id,referenceKind:'control',status:'better'}))};
      }
      if(factors.length>1){
        assert.equal(factors[0].id,failed.id);
        assert.equal(config.benchmarkComparisons,'all');
      }
      assert.equal(code,revision.code);
      if(failOnce){failOnce=false;throw Error('QUANT_WORKER_FAILED');}
      measurements++;
      return {scope:{},comparisons:[],standalone:[{...control,direction:config.directions?.[control.id]},
        ...factors.slice(0,-1).map(({id,kind})=>({id,kind,direction:config.directions?.[id]})),
        {id,kind:'candidate',rawScores:{ic:.01,rank_ic:.03}}]};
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
    tx.db.prepare('INSERT INTO runs(id,data) VALUES(?,?)').run('r',JSON.stringify({input:{data:base.data}}));
    tx.db.prepare('INSERT INTO generations VALUES(?,?,?)').run('r',0,JSON.stringify({benchmarks}));
    tx.db.prepare('INSERT INTO candidates VALUES(?,?,?,?,?)').run('r',0,0,'0.0',JSON.stringify({revisions:[{libraryId:revision.id}]}));
    tx.db.prepare('INSERT INTO candidates VALUES(?,?,?,?,?)').run('r',0,2,'0.2',JSON.stringify({revisions:[{libraryId:crossover.id},{libraryId:'local:r:0.2@2'}]}));
    await saveLibraryRevision(tx,revision);
    await setLibraryEvaluation(tx,revision.id,'evaluated',{runId:'r',direction:-1,rawScores:{rank_ic:-.1},scope:{
      dataSource:base.data,instrumentField:null,targetField:'close',horizon:5,evaluationMode:'time_series',
      discoveryWindow:{startNs:'170',endExclusiveNs:'225'}}});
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
  await Promise.all([submit(base),submit({...base,data:{identifiers:base.data.identifiers},horizon:5})]);
  const record=await wait(base.id);
  assert.equal(record.status,'completed',record.error);
  assert.equal(record.result.rawScores.rank_ic,.03);
  assert.equal(record.result.scores.rank_ic,-.03);
  assert.equal(record.result.overlap,'overlap');
  assert.equal(record.result.scopeMatch,'same');
  assert.equal(record.result.comparison.standalone[0].direction,-1);
  assert.equal(record.result.controlDirectionSource,undefined);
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
  assert.equal(fixed.result.comparison.standalone[0].direction,-1);
  targetField='mid';
  const changed=await wait(await submit({...base,id:randomUUID(),directionFrom:base.id}));
  assert.equal(changed.error,'DIRECTION_SCOPE_CHANGED');
  assert.equal(measurements,2);
  targetField='close';
  const unknown=await wait(await submit({...base,id:randomUUID(),revisionId:publicFactorPins[0].id}));
  assert.equal(unknown.result.scores,undefined);
  const shifted=await wait(await submit({...base,id:randomUUID(),horizon:10}));
  assert.equal(shifted.result.scopeMatch,'changed');
  assert.equal(shifted.result.comparison.standalone[0].direction,undefined);
  assert.equal(unknown.result.direction,undefined);
  assert.deepEqual(await harness.snapshot(FactorRecord,revision.id,ctx),original);
  await assert.rejects(submit({...base,id:randomUUID(),referenceIds:null}),{field:'referenceIds',reason:'INVALID_REVISION_IDS'});
  await assert.rejects(submit({...base,id:randomUUID(),referenceIds:[revision.id]}),{field:'referenceIds',reason:'SELF_REFERENCE'});
  const compared={...base,id:randomUUID(),referenceIds:[failed.id,failed.id]};
  const first=await wait(await submit(compared));
  assert.equal(first.status,'completed',first.error);
  assert.equal(first.result.comparison.standalone[1].direction,undefined);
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
  const chained=await wait(await submit({...base,id:randomUUID(),directionFrom:prior.id,start:'160',end:'200'}));
  assert.equal(chained.result.overlap,'overlap');
  const afterReference=await wait(await submit({...compared,id:randomUUID(),start:'250'}));
  assert.equal(afterReference.result.comparison.standalone[1].direction,1);
  const event={kind:'event',start:'200',end:'400',dropThreshold:.02,id:randomUUID()};
  await assert.rejects(submit({...event,warmupSeconds:60}),{field:'warmupSeconds',reason:'FACTOR_ONLY'});
  await assert.rejects(submit({...event,labelClockNs:['1','2']}),{field:'labelClockNs',reason:'FACTOR_ONLY'});
  await assert.rejects(submit({...event,decisionRoster:{instruments:{}}}),{field:'decisionRoster',reason:'FACTOR_ONLY'});
  await assert.rejects(submit({...event,decisionIntervalSeconds:60}),{reason:'CROSS_SECTIONAL_ONLY'});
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
  const onlyHistory=await wait(await submit({...base,id:randomUUID(),start:'900',end:'950',warmupSeconds:60}));
  assert.equal(onlyHistory.error,'NO_RESEARCH_OBSERVATIONS');
  assert.equal(measurements,calls);
  await root.commit(async tx=>{
    await saveLibraryRevision(tx,crossover);
    await setLibraryEvaluation(tx,crossover.id,'evaluated',{...original!.evaluation!,direction:1});
  },ctx);
  const draft=await wait(await submit({...base,id:randomUUID(),revisionId:crossover.id}));
  assert.equal(draft.status,'completed',draft.error);
  assert.equal(draft.result.comparison.standalone[0].direction,-1);
  for(const i of [1,2,3]){
    const pair=[revision,crossover].map(r=>({...base,id:randomUUID(),revisionId:r.id}));
    const ids=await root.commit(tx=>submitEvaluationBatch(tx,task,pair,'catalog'),ctx);
    const rows=await Promise.all(ids.map(wait));
    assert.equal(joined,i);
    assert.deepEqual(rows.map(r=>r.result.scores.rank_ic),[-.03,.03]);
    rows.forEach(({result:{comparison}},j)=>{
      assert.deepEqual(comparison.standalone.map(f=>f.id),[control.id,pair[j].revisionId]);
      if(i===1)assert.deepEqual(comparison.comparisons.map(p=>p.candidateId),[pair[j].revisionId]);
    });
  }
  const pool={...base,start:'500',end:'600',data:bars('BBB')};
  const joint={...base,id:randomUUID(),decisionIntervalSeconds:300,maxQuoteAgeSeconds:60};
  const warm={...base,id:randomUUID(),warmupSeconds:60};
  await assert.rejects(submit({...joint,warmupSeconds:60}),{field:'warmupSeconds',reason:'NATIVE_TIME_SERIES_ONLY'});
  const paired=[joint,{...joint,id:randomUUID()},{...base,id:randomUUID()},warm,{...warm,id:randomUUID()}];
  const ids=await root.commit(tx=>submitEvaluationBatch(tx,task,paired,'catalog'),ctx);
  const [mid,repeatMid,native,earlier,repeatEarlier]=await Promise.all(ids.map(wait));
  assert.notEqual(earlier.task,native.task);
  assert.equal(earlier.task,repeatEarlier.task);
  assert.equal(earlier.previousMeasurement,undefined);
  assert.equal(repeatEarlier.previousMeasurement.id,earlier.id);
  assert.equal(earlier.result.scopeMatch,'changed');
  assert.equal(earlier.result.direction,-1);
  assert.equal(earlier.result.comparison.standalone[0].direction,undefined);
  await assert.rejects(submit({...warm,id:randomUUID(),warmupSeconds:30,directionFrom:warm.id}),{reason:'SCOPE_MISMATCH'});
  const release={...warm,id:randomUUID(),maxLabelAgeSeconds:0,labelClockNs:['200','250','300']};
  const different={...release,id:randomUUID(),labelClockNs:['200','260','300']};
  const clockIds=await root.commit(tx=>submitEvaluationBatch(tx,task,[release,different],'catalog'),ctx);
  const [sameClock,changedClock]=await Promise.all(clockIds.map(wait));
  assert.notEqual(sameClock.task,changedClock.task);
  assert.equal(changedClock.previousMeasurement,undefined);
  assert.deepEqual(sameClock.scope.labelClockNs,release.labelClockNs);
  await assert.rejects(submit({...different,id:randomUUID(),directionFrom:release.id}),{reason:'SCOPE_MISMATCH'});
  assert.equal(mid.task,repeatMid.task);
  assert.notEqual(mid.task,native.task);
  assert.equal(mid.previousMeasurement,undefined);
  assert.equal(repeatMid.previousMeasurement.id,mid.id);
  assert.equal(mid.result.comparison.standalone[0].direction,-1);
  assert.deepEqual(mid.result.scores,native.result.scores);
  await assert.rejects(submit({...joint,id:randomUUID(),directionFrom:mid.id,maxQuoteAgeSeconds:120}),{reason:'SCOPE_MISMATCH'});
  const transfer=await wait(await submit({...pool,id:randomUUID()}));
  assert.equal(transfer.result.scopeMatch,'changed');
  assert.equal(transfer.result.controlDirectionSource,'original_universe');
  assert.equal(transfer.result.comparison.standalone[0].direction,-1);
  await root.commit(tx=>tx.db.prepare("UPDATE runs SET data=json_set(data,'$.input.data.data_cls','Bar') WHERE id='r'").run(),ctx);
  const short=await wait(await submit({...pool,id:randomUUID(),data:{...pool.data,data_cls:'Bar'}}));
  assert.equal(short.result.controlDirectionSource,'original_universe');
  await root.commit(tx=>tx.db.prepare("UPDATE runs SET data=json_set(data,'$.input.data.data_cls',?) WHERE id='r'").run(base.data.data_cls),ctx);
  const repeat=await wait(await submit({...pool,id:randomUUID(),directionFrom:transfer.id}));
  assert.equal(repeat.result.controlDirectionSource,'original_universe');
  await assert.rejects(submit({...pool,id:randomUUID(),directionFrom:transfer.id,data:bars('CCC')}),{reason:'SCOPE_MISMATCH'});
  for(const change of [{horizon:10},{maxLabelAgeSeconds:30},{warmupSeconds:60},{fieldUnits:{volume:'round lots'}},{data:{...pool.data,filter:'custom'}},
    {data:{identifiers:['BBB.SIP-5-MINUTE-LAST-EXTERNAL']}},{data:{identifiers:['BBB.OTHER-1-MINUTE-LAST-EXTERNAL']}}]){
    const other=await wait(await submit({...pool,...change,id:randomUUID()}));
    assert.equal(other.result.scopeMatch,'changed');
    assert.equal(other.result.controlDirectionSource,undefined);
    assert.equal(other.result.comparison.standalone[0].direction,undefined);
  }
  const shares={...base,fieldUnits:{volume:'shares',ts_init:'receipt ns'}};
  const reported=await wait(await submit({...shares,id:randomUUID()}));
  assert.equal(reported.result.scopeMatch,'changed');
  assert.equal(reported.result.direction,-1);
  assert.equal(reported.result.comparison.standalone[0].direction,undefined);
  for(const fieldUnits of [{volume:'round lots',ts_init:'receipt ns'},{volume:'shares',ts_init:'minute end ns'}]){
    await assert.rejects(submit({...base,id:randomUUID(),fieldUnits,directionFrom:reported.id}),{reason:'SCOPE_MISMATCH'});
    const other=await wait(await submit({...base,id:randomUUID(),fieldUnits}));
    assert.equal(other.previousMeasurement,undefined);
  }
  inferred={ts_init:'receipt ns',volume:'shares'};
  const auto=await wait(await submit({...base,id:randomUUID()}));
  assert.equal(auto.previousMeasurement.id,reported.id);
  const carry=await wait(await submit({...base,id:randomUUID(),directionFrom:auto.id}));
  assert.equal(carry.result.scopeMatch,'same');
  inferred.volume='round lots';
  const changedUnits=await wait(await submit({...base,id:randomUUID(),directionFrom:auto.id}));
  assert.equal(changedUnits.error,'DIRECTION_SCOPE_CHANGED');
  await assert.rejects(root.commit(tx=>submitEvaluationBatch(tx,task,[base,base],'catalog'),ctx),{reason:'DUPLICATE_ID'});
});

test('ask-to-bid targets require an explicit quote panel and stay visible in implementation prompts',()=>{
  const input={start:'200',end:'400',targetField:'quote.ask_to_bid'};
  for(const mode of [undefined,'time_series'] as const)
    assert.throws(()=>researchScope(input,mode),{field:'targetField',reason:'CROSS_SECTIONAL_ONLY'});
  const mode='cross_sectional';
  assert.throws(()=>researchScope({...input,maxLabelAgeSeconds:0},mode),{field:'maxLabelAgeSeconds'});
  assert.throws(()=>researchScope({...input,maxLabelAgeSeconds:0,labelClockNs:['200','300']},mode),{reason:'BAR_TARGET_REQUIRED'});
  const panel=researchScope({...input,decisionIntervalSeconds:5,maxQuoteAgeSeconds:1},mode);
  const prompt=researchPromptContext(panel,mode,false);
  assert.match(prompt,/"targetField":"quote\.ask_to_bid"/);
  assert.match(prompt,/"decisionIntervalSeconds":5,"maxQuoteAgeSeconds":1/);
  assert.match(prompt,/future fresh bid \/ current ask − 1 before depth, fill risk and commissions/);
  assert.match(prompt,/Never condition eligibility or ranking on future outcomes or their availability/);
  assert.doesNotMatch(prompt,/Returns use fresh midpoints/);
});

test('scheduled Bar evaluations preserve the saved panel target and separate directions by return leg',async t=>{
  const revision={...publicFactorPins.find(f=>f.evaluationMode==='cross_sectional')!,runId:'r'};
  const decisionRoster={instruments:{'ONE.SIP':[['200','300']]}};
  const input={targetField:'bar.open_to_close',maxLabelAgeSeconds:0,warmupSeconds:60,labelClockNs:['200','300'],decisionRoster,horizon:5,data:{data_cls:'Bar'}};
  const scope=evaluationScope({...input,evaluationMode:revision.evaluationMode,warmupRows:8},revision);
  assert.equal(scope.warmupRows,8);
  assert.deepEqual(scope.labelClockNs,input.labelClockNs);
  assert.deepEqual(scope.decisionRoster,decisionRoster);
  const quote=evaluationScope({...input,evaluationMode:revision.evaluationMode,labelClockNs:undefined,
    decisionIntervalSeconds:1,warmupRows:8},revision);
  assert.equal(quote.targetField,'quote_mid');
  assert.equal(quote.warmupRows,8);
  assert.equal(quote.warmupSeconds,60);
  assert.deepEqual(quote.decisionRoster,decisionRoster);
  const task=createEvaluationTask({
    keys:[],contract:'',score:async()=>assert.fail('unexpected score'),
    prepare:async c=>({snapshotId:'panel',targetField:c.targetField,decisionLabelRows:10}),
    compare:async()=>({scope:{},comparisons:[],standalone:[{id:revision.id,kind:'candidate',rawScores:{rank_ic:.1}}]}),
  });
  const store=new Store(':memory:',[task]);
  t.after(()=>store.close());
  await store.commit(async tx=>{
    await saveLibraryRevision(tx,revision);
    await setLibraryEvaluation(tx,revision.id,'evaluated',{runId:'r',scope,direction:1});
  });
  const submit=(extra:Record<string,unknown>={})=>store.commit(tx=>submitEvaluation(tx,task,
    {id:randomUUID(),kind:'factor',revisionId:revision.id,start:'200',end:'400',...input,...extra},'catalog'));
  const id=await submit();
  const item=(await store.snapshot(EvaluationRecord,id))!;
  assert.deepEqual(item.scope,{...input,start:'200',end:'400',evaluationMode:'cross_sectional'});
  store.resume();
  await store.waitForJob(item.task,withAbortSignal(AbortSignal.timeout(5000)));
  const result=(await store.snapshot(EvaluationRecord,id))!.result;
  assert.ok(result&&'scopeMatch' in result&&result.scopeMatch==='same');
  await assert.rejects(submit({directionFrom:id,targetField:'close'}),{reason:'SCOPE_MISMATCH'});
  await assert.rejects(submit({directionFrom:id,decisionRoster:undefined}),{reason:'SCOPE_MISMATCH'});
  await assert.rejects(submit({directionFrom:id,decisionRoster:{instruments:{}}}),{reason:'SCOPE_MISMATCH'});
  await assert.rejects(submit({directionFrom:id,decisionRoster:{...decisionRoster,decisionClockNs:['210','310']}}),{reason:'SCOPE_MISMATCH'});
  await assert.rejects(submit({targetField:'open'}),{reason:'BAR_TARGET_REQUIRED'});
  await assert.rejects(submit({maxQuoteAgeSeconds:1}),{reason:'QUOTE_CLOCK_CONFLICT'});
  const quoteAudit={maxAgeSeconds:60,windowsNs:[['210','299'],null]};
  const roster={...decisionRoster,decisionClockNs:['210','310','360']};
  const audited={targetField:'close',labelClockNs:['200','300','350'],decisionRoster:{...roster,quoteAudit}};
  const audit=(await store.snapshot(EvaluationRecord,await submit(audited)))!;
  assert.deepEqual(audit.scope.decisionRoster,audited.decisionRoster);
  assert.doesNotMatch(researchPromptContext(audit.scope),/quoteAudit|windowsNs|maxAgeSeconds/);
  await store.waitForJob(audit.task,withAbortSignal(AbortSignal.timeout(5000)));
  for(const change of [{maxAgeSeconds:30},{windowsNs:[['211','299'],null]}])
    await assert.rejects(submit({...audited,directionFrom:audit.id,decisionRoster:{...roster,quoteAudit:{...quoteAudit,...change}}}),
      {reason:'SCOPE_MISMATCH'});
  await assert.rejects(submit({...audited,decisionRoster:{...decisionRoster,quoteAudit}}),{reason:'INVALID_QUOTE_AUDIT'});
  for(const change of [{extra:true},{windowsNs:[]},{maxAgeSeconds:0},{maxAgeSeconds:1.5},{maxAgeSeconds:2**53}])
    await assert.rejects(submit({...audited,decisionRoster:{...roster,quoteAudit:{...quoteAudit,...change}}}),{field:'decisionRoster'});
  for(const pair of [['209','299'],['210','210'],['210','300'],['0210','299'],[210,'299'],['210']])
    await assert.rejects(submit({...audited,decisionRoster:{...roster,quoteAudit:{...quoteAudit,windowsNs:[pair,null]}}}),
      {reason:'INVALID_QUOTE_WINDOW'});
  const labels=['200','1700000000000000000','1700000003000000000'];
  const delayed=(entryDelaySeconds:unknown,exit='1700000001000000001')=>submit({...audited,end:labels[2],labelClockNs:labels,
    decisionRoster:{...decisionRoster,decisionClockNs:labels,quoteAudit:{maxAgeSeconds:60,entryDelaySeconds,windowsNs:[null,[labels[1],exit]]}}});
  const delayedScope=(await store.snapshot(EvaluationRecord,await delayed(1)))!.scope;
  assert.equal(delayedScope.decisionRoster?.quoteAudit?.entryDelaySeconds,1);
  assert.doesNotMatch(researchPromptContext(delayedScope),/entryDelaySeconds/);
  for(const delay of [0,-1,1.5,2**53,null])
    await assert.rejects(delayed(delay),{reason:'INVALID_INTEGER'});
  await assert.rejects(delayed(1,'1700000001000000000'),{reason:'INVALID_QUOTE_WINDOW'});
  await assert.rejects(delayed(2),{reason:'INVALID_QUOTE_WINDOW'});
  const panel={targetField:undefined,maxLabelAgeSeconds:undefined,labelClockNs:undefined,decisionIntervalSeconds:1};
  const quoted=(await store.snapshot(EvaluationRecord,await submit(panel)))!;
  assert.equal(quoted.scope.warmupSeconds,60);
  assert.match(researchPromptContext(quoted.scope),/Returns use fresh midpoints/);
  const crossing={...panel,targetField:'quote.ask_to_bid'};
  const marked=(await store.snapshot(EvaluationRecord,await submit(crossing)))!;
  assert.equal(evaluationScope(marked.scope,revision).targetField,crossing.targetField);
  await store.waitForJob(quoted.task,withAbortSignal(AbortSignal.timeout(5000)));
  await store.waitForJob(marked.task,withAbortSignal(AbortSignal.timeout(5000)));
  await assert.rejects(submit({...panel,directionFrom:marked.id}),{reason:'SCOPE_MISMATCH'});
  await assert.rejects(submit({...crossing,directionFrom:quoted.id}),{reason:'SCOPE_MISMATCH'});
});

test('a preparation memory failure records the requested and available bytes',async t=>{
  const error=new ScoreResourceError(500,200,400,false);
  const task=createEvaluationTask({prepare:async()=>{throw error;}} as unknown as Driver);
  const store=new Store(':memory:',[task]);
  t.after(()=>store.close());
  const item={kind:'event',start:'200',end:'400',id:randomUUID(),dropThreshold:.01};
  await store.commit(tx=>submitEvaluation(tx,task,item,'catalog'));
  const job=(await store.snapshot(EvaluationRecord,item.id))!.task;
  store.resume();
  await store.waitForJob(job,withAbortSignal(AbortSignal.timeout(5000)));
  const row=(await store.snapshot(EvaluationRecord,item.id))!;
  assert.equal(row.error,'EVALUATOR_RESOURCE');
  assert.deepEqual(row.coverage,error.coverage);
});

test('failed comparisons keep candidate diagnostics in individual and shared measurements',async t=>{
  const [sparse,valid]=publicFactorPins;
  const failure='INSUFFICIENT_SIGNAL_COVERAGE',detail='The factor abstained on 9 eligible rows.',coverage={abstained:9};
  const rawTopLongQuote={decisions:0,measured:0,meanMidpoint:null,meanAskToBid:null,
    firstUnique:{decisions:1,measured:1,meanMidpoint:.01,meanAskToBid:-.01,belowRankMinimum:1,
      byDate:{field:'meanAskToBid',dates:1,complete:1}}};
  const calls:number[]=[];
  const task=createEvaluationTask({
    keys:[],contract:'',score:async()=>assert.fail('unexpected score'),
    prepare:async()=>({snapshotId:'snapshot',startNs:'200',endExclusiveNs:'400'}),
    compare:async factors=>{
      calls.push(factors.length);
      return {scope:{},comparisons:[],standalone:factors.map(({id,kind})=>id===sparse.id?
        {id,kind,failure,detail,coverage,...(factors.length>1&&{rawTopLongQuote})}:{id,kind,rawScores:{rank_ic:.1}})};
    },
  });
  const store=new Store(':memory:',[task]);
  t.after(()=>store.close());
  await store.commit(async tx=>{for(const factor of [sparse,valid])await saveLibraryRevision(tx,factor);});
  for(const revisions of [[sparse],[sparse,valid]]){
    const items=revisions.map(({id})=>({kind:'factor',revisionId:id,id:randomUUID(),start:'200',end:'400'}));
    const submit=()=>store.commit(async tx=>items.length===1?
      [await submitEvaluation(tx,task,items[0],'catalog')]:submitEvaluationBatch(tx,task,items,'catalog'));
    const ids=await submit();
    const {task:job}=(await store.snapshot(EvaluationRecord,ids[0]))!;
    store.resume();
    await store.waitForJob(job,withAbortSignal(AbortSignal.timeout(5000)));
    const row=(await store.snapshot(EvaluationRecord,ids[0]))!;
    assert.equal(row.status,'failed');
    assert.equal(row.error,failure);
    assert.equal(row.detail,detail);
    assert.deepEqual(row.coverage,coverage);
    assert.equal(row.result,undefined);
    assert.deepEqual(row.diagnosticComparison?.standalone[0].rawTopLongQuote,ids[1]?rawTopLongQuote:undefined);
    assert.equal(!!row.exposure,!!ids[1]);
    assert.equal(row.previousMeasurement,undefined);
    assert.deepEqual(await submit(),ids);
    if(ids[1]){
      const other=(await store.snapshot(EvaluationRecord,ids[1]))!;
      assert.equal(other.status,'completed');
      assert.equal(other.coverage,undefined);
      assert.equal(other.exposure?.overlaps.length,1);
    }
  }
  assert.deepEqual(calls,[1,2]);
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
