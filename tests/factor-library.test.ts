import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {ctx} from '../src/store.ts';
import {Store} from '../src/store.ts';
import type {Candidate} from '../src/method.ts';
import {evaluationScope,FactorIndex,FactorRecord,localDefinition,relatedRevisions,
  saveLibraryBenchmark,saveLibraryRevision,searchFactorLibrary,setLibraryEvaluation,type FactorEntry} from '../src/factor-library.ts';

const seed:Candidate={
  id:'0.0',parents:[],operation:'seed',role:'Liquidity',mode:'Concrete',reviews:[],
  revisions:[{stage:'generation',revisionId:'0.0@1',operator:'factor-seed',libraryId:'local:run-a:0.0@1',parentLibraryIds:[],parentRevisionIds:[],evaluationMode:'time_series',name:'Volume signal',hypothesis:'Volume persists.',formula:'volume',code:'def factor(df):\n    return df["volume"]',inputs:{fields:['volume']}}],
};

test('SQLite preserves independent, immutable factor revisions and source-scoped evidence after restart',async()=>{
  const dir=await mkdtemp(join(tmpdir(),'az-factor-library-'));
  const db=join(dir,'alpha.sqlite');
  let session=new Store(db,[]);
  try{
    const a=localDefinition('run-a',seed,0),b=localDefinition('run-b',{...seed,revisions:[{...seed.revisions[0],libraryId:'local:run-b:0.0@1'}]},0);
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
    session=new Store(db,[]);
    assert.deepEqual(await session.snapshot(FactorRecord,a.id,ctx),{...a,validation:'eligible',evaluation:evidence});
    assert.deepEqual(await session.snapshot(FactorRecord,b.id,ctx),{...b,validation:'draft'});
    const summary=(await session.snapshot(FactorIndex,ctx))!.entries[a.id];
    assert.equal(summary.validation,'eligible');
    assert.equal('code' in summary,false);
    assert.equal('scores' in summary,false);
    assert.equal('evaluation' in summary,false);
    assert.deepEqual(evidence.scope,{start:'2023',end:'2024',horizon:1,evaluationMode:'time_series'});
    const data={data_cls:'Bar',identifiers:['EXAMPLE'],files:Array.from({length:10_000},(_,i)=>`catalog/filter/${i}.parquet`)};
    assert.deepEqual(evaluationScope({data,provenance:{queryDigest:'full-query'}}),
      {dataSource:{data_cls:'Bar',identifiers:['EXAMPLE']},queryDigest:'full-query'});
  }finally{await session.close(ctx);await rm(dir,{recursive:true,force:true});}
});

test('an exact revision stores its plan, adopted references and fixed comparison without a parent',async t=>{
  const session=new Store(':memory:',[]);
  t.after(()=>session.close(ctx));
  const source={id:'ref:1',title:'Journal',url:'https://example.org'};
  const evaluationPlan={mode:'cross_sectional' as const,clock:'decisions' as const,method:'predictive_association' as const,fields:['volume']};
  const row={...seed,revisions:[{...seed.revisions[0],evaluationMode:evaluationPlan.mode,evaluationPlan,sourceIds:[source.id],sources:[source]}]};
  const definition=localDefinition('run-a',row,0,'300');
  const verdict={status:'supported' as const,detail:'Both windows.'};
  const scope=evaluationScope({targetField:'trade_price',fieldUnits:{volume:'lot'},maxLabelAgeSeconds:8,
    warmupSeconds:60,warmupRows:12,inputStartNs:'100',labelClockNs:['100','200']},definition);
  await session.commit(async tx=>{
    await saveLibraryRevision(tx,definition);
    await setLibraryEvaluation(tx,definition.id,'evaluated',{runId:'run-a',scope,direction:-1,scores:{ic:0.1}});
    await saveLibraryBenchmark(tx,definition.id,'run-a',undefined,verdict,{confirmation:[]});
  },ctx);
  const saved=(await session.snapshot(FactorRecord,definition.id,ctx))!;
  assert.equal(saved.sourceEndNs,'300');
  assert.deepEqual(saved.sources,[source]);
  assert.equal(saved.evaluation!.direction,-1);
  assert.deepEqual(saved.evaluation!.scope,{evaluationMode:'cross_sectional',targetField:'quote_mid',fieldUnits:{volume:'lot'}});
  assert.deepEqual(saved.evaluationPlan,evaluationPlan);
  assert.deepEqual(saved.benchmark,{...verdict,runId:'run-a',evidence:{confirmation:[]}});
});

test('library queries filter canonical ids, origins and statuses with bounded newest-first pages',t=>{
  const first:FactorEntry={...localDefinition('run-a',seed,0),validation:'draft'};
  const second:FactorEntry={...first,id:'local:run-a:0.0@2',revisionId:'0.0@2',validation:'eligible'};
  const publicPin:FactorEntry={...first,id:'public:alpha101:first',origin:'public',name:'Range',
    source:{name:'Appendix A',url:'https://example.com/1',version:'1'},validation:'eligible'};
  const nextPin={...publicPin,id:'public:alpha101:second',source:{...publicPin.source!,url:'https://example.com/2',version:'2'}};
  const entries=[first,second,publicPin,nextPin];
  const session=new Store(':memory:');
  t.after(()=>session.close());
  const insert=session.db.prepare('INSERT INTO factor_index(id,data) VALUES (?,?)');
  for(const entry of entries)insert.run(entry.id,JSON.stringify(entry));
  const query=(raw:string)=>{
    const params=new URLSearchParams(raw);
    const result=searchFactorLibrary(session.db,params);
    assert.deepEqual(result,searchFactorLibrary(entries,params));
    return result;
  };
  assert.deepEqual(query('limit=2&offset=1').entries,[publicPin,second]);
  assert.deepEqual(query('offset=10').entries,[]);
  assert.deepEqual(relatedRevisions(session.db,second),[first,second]);
  assert.deepEqual(relatedRevisions(session.db,nextPin),[publicPin,nextPin]);
  assert.deepEqual(query('origin=public&q=ApPendIx&offset=1&limit=1'),{entries:[publicPin],total:2,limit:1,offset:1});
  assert.deepEqual(query('origin=local&validation=eligible&q=Run-A').entries,[second]);
  assert.equal(query('offset=5').total,4);
  for(const raw of ['origin=invalid','validation=invalid','limit=201','limit=1.2','limit=0','offset=-1','offset=9007199254740992'])assert.throws(()=>query(raw),/BAD_REQUEST/);
  assert.deepEqual(relatedRevisions([second,first,publicPin],second),[first,second]);
  assert.deepEqual(relatedRevisions(entries,nextPin),[publicPin,nextPin]);
});

test('benchmark derivatives retain their change, canonical parents and source-scoped incremental evidence',async()=>{
  const session=new Store(':memory:',[]);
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
