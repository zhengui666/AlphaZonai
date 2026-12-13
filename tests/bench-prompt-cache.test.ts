import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {test} from 'node:test';
import {setTimeout as delay} from 'node:timers/promises';
import type {Context} from '@earendil-works/pi-ai';
import {createModels} from '@earendil-works/pi-ai/models';
import {openaiProvider} from '@earendil-works/pi-ai/providers/openai';
import {openaiCodexProvider} from '@earendil-works/pi-ai/providers/openai-codex';
import {cleanupSessionResources} from '@earendil-works/pi-ai/session-resources';
import {missingEvidence, observeSockets, requestBudget, runMeasuredCall} from './bench-prompt-cache.mjs';
import {routePromptCache} from '../src/prompt-cache.ts';

const provider = openaiCodexProvider();
const claims = {'https://api.openai.com/auth':{chatgpt_account_id:'fixture'}};
const token = `fixture.${Buffer.from(JSON.stringify(claims)).toString('base64')}.fixture`;
const models = createModels();
models.setProvider({...provider, auth:{apiKey:{name:'Fixture', resolve:async () => ({auth:{apiKey:token}, source:'fixture'})}}});
const model = models.getModel('openai-codex','gpt-6.2-astra')!;
const context = {systemPrompt:'Invariant operating instructions', messages:[{role:'user' as const, content:'Evaluate a fixed research draft.', timestamp:1}]};
function response(delta = true) {
  const usage = {input_tokens:1152,input_tokens_details:{cached_tokens:1024},output_tokens:21,output_tokens_details:{reasoning_tokens:13}};
  const item = {type:'message',id:'message',role:'assistant',content:[{type:'output_text',text:'ok'}]};
  return new Response(new ReadableStream({async start(controller) {
    const emit = (event:object) => controller.enqueue(new TextEncoder().encode('data: ' + JSON.stringify(event) + '\n\n'));
    emit({type:'response.created',response:{id:'response'}});
    await delay(12);
    emit({type:'response.output_item.added',output_index:0,item:{...item,content:[]}});
    if (delta) emit({type:'response.output_text.delta',output_index:0,content_index:0,delta:'ok'});
    emit({type:'response.output_item.done',output_index:0,item});
    emit({type:'response.completed',response:{id:'response',status:'completed',output:[item],usage}});
    controller.close();
  }}), {headers:{'Content-Type':'text/event-stream'}});
}

async function renderReference(input:Context, sessionId:string) {
  let referenceBody;
  const message = await models.streamSimple(model, input, {sessionId, transport:'sse', fetch:async () => response(),
    onPayload(payload:any) { const {prompt_cache_key, ...body} = JSON.parse(JSON.stringify(payload)); referenceBody = body; },
  }).result();
  return {referenceBody, message};
}

async function fixture(maxRequests = 3, arm = 'family' as 'family'|'omit') {
  const sessionId = randomUUID(), stop = new AbortController();
  const {referenceBody, message} = await renderReference(context, sessionId);
  return {model, models, arm, pair:1, entry:{family:'miner',conversation:'branch one',turn:1,context,options:{}},
    referenceBody, message, sessionId, stop, samples:[] as any[], budget:requestBudget(maxRequests, stop),
    beforeProviderRequest:(payload:any) => routePromptCache(arm, 'miner', {model, payload})?.payload};
}

test('OpenAI Responses shares a family key while preserving session headers, input and cache retention', async () => {
  const api = openaiProvider();
  const apiModel = api.getModels().find(m => m.id === 'gpt-6.2-astra')!;
  const keys:(string|undefined)[] = [];
  for (const cacheRetention of ['short', 'long', 'none'] as const) {
    const sessionId = randomUUID();
    const input = {messages:[{role:'system' as const, content:context.systemPrompt, timestamp:0},
      {...context.messages[0], content:sessionId}]};
    let original:Record<string,unknown>;
    const result = await api.streamSimple(apiModel, input, {apiKey:'sk-local-test', sessionId, cacheRetention, maxRetries:0,
      onPayload(payload) {
        original = JSON.parse(JSON.stringify(payload));
        return routePromptCache('family', 'lead', {model:apiModel, payload})?.payload;
      },
      fetch:async (url, init) => {
        const request = new Request(url, init);
        const {prompt_cache_key:key, ...body} = await request.json();
        const {prompt_cache_key:sessionKey, ...expected} = original;
        assert.equal(sessionKey, cacheRetention === 'none' ? undefined : sessionId);
        assert.equal(request.headers.get('session-id'), sessionKey ?? null);
        assert.equal(request.headers.get('x-client-request-id'), sessionKey ?? null);
        assert.deepEqual(body, expected);
        if (cacheRetention === 'long') assert.deepEqual(body.prompt_cache_options, {ttl:'30m'});
        keys.push(key);
        return response();
      },
    }).result();
    assert.equal(result.stopReason, 'stop', result.errorMessage);
  }
  assert.ok(keys[0]);
  assert.deepEqual(keys, [keys[0], keys[0], undefined]);
});

test('failed socket dial, HTTP retry and delivered tokens all count toward a measured call', async () => {
  const run = await fixture();
  const native = globalThis.WebSocket;
  let dials = 0, posts = 0;
  globalThis.WebSocket = class {constructor() { dials++; throw Error('fixture socket unavailable'); }} as any;
  try {
    await observeSockets(() => runMeasuredCall({...run, entry:{...run.entry, options:{maxRetries:1}}, send:async () => {
      if (++posts === 1) return new Response('busy', {status:503, headers:{'retry-after-ms':'0'}});
      return response();
    }}));
    assert.equal(dials, 1);
    assert.equal(posts, 2);
    assert.equal(run.budget.attempts, 3);
    assert.deepEqual(run.samples.map(r => [r.transport, r.status, r.retry]), [
      ['websocket','failed',false], ['sse','failed',true], ['sse','succeeded',true],
    ]);
    const terminal = run.samples.at(-1)!;
    assert.equal(run.samples[1].httpStatus, 503);
    assert.ok(terminal.firstTokenMs >= 8);
    assert.ok(terminal.requestDurationMs >= terminal.durationMs);
    assert.deepEqual(terminal.usage, {inputTokens:1152,cachedInputTokens:1024,outputTokens:21,reasoningTokens:13});
  } finally { globalThis.WebSocket = native; cleanupSessionResources(run.sessionId); }
});

test('a later turn on the same open socket uses another slot in the request budget', async () => {
  const run = await fixture(2), native = globalThis.WebSocket;
  const later = {systemPrompt:context.systemPrompt, messages:[...context.messages, run.message,
    {role:'user' as const,content:'Review the second draft.',timestamp:3}]};
  const {referenceBody} = await renderReference(later, run.sessionId);
  let dials = 0, frames = 0;
  globalThis.WebSocket = class extends EventTarget {
    readyState = 1;
    constructor() { super(); dials++; setImmediate(() => this.dispatchEvent(new Event('open'))); }
    send() {
      frames++;
      const item = {type:'message',id:'msg',role:'assistant',content:[{type:'output_text',text:'ok'}]};
      const events = [{type:'response.output_item.done',output_index:0,item},
        {type:'response.completed',response:{id:'resp' + frames,status:'completed',output:[item]}}];
      setImmediate(() => events.forEach(e => this.dispatchEvent(new MessageEvent('message',{data:JSON.stringify(e)}))));
    }
    close() { this.readyState = 3; }
  } as any;
  try {
    const send = async () => { throw Error('Unexpected SSE fallback'); };
    await observeSockets(async () => {
      await runMeasuredCall({...run, send});
      await runMeasuredCall({...run, entry:{...run.entry, turn:2, context:later}, referenceBody, send});
      await assert.rejects(runMeasuredCall({...run, send}), /REQUEST_BUDGET_EXHAUSTED/);
    });
    assert.equal(dials, 1);
    assert.equal(frames, 2);
    assert.equal(run.budget.attempts, 2);
    assert.deepEqual(run.samples.map(r => [r.turn,r.status,r.wireRequest,r.retry]), [
      ['first','succeeded',true,false], ['later','succeeded',true,false],
    ]);
  } finally { globalThis.WebSocket = native; cleanupSessionResources(run.sessionId); }
});

test('fan-out debits actual attempts atomically and a depleted budget prevents adapter retries', async () => {
  const stop = new AbortController();
  const budget = requestBudget(4, stop);
  const admissions = await Promise.allSettled(Array.from({length:24}, async () => budget.charge()));
  assert.equal(admissions.filter(a => a.status === 'fulfilled').length, 4);
  assert.equal(budget.attempts, 4);
  const expired = requestBudget(4, new AbortController(), performance.now() - 1);
  assert.throws(() => expired.charge(), /TIME_BUDGET_EXHAUSTED/);
  assert.equal(expired.attempts, 0);
  const run = await fixture(1);
  let posts = 0;
  await assert.rejects(runMeasuredCall({...run, entry:{...run.entry, options:{transport:'sse',maxRetries:1}}, send:async () => {
    posts++;
    return new Response('busy', {status:503, headers:{'retry-after-ms':'0'}});
  }}), /REQUEST_BUDGET_EXHAUSTED/);
  assert.equal(posts, 1);
  assert.deepEqual(run.samples.map(r => r.status), ['failed']);
});

test('unobserved content timings stay missing and an input mismatch stops before the network', async () => {
  const run = await fixture();
  await runMeasuredCall({...run, entry:{...run.entry, options:{transport:'sse'}}, send:async () => response(false)});
  assert.equal(run.samples[0].firstTokenMs, null);
  assert.equal(run.samples[0].requestFirstTokenMs, null);
  await assert.rejects(runMeasuredCall({...run, referenceBody:{...run.referenceBody, temperature:99},
    send:async () => { throw Error('Unexpected network call'); }}), /RENDERED_REQUEST_MISMATCH/);
  assert.equal(run.budget.attempts, 1);
});

test('an actual server rejection of an omitted key is identifiable separately from an outage', async () => {
  const run = await fixture(1, 'omit');
  const result = runMeasuredCall({...run, entry:{...run.entry, options:{transport:'sse'}},
    send:async () => Response.json({error:{message:'Missing required parameter prompt_cache_key'}},{status:400})});
  await assert.rejects(result, /OMIT_KEY_REJECTED/);
  assert.equal(run.samples[0].status, 'failed');
  assert.equal(run.samples[0].httpStatus, 400);
});

test('a fully dispatched pair needs raw cache and token measurements in each required role and turn', () => {
  const entries = ['miner','reviewer','promotion'].flatMap(family => [1,2].map(turn => ({family, turn})));
  const samples = entries.map(e => ({pair:1, arm:'family', family:e.family, turn:e.turn === 1 ? 'first' : 'later',
    status:'succeeded', requestFirstTokenMs:30, requestDurationMs:70,
    usage:{inputTokens:900, cachedInputTokens:0, outputTokens:10, reasoningTokens:0}}));
  assert.deepEqual(missingEvidence(entries, samples, [1], ['family']), []);
  const last = samples.length - 1;
  const partial = [...samples.slice(0,last),
    {...samples[last], requestFirstTokenMs:null, usage:{...samples[last].usage, reasoningTokens:null}},
    {...samples[last], status:'failed'}];
  assert.deepEqual(missingEvidence(entries, partial, [1], ['family']), [
    {pair:1, arm:'family', family:'promotion', turn:'later', expected:1, observed:{firstToken:0, reasoningTokens:0}},
  ]);
});
