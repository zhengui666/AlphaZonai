import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {Store,workflowJob,tableRecord} from '../src/store.ts';

test('one scheduler per database, atomic admission and stale completion after restart',async t=>{
  const dir=await mkdtemp(join(tmpdir(),'alpha-scheduler-'));
  const file=join(dir,'alpha.sqlite');
  const running=Promise.withResolvers<void>(),late=Promise.withResolvers<void>(),done=Promise.withResolvers<void>();
  let attempts=0;
  const work=workflowJob<null,{phase:'start'},number>({
    name:'restart',initial:()=>({phase:'start'}),
    phases:{start:async(_,api)=>{
      const attempt=++attempts;
      if(attempt===1){
        running.resolve();
        await late.promise;
        await assert.rejects(api.commit(()=>({status:'terminal',outcome:{status:'completed',result:attempt}})));
        done.resolve();
        return;
      }
      await api.commit(()=>({status:'terminal',outcome:{status:'completed',result:attempt}}));
    }},
    abort:(_,api)=>api.commit(()=>({status:'terminal',outcome:{status:'aborted'}})),
  });
  let store=new Store(file,[work]);
  t.after(async()=>{await store.close();await rm(dir,{recursive:true,force:true});});
  assert.throws(()=>new Store(file),/STATE_IN_USE/);
  await assert.rejects(store.commit(async tx=>{await tx.enqueue(work,null);throw Error('rollback');}),/rollback/);
  assert.equal(store.db.prepare('SELECT count(*) n FROM jobs').get()!.n,0);
  const id=await store.commit(tx=>tx.enqueue(work,null));
  store.resume();
  await running.promise;
  await store.close();
  store=new Store(file,[work]);
  store.resume();
  const job=await store.waitForJob(id);
  assert.deepEqual(job.state.outcome,{status:'completed',result:2});
  late.resolve();
  await done.promise;
  assert.deepEqual((await store.getJob(id))!.state.outcome,job.state.outcome);
});

test('a blocked job only advances after an explicit wake',async t=>{
  let attempts=0;
  const blocked=Promise.withResolvers<void>();
  const work=workflowJob<null,{phase:'request'},null>({
    name:'suspend',initial:()=>({phase:'request'}),
    phases:{request:async(_,api)=>{
      if(++attempts===1)return api.suspend(()=>blocked.resolve());
      await api.commit(()=>({status:'terminal',outcome:{status:'completed',result:null}}));
    }},
    abort:(_,api)=>api.commit(()=>({status:'terminal',outcome:{status:'aborted'}})),
  });
  const store=new Store(':memory:',[work]);
  t.after(()=>store.close());
  const id=await store.commit(tx=>tx.enqueue(work,null));
  store.resume();
  await blocked.promise;
  assert.equal(await store.commit(tx=>tx.resumePause(id,'old')),false);
  assert.equal(await store.commit(tx=>tx.wake(id)),true);
  store.resume();
  assert.equal((await store.waitForJob(id)).state.outcome?.status,'completed');
  assert.equal(attempts,2);
});
