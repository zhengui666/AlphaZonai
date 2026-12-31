import test from 'node:test';
import assert from 'node:assert/strict';
import {sharedReplay} from '../src/shared-replay.ts';

test('concurrent identical replays share work while cancellation is local',async()=>{
  const join=sharedReplay<number>(),a=new AbortController(),b=new AbortController();
  const done=Promise.withResolvers<number>();
  let calls=0;
  const run=async(signal:AbortSignal)=>{
    calls++;
    await done.promise;
    signal.throwIfAborted();
    return 42;
  };
  const first=join('same','a',a.signal,run);
  const second=join('same','b',b.signal,run);
  a.abort();
  await assert.rejects(first,{name:'AbortError'});
  done.resolve(1);
  assert.deepEqual(await second,{owner:'a',value:42});
  assert.equal(calls,1);
  await assert.rejects(join('same','c',b.signal,async()=>{throw Error('retry');}),/retry/);
  assert.deepEqual(await join('same','d',b.signal,run),{owner:'d',value:42});
});

test('last cancelled waiter releases the worker',async()=>{
  const controller=new AbortController();
  let aborted=false;
  const task=sharedReplay()('same','a',controller.signal,signal=>new Promise((_,reject)=>{
    signal.addEventListener('abort',()=>{aborted=true;reject(signal.reason);});
  }));
  controller.abort();
  await assert.rejects(task);
  assert.equal(aborted,true);
});
