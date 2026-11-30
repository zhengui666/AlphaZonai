import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {BACKGROUND_CONTEXT as ctx} from '@earendil-works/chord/context';
import {createSession,MemoryStorage} from '@earendil-works/pi-durable';
import {openNodeSqliteStorage} from '@earendil-works/pi-durable/storage/sqlite/node';
import type {Candidate} from '../src/method.ts';
import {backfillFactorLibrary,evaluationScope,FactorIndex,FactorRecord,localDefinition,relatedRevisions,
  saveLibraryBenchmark,saveLibraryRevision,searchFactorLibrary,setLibraryEvaluation,type FactorEntry} from '../src/factor-library.ts';

const seed:Candidate={
  id:'0.0',parents:[],operation:'seed',role:'Liquidity',mode:'Concrete',reviews:[],
  revisions:[{stage:'generation',name:'Volume signal',hypothesis:'Volume persists.',formula:'volume',code:'def factor(df):\n    return df["volume"]',inputs:{fields:['volume']}}],
};

test('Pi preserves independent, immutable factor revisions and source-scoped evidence after restart',async()=>{
  const dir=await mkdtemp(join(tmpdir(),'az-factor-library-'));
  const db=join(dir,'pi.sqlite');
  let session=createSession(await openNodeSqliteStorage(db));
  try{
    const a=localDefinition('run-a',seed,0),b=localDefinition('run-b',seed,0);
    const save=(definition:typeof a)=>session.commit(tx=>saveLibraryRevision(tx,definition),ctx);
    await Promise.all([save(a),save(a),save(b)]);
    const evidence={runId:'run-a',scope:evaluationScope({start:'2023',end:'2024',horizon:1,catalog:'/tmp/catalog'},a),scores:{ic:0.08}};
    await session.commit(tx=>setLibraryEvaluation(tx,a.id,'evaluated',evidence),ctx);
    await session.commit(tx=>setLibraryEvaluation(tx,a.id,'eligible'),ctx);
    await save(a);
    await assert.rejects(save({...a,code:'new definition'}),/FACTOR_REVISION_CONFLICT/);
    await assert.rejects(session.commit(tx=>setLibraryEvaluation(tx,a.id,'failed',{...evidence,runId:'run-b'}),ctx),/FACTOR_EVALUATION_SOURCE_MISMATCH/);
    await assert.rejects(session.commit(tx=>setLibraryEvaluation(tx,a.id,'failed',{...evidence,failure:'RETRY'}),ctx),/FACTOR_EVALUATION_CONFLICT/);
    await session.close(ctx);
    session=createSession(await openNodeSqliteStorage(db));
    assert.deepEqual(await session.snapshot(FactorRecord,a.id,ctx),{...a,validation:'eligible',evaluation:evidence});
    assert.deepEqual(await session.snapshot(FactorRecord,b.id,ctx),{...b,validation:'draft'});
    const summary=(await session.snapshot(FactorIndex,ctx))!.entries[a.id];
    assert.equal(summary.validation,'eligible');
    assert.equal('code' in summary,false);
    assert.equal('scores' in summary,false);
    assert.equal('evaluation' in summary,false);
    assert.deepEqual(evidence.scope,{start:'2023',end:'2024',horizon:1});
    assert.deepEqual(evaluationScope({barSpec:'1-MINUTE-LAST'}).featureColumns,['open','high','low','close','volume']);
    const data={data_cls:'Bar',identifiers:['EXAMPLE'],files:Array.from({length:10_000},(_,i)=>`catalog/filter/${i}.parquet`)};
    assert.deepEqual(evaluationScope({data}),{dataSource:{data_cls:'Bar',identifiers:['EXAMPLE']}});
  }finally{await session.close(ctx);await rm(dir,{recursive:true,force:true});}
});

test('historical runs recover exact revision edges and score qualification without rewriting prior outcomes',async()=>{
  const session=createSession(new MemoryStorage());
  const row={...seed,revisions:[...seed.revisions,{...seed.revisions[0],stage:'final:code_repair:0'}],scores:{quality:0.8}};
  const partial={...seed,id:'0.1',scores:{quality:null,ic:0.15},rawScores:{ic:-0.15},direction:-1 as const};
  const generation={rows:[row,partial],keys:['quality'],parents:[row.id]};
  const folds={discoveryEndNs:'1700080000000000000',folds:[{trainStartNs:'1700000000000000000'}]};
  const run={input:{start:1700000000,end:1700100000},coverage:{columns:['price','volume'],targetField:'price',walkForward:folds},generations:[generation]};
  try{
    await session.commit(tx=>backfillFactorLibrary(tx,{source:run}),ctx);
    const read=(id:string)=>session.snapshot(FactorRecord,'local:source:'+id,ctx);
    assert.equal((await read('0.0@1'))?.validation,'draft');
    assert.equal((await read('0.1@1'))?.validation,'evaluated');
    const inverse=(await read('0.1@1'))?.evaluation;
    assert.equal(inverse?.direction,-1);
    assert.equal(inverse?.rawScores?.ic,-0.15);
    assert.deepEqual((await read('0.0@2'))?.parentRevisionIds,['local:source:0.0@1']);
    assert.equal((await read('0.0@2'))?.validation,'eligible');
    assert.deepEqual((await read('0.0@2'))?.evaluation,{runId:'source',scope:{...run.input,featureColumns:run.coverage.columns,
      targetField:'price',discoveryWindow:{startNs:folds.folds[0].trainStartNs,endExclusiveNs:folds.discoveryEndNs}},scores:row.scores});
    const child={...seed,id:'1.0',operation:'mutation',parents:['0.0'],revisions:[{...seed.revisions[0],stage:'mutation'}],failure:'MISSING_VALUES'};
    const nextGeneration={rows:[child],keys:['quality'],parents:[]};
    await session.commit(tx=>backfillFactorLibrary(tx,{source:{...run,generations:[generation,nextGeneration]}}),ctx);
    const revision=await read('1.0@1');
    assert.equal(revision?.validation,'failed');
    assert.equal(revision?.operator,'factor-mutate');
    assert.deepEqual(revision?.parentRevisionIds,['local:source:0.0@2']);
    assert.equal(revision?.evaluation?.failure,'MISSING_VALUES');
    // A historical resume can encounter an evaluation written by the live candidate workflow.
    const before=await read('0.0@2');
    const original={...generation,rows:[{...row,scores:{quality:0.1}}]};
    await session.commit(tx=>backfillFactorLibrary(tx,{source:{...run,generations:[original,nextGeneration]}}),ctx);
    assert.deepEqual(await read('0.0@2'),before);
    const window={startNs:'100',endExclusiveNs:'175'};
    await session.commit(tx=>backfillFactorLibrary(tx,{split:{...run,benchmarkWindows:{discovery:window},discoveryCoverage:{columns:['price']},
      generations:[{...generation,exploratory:true}]}}),ctx);
    const exploratory=await session.snapshot(FactorRecord,'local:split:0.0@2',ctx);
    assert.equal(exploratory?.validation,'evaluated');
    assert.equal(exploratory?.evaluation?.scope.end,window.endExclusiveNs);
  }finally{await session.close(ctx);}
});

test('library queries filter canonical ids, origins and statuses with bounded newest-first pages',()=>{
  const first:FactorEntry={...localDefinition('run-a',seed,0),validation:'draft'};
  const second:FactorEntry={...first,id:'local:run-a:0.0@2',revisionId:'0.0@2',validation:'eligible'};
  const publicPin:FactorEntry={...first,id:'public:alpha101:first',origin:'public',name:'Range',
    source:{name:'Appendix A',url:'https://example.com/1',version:'1'},validation:'eligible'};
  const nextPin={...publicPin,id:'public:alpha101:second',source:{...publicPin.source!,url:'https://example.com/2',version:'2'}};
  const entries=[first,second,publicPin,nextPin];
  const query=(raw:string)=>searchFactorLibrary(entries,new URLSearchParams(raw));
  assert.deepEqual(query('origin=public&q=ApPendIx&offset=1&limit=1'),{entries:[publicPin],total:2,limit:1,offset:1});
  assert.deepEqual(query('origin=local&validation=eligible&q=Run-A').entries,[second]);
  assert.equal(query('offset=5').total,4);
  for(const raw of ['origin=invalid','validation=invalid','limit=201','limit=1.2','limit=0','offset=-1','offset=9007199254740992'])assert.throws(()=>query(raw),/BAD_REQUEST/);
  assert.deepEqual(relatedRevisions([second,first,publicPin],second),[first,second]);
  assert.deepEqual(relatedRevisions(entries,nextPin),[publicPin,nextPin]);
});

test('benchmark derivatives retain their change, canonical parents and source-scoped incremental evidence',async()=>{
  const session=createSession(new MemoryStorage());
  const baselineId='baseline-comparison',parent='public:catalog:immutable';
  const row={...seed,baselineId,revisions:[{...seed.revisions[0],parentLibraryIds:[parent],change:'Smooth volume',
    rationale:'Averaging suppresses event noise.'}]};
  const definition=localDefinition('research',row,0);
  const verdict={status:'supported' as const,detail:'Positive common-support comparison in both windows.'};
  const evidence={confirmation:[{parent,rank_ic:0.12}]};
  try{
    await session.commit(tx=>saveLibraryRevision(tx,definition),ctx);
    await assert.rejects(session.commit(tx=>setLibraryEvaluation(tx,definition.id,'eligible'),ctx),/CONFIRMATION_REQUIRED/);
    await assert.rejects(session.commit(tx=>saveLibraryBenchmark(tx,definition.id,'unrelated',baselineId,verdict),ctx),/SOURCE_MISMATCH/);
    await session.commit(async tx=>{
      await saveLibraryBenchmark(tx,definition.id,'research',baselineId,verdict);
      await saveLibraryBenchmark(tx,definition.id,'research',baselineId,verdict,evidence);
      await setLibraryEvaluation(tx,definition.id,'eligible',{runId:'research',scope:{start:'2022',end:'2023'},scores:{rank_ic:0.15}});
      await saveLibraryRevision(tx,definition);
    },ctx);
    const stored=await session.snapshot(FactorRecord,definition.id,ctx);
    assert.deepEqual(stored?.parentRevisionIds,[parent]);
    assert.equal(stored?.change,row.revisions[0].change);
    assert.equal(stored?.rationale,row.revisions[0].rationale);
    assert.deepEqual(stored?.benchmark,{runId:'research',baselineId,...verdict,evidence});
    assert.equal(stored?.validation,'eligible');
    await assert.rejects(session.commit(tx=>saveLibraryBenchmark(tx,definition.id,'research',baselineId,verdict,{confirmation:[]}),ctx),/EVALUATION_CONFLICT/);
  }finally{await session.close(ctx);}
});
