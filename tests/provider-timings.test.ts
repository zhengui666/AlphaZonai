import {test} from 'node:test';
import assert from 'node:assert/strict';
import {TurnQueue} from '../src/provider-timings.ts';
test('model slots rotate owners and cancelled waiters never occupy a slot',async()=>{
  const queue=new TurnQueue(),signal=new AbortController().signal,cancel=new AbortController();
  const free=await queue.acquire('a',1,signal);
  const a=queue.acquire('a',1,signal),late=queue.acquire('a',1,signal),b=queue.acquire('b',1,signal);
  const dropped=queue.acquire('dropped',1,cancel.signal);
  cancel.abort();
  await assert.rejects(dropped,/aborted/);
  free();
  (await a)();
  (await b)();
  (await late)();
  assert.equal(queue.active,0);
});

test('model connection ramps after ten clean turns, stops new sends during cooldown and drains to the reduced limit',async t=>{
  t.mock.timers.enable({apis:['Date','setTimeout']});
  const queue=new TurnQueue(),take=()=>queue.acquire('owner',8,new AbortController().signal);
  const a=await take(),b=await take(),third=take();
  for(let i=0;i<9;i++)queue.completed(true);
  assert.equal(queue.active,2);
  queue.completed(true);
  const c=await third;
  assert.equal(queue.active,3);
  queue.rateLimited(1000);
  const fourth=take(),fifth=take();
  a();b();c();
  t.mock.timers.tick(999);
  assert.equal(queue.active,0);
  t.mock.timers.tick(1);
  assert.equal(queue.active,1);
  (await fourth)();
  (await fifth)();
  assert.equal(queue.active,0);
});

test('native recovery releases only its own estimated delay and preserves Retry-After',async t=>{
  t.mock.timers.enable({apis:['Date','setTimeout']});
  const queue=new TurnQueue(),take=()=>queue.acquire('owner',8,new AbortController().signal);
  queue.rateLimited(60_000,'a');
  queue.rateLimited(60_000,'b');
  const first=take(),second=take();
  queue.completed(false,'a');
  t.mock.timers.tick(1000);
  assert.equal(queue.active,0);
  queue.rateLimited(2000);
  queue.completed(false,'b');
  t.mock.timers.tick(1999);
  assert.equal(queue.active,0);
  t.mock.timers.tick(1);
  assert.equal(queue.active,1);
  (await first)();
  (await second)();
});

test('replay slots start at configured capacity without model warmup',async()=>{
  const queue=new TurnQueue(3),signal=new AbortController().signal;
  const take=()=>queue.acquire('replay',3,signal);
  const pending=[take(),take(),take(),take()];
  assert.equal(queue.active,3);
  (await pending[0])();
  for(const release of await Promise.all(pending.slice(1)))release();
  assert.equal(queue.active,0);
});
