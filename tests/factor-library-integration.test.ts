import assert from 'node:assert/strict';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import {BACKGROUND_CONTEXT as ctx} from '@earendil-works/chord/context';
import {createSession} from '@earendil-works/pi-durable';
import {openNodeSqliteStorage} from '@earendil-works/pi-durable/storage/sqlite/node';
import {FactorRecord,saveLibraryRevision,setLibraryEvaluation,type FactorDefinition} from '../src/factor-library.ts';
import {libraryAncestors} from '../src/evolution.ts';
import {freezeLocalFactors,visibleFactors,prepareSearch,LocalFactorSearch,resolveSources} from '../src/research-tools.ts';

function local(runId:string,sourceEndNs?:string):FactorDefinition{
  return {id:'local:'+runId+':0.0@1',origin:'local',runId,revisionId:'0.0@1',operator:'factor-seed',parentRevisionIds:[],
    name:'Volume '+runId,stage:'generation',hypothesis:'Volume persists.',formula:'volume',code:'def factor(df):\n    return df.volume',
    evaluationMode:'time_series',inputs:{fields:['volume']},...(sourceEndNs&&{sourceEndNs})};
}

test('a frozen search survives restart and exposes the same revisions by keyword and by ID',async t=>{
  const dir=await mkdtemp(join(tmpdir(),'az-library-restart-'));
  const db=join(dir,'pi.sqlite');
  let session=createSession(await openNodeSqliteStorage(db));
  t.after(async()=>{await session.close(ctx);await rm(dir,{recursive:true,force:true});});
  const current='new-run',prior=local('early','100'),unknown=local('unknown'),future=local('future','101');
  const active=local(current,'1'),unconfirmed=local('unconfirmed','80');
  const cid=await session.commit(async tx=>{
    const {id}=await tx.createConversation({ownership:{kind:'ownerless'}});
    for(const definition of [prior,future,unknown,active,unconfirmed]){
      await saveLibraryRevision(tx,definition);
      await setLibraryEvaluation(tx,definition.id,definition===unconfirmed?'evaluated':'eligible',
        {runId:definition.runId!,scope:{},scores:{ic:0.99}});
    }
    await freezeLocalFactors(tx,current,'100');
    await prepareSearch(tx,id,{runId:current,generation:0,context:{}});
    return id;
  },ctx);
  const query=async(query:string)=>{
    const api={conversationId:cid,snapshot:session.snapshot.bind(session),commit:session.commit.bind(session)};
    const result=await LocalFactorSearch.execute({query},api,ctx);
    return JSON.parse(result.output[0].text).results;
  };
  const original=await query('volume');
  assert.deepEqual(original.map(r=>r.id),[unconfirmed.id,prior.id]);
  assert.deepEqual((await visibleFactors(session,ctx,current)).map(r=>r.id),[prior.id]);
  await session.commit(async tx=>{
    await setLibraryEvaluation(tx,prior.id,'failed');
    await setLibraryEvaluation(tx,unconfirmed.id,'eligible');
    await saveLibraryRevision(tx,local('parallel','50'));
    await freezeLocalFactors(tx,current,'100');
  },ctx);
  await session.close(ctx);
  session=createSession(await openNodeSqliteStorage(db));
  assert.deepEqual(await query('*'),original);
  assert.deepEqual((await visibleFactors(session,ctx,current)).map(r=>r.id),[prior.id]);
  const [exact]=await query(prior.id);
  assert.equal(exact.validation,'eligible');
  assert.equal(exact.hypothesis,prior.hypothesis);
  assert.equal(exact.scores,undefined);
  for(const hidden of [future,unknown,active,local('parallel')])assert.deepEqual(await query(hidden.id),[]);
  const adopted=await session.commit(tx=>resolveSources(tx,cid,[prior.id,prior.id]),ctx);
  assert.deepEqual(adopted,{sourceIds:[prior.id],sources:[{id:prior.id,title:prior.name}]});
  assert.equal(await session.commit(tx=>resolveSources(tx,cid,[future.id]),ctx),undefined);
});

test('the library keeps both exact parents of a crossover and the intermediate step of its mutation',async t=>{
  const dir=await mkdtemp(join(tmpdir(),'az-library-parents-'));
  const db=join(dir,'pi.sqlite');
  let session=createSession(await openNodeSqliteStorage(db));
  t.after(async()=>{await session.close(ctx);await rm(dir,{recursive:true,force:true});});
  const first=local('first'),second=local('second');
  const cross={...local('cross'),operator:'factor-crossover',parentRevisionIds:[first.id,second.id]};
  const child={...cross,id:'local:cross:0.0@2',revisionId:'0.0@2',operator:'factor-mutate',parentRevisionIds:[cross.id]};
  await session.commit(async tx=>{
    for(const definition of [first,second,cross,child])await saveLibraryRevision(tx,definition);
  },ctx);
  await session.close(ctx);
  session=createSession(await openNodeSqliteStorage(db));
  const lineage=[{libraryId:'local:current:0.0@1',parentLibraryIds:[child.id,first.id]}];
  const ancestors=await libraryAncestors(lineage,id=>session.snapshot(FactorRecord,id,ctx));
  assert.deepEqual(ancestors.map(a=>a.id),[first.id,second.id,cross.id,child.id]);
  assert.deepEqual(ancestors[2].parentRevisionIds,[first.id,second.id]);
  await assert.rejects(libraryAncestors(lineage,async()=>undefined),/FACTOR_PARENT_MISSING/);
});
