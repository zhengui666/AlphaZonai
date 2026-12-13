import assert from 'node:assert/strict';
import {mkdtemp, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {test} from 'node:test';
import {setTimeout as delay} from 'node:timers/promises';
import {zstdDecompressSync} from 'node:zlib';
import {BACKGROUND_CONTEXT as ctx, withAbortSignal} from '@earendil-works/chord/context';
import {createModels} from '@earendil-works/pi-ai/models';
import {openaiCodexProvider} from '@earendil-works/pi-ai/providers/openai-codex';
import {AgentDoc, createRegistry, defineExtension, GenerationTask, Harness, hook, ProviderDoc} from '@earendil-works/pi-durable';
import {openNodeSqliteStorage} from '@earendil-works/pi-durable/storage/sqlite/node';
import {createCogAlpha, type Driver, Runs} from '../src/extension.ts';
import {minute} from '../src/method.ts';
import {type CacheArm, routePromptCache} from '../src/prompt-cache.ts';
import {observations, reply} from './fixtures/candidate-generation.mjs';

const modelId = 'gpt-6.2-astra';
const model = {id:modelId, provider:'openai-codex', api:'openai-codex-responses'};

test('only supported workflows and their fixed instructions participate in cache routing', () => {
  const payload = {prompt_cache_key:'private-session-id', input:[
    {role:'developer', content:'Version one'}, {role:'user', content:'Private hypothesis'},
    {role:'assistant', content:'Private answer'}, {role:'developer', content:'Late instruction'},
  ], tools:[], stream:true, reasoning:{effort:'high'}};
  const original = structuredClone(payload);
  const route = (input = payload.input, id = modelId) =>
    routePromptCache('family', 'miner', {model:{...model, id}, payload:{...payload, input}})?.payload as typeof payload | undefined;
  const shared = route()!;
  assert.match(shared.prompt_cache_key, /^[0-9a-f]{64}$/);
  assert.deepEqual({...shared, prompt_cache_key:payload.prompt_cache_key}, payload);
  assert.equal(route([payload.input[0], {role:'user', content:'Different person and hypothesis'}])!.prompt_cache_key, shared.prompt_cache_key);
  assert.notEqual(route([{role:'developer', content:'New version'}, ...payload.input.slice(1)])!.prompt_cache_key, shared.prompt_cache_key);
  assert.notEqual(route(payload.input, 'another-model')!.prompt_cache_key, shared.prompt_cache_key);
  assert.equal(route(payload.input.slice(1)), undefined);
  for (const arm of ['family','omit'] as const) {
    assert.equal(routePromptCache(arm, undefined, {model,payload}), undefined);
    for (const unused of [{provider:'openai'}, {api:'openai-responses'}]) {
      assert.equal(routePromptCache(arm, 'miner', {model:{...model, ...unused}, payload}), undefined);
    }
  }
  assert.equal(routePromptCache('session', 'miner', {model,payload}), undefined);
  const {prompt_cache_key, ...withoutKey} = payload;
  assert.deepEqual(routePromptCache('omit', 'miner', {model,payload})?.payload, withoutKey);
  for (const arm of ['family','omit'] as const) assert.equal(routePromptCache(arm, 'miner', {model,payload:withoutKey}), undefined);
  assert.deepEqual(payload, original);
});

type Family = 'miner' | 'reviewer' | 'promotion' | 'lead';
type FullRequest = {family:Family; label:string; session:string; conversation:string; prompt:string; turn:number; body:any};
const userText = (item:any): string => typeof item.content === 'string' ? item.content : item.content.map((part:any) => part.text).join('');
const branchId = (prompt:string) => /\nBranch (\d+\.\d+) · /.exec(prompt)?.[1];

async function exercise(arm:CacheArm) {
  const dir = await mkdtemp(join(tmpdir(), 'az-cache-contract-'));
  const nativeSocket = globalThis.WebSocket;
  const active = new Map<string,FullRequest>();
  const frames = new Map<string,any[]>();
  const familyKeys = new Map<Family,string>();
  const firstPromptPrefixes = new Map<Family,string>();
  const continuations = new Set<string>();
  const reports:string[] = [];
  const answers = new Map<string,object>();
  const repairs = new Map<string,number>();
  const heldRetry = Promise.withResolvers<void>();
  let fetches = 0;

  function inspectFrame(transport:'ws'|'sse', headers:Headers, body:any, socket?:object) {
    const session = headers.get('session-id')!;
    const full = active.get(session)!;
    assert.ok(full, 'Every transport request belongs to its Pi provider session');
    assert.equal(headers.get('x-client-request-id'), full.session);
    const {prompt_cache_key:key, ...rendered} = body;
    const {prompt_cache_key:baseline, ...expected} = full.body;
    assert.equal(baseline, full.session);
    if (arm === 'session') assert.equal(key, baseline);
    else if (arm === 'omit') assert.ok(!Object.hasOwn(body, 'prompt_cache_key'));
    else {
      assert.match(key, /^[a-f0-9]{64}$/);
      if (familyKeys.has(full.family)) assert.equal(key, familyKeys.get(full.family));
      familyKeys.set(full.family, key);
    }
    if (transport === 'ws') {
      assert.equal(rendered.type, 'response.create');
      delete rendered.type;
    }
    if (rendered.previous_response_id) {
      assert.equal(transport, 'ws');
      assert.equal(answers.get(rendered.previous_response_id), socket, 'A continuation uses its own open socket');
      assert.equal(rendered.previous_response_id, `resp-${full.label}-${full.turn-1}`);
      assert.equal(rendered.input.filter((item:any) => item.role === 'user').length, 1);
      assert.ok(rendered.input.every((item:any) => item.role !== 'assistant'));
      assert.deepEqual(rendered.input, expected.input.slice(-rendered.input.length));
      delete rendered.previous_response_id;
      rendered.input = expected.input;
      continuations.add(full.label);
    }
    assert.deepEqual(rendered, expected, 'Only the body cache key can differ from the adapter-rendered request');
    const normalizedHeaders = Object.fromEntries(headers);
    // Each arm runs a fresh Pi database. Compare the identities by their verified conversation memberships.
    normalizedHeaders['session-id'] = normalizedHeaders['x-client-request-id'] = full.label;
    const comparable = {...body};
    delete comparable.prompt_cache_key;
    const seen = frames.get(full.label) ?? [];
    seen.push({transport, headers:normalizedHeaders, body:comparable});
    frames.set(full.label, seen);
    return full;
  }
  function receive(...args:Parameters<typeof inspectFrame>) {
    try {return inspectFrame(...args);}
    catch (error) {reports.push(String(error)); throw error;}
  }
  function events(full:FullRequest, socket?:object) {
    const id = `resp-${full.label}-${full.turn}`;
    if (socket) answers.set(id, socket);
    const [, answer] = reply(full.prompt, repairs);
    const item = {type:'message', id:`msg-${full.label}-${full.turn}`, role:'assistant', content:[{type:'output_text', text:JSON.stringify(answer)}]};
    return [{type:'response.created',response:{id}}, {type:'response.output_item.done',output_index:0,item},
      {type:'response.completed',response:{id,status:'completed',output:[item]}}];
  }
  class FixtureSocket extends EventTarget {
    headers:Headers;
    readyState = 1;
    constructor(_url:string, options:{headers:Record<string,string>}) {
      super();
      this.headers = new Headers(options.headers);
      setImmediate(() => this.dispatchEvent(new Event('open')));
    }
    send(data:string) {
      const full = receive('ws', this.headers, JSON.parse(data), this);
      // Drop a later review before any response event. The adapter must send full history over SSE.
      if (full.label === '0.2-reviewer' && full.turn === 2) {
        setImmediate(() => this.dispatchEvent(new Event('error')));
        return;
      }
      const response = events(full, this);
      setImmediate(() => response.forEach(event => this.dispatchEvent(new MessageEvent('message', {data:JSON.stringify(event)}))));
    }
    close() {this.readyState = 3;}
  }
  const fetchFixture:typeof fetch = async (_url, init) => {
    const headers = new Headers(init!.headers);
    const body = headers.get('content-encoding') === 'zstd' ? zstdDecompressSync(init!.body as Uint8Array).toString() : String(init!.body);
    const full = receive('sse', headers, JSON.parse(body));
    assert.equal(full.label, '0.2-reviewer');
    assert.equal(full.turn, 2);
    fetches++;
    if (fetches === 1) return new Response('Server overloaded', {status:503, headers:{'retry-after-ms':'1'}});
    if (fetches === 2) {
      heldRetry.resolve();
      await delay(30_000, undefined, {signal:init!.signal!});
      throw Error('The in-flight retry should stop when the harness closes');
    }
    return new Response(events(full).map(event => 'data: '+JSON.stringify(event)+'\n\n').join(''), {headers:{'Content-Type':'text/event-stream'}});
  };
  const provider = openaiCodexProvider(), models = createModels();
  const jwt = 'fixture.'+btoa(JSON.stringify({'https://api.openai.com/auth':{chatgpt_account_id:'local-fixture'}}))+'.fixture';
  models.setProvider({...provider, auth:{apiKey:{name:'Local transport',resolve:async()=>({auth:{apiKey:jwt},source:'fixture'})}},
    streamSimple:(m, transcript, options) => provider.streamSimple(m, transcript, {...options, transport:'auto', fetch:fetchFixture})});
  const workers = {stateDir:dir, nautilusSettings:async()=>({python:'python3',targets:[]}),
    ...(arm === 'family' ? {} : {promptCacheArm:arm})};
  const driver:Driver = {
    keys:['quality'], contract:'Use a native price or size.', prepare:async()=>({rows:120,labelRows:119,columns:['size','price']}),
    score:async code => ({scores:{quality:code.includes('+') ? 3 : code.includes('price') ? 2 : 1}}),
  };
  // A read-only observer captures the actual Codex payload before the application hook.
  const observe = defineExtension({name:'test.rendered-request', hooks:[hook(GenerationTask, {
    beforeProviderRequest:async (request,api,context) => {
      const body = JSON.parse(JSON.stringify(request.payload));
      const users = body.input.filter((item:any) => item.role === 'user').map(userText);
      const prompt = users.at(-1)!;
      const instructions = (await api.snapshot(AgentDoc, api.conversationId, context))!.instructions!;
      const role = instructions.split('\n')[0].toLowerCase();
      const family = prompt.includes('Independently confirm this revision for promotion.') ? 'promotion' : role as Family;
      const branch = branchId(prompt);
      if (family !== 'lead') {
        assert.ok(branch);
        const branchStart = prompt.indexOf(`\nBranch ${branch} · `);
        const fixed = prompt.slice(0, branchStart), material = prompt.slice(branchStart);
        assert.ok(fixed.includes('Use a native price or size.'), 'Shared factor contract must precede branch data');
        assert.ok(!fixed.includes('Lead brief:') && material.includes('Lead brief:'));
        if (family !== 'miner') {
          assert.ok(fixed.includes('Assess both criteria independently') && fixed.includes('Return JSON {"codeQuality"'));
          assert.ok(!fixed.includes('Candidate:') && material.includes('Candidate:'));
        }
        if (users.length === 1) {
          const previous = firstPromptPrefixes.get(family);
          assert.equal(fixed, previous ?? fixed, 'First calls in this workload share the same prompt text before branch data');
          firstPromptPrefixes.set(family, fixed);
        } else if (family === 'miner' && /\n\{"candidate":/.test(material)) {
          assert.ok(material.includes('"reason":'));
        }
        for (const previous of users) assert.equal(branchId(previous), branch, 'Candidate histories must stay private');
      }
      if (family === 'promotion') {
        assert.equal(role, 'reviewer');
        assert.equal(users.length, 1);
        assert.ok(body.input.every((item:any) => item.role !== 'assistant'));
        const reviewed = [...active.values()].find(r => r.label === branch+'-reviewer')!;
        assert.ok(prompt.startsWith(reviewed.prompt+'\nIndependently confirm'), 'Promotion reuses the reviewed input in a fresh conversation');
      }
      const label = family === 'lead' ? 'lead' : `${branch}-${family}`;
      for (const item of body.input.filter((item:any) => item.role === 'assistant')) {
        assert.ok(item.id.startsWith(`msg-${label}-`), 'Every earlier answer belongs to this conversation');
      }
      const session = (await api.snapshot(ProviderDoc, api.conversationId, context))!.sessionId;
      assert.equal(active.get(session)?.label ?? label, label);
      active.set(session, {family, label, session, conversation:api.conversationId, prompt, turn:users.length, body});
    },
  })]});
  const open = async () => {
    const {extension, Run} = createCogAlpha(workers, driver);
    const registry = createRegistry();
    registry.install(observe);
    registry.install(extension);
    const harness = await Harness.open(await openNodeSqliteStorage(join(dir,'pi.db')),
      {models, registry, onReport:r=>reports.push(String(r.error)), settings:{stream:{maxRetries:1}}}, ctx);
    return {harness, Run};
  };
  globalThis.WebSocket = FixtureSocket as unknown as typeof WebSocket;
  let harness:Harness | undefined;
  try {
    const first = await open();
    harness = first.harness;
    const root = await harness.root(ctx, {agent:{model:{provider:model.provider, modelId}, thinkingLevel:'medium'}});
    const task = await root.commit(async tx => {
      (await tx.doc(Runs,root.id)).runs.contract = {id:'contract',status:'queued',generations:[]};
      return tx.createTask(first.Run, {...observations,id:'contract',seed:17,leadPlanning:true,
        rules:{...minute,initial:3,generations:0,parents:2,qualified:0.25,elite:0.75,floors:[-1],eliteFloors:[-1]}},
      {ownership:{kind:'conversation'}});
    }, ctx);
    const timeout = withAbortSignal(AbortSignal.timeout(10_000), ctx);
    await Promise.race([heldRetry.promise, harness.waitForTask(task, timeout).then(() =>
      assert.fail(reports[0] || 'Missing SSE fallback and retry'))]);
    await harness.close(ctx);
    harness = (await open()).harness;
    await harness.waitForTask(task, timeout);
    const run = (await harness.snapshot(Runs,root.id,ctx))!.runs.contract;
    assert.equal(run.status, 'completed', run.error);
    const [generation] = run.generations;
    assert.deepEqual(generation.elites, ['0.2']);
    assert.deepEqual(generation.parents, ['0.2','0.1']);
    assert.deepEqual(generation.rows.map((row:any) => row.revisions.length), [1,1,2]);
    const expected = new Map([[generation.lead.sessionId, 'lead']]);
    for (const row of generation.rows) {
      for (const family of ['miner','reviewer']) expected.set(row.sessions[family], `${row.id}-${family}`);
      if (row.promotion) expected.set(row.promotion.sessionId, `${row.id}-promotion`);
    }
    assert.equal(expected.size, 9, 'The Lead, six candidate conversations and two fresh promotion reviewers must be distinct');
    assert.equal(active.size, expected.size, 'Pi must keep each provider session across retry and reopen');
    for (const full of active.values()) assert.equal(expected.get(full.conversation), full.label);
    assert.equal(fetches, 3);
    assert.deepEqual(reports, []);
    assert.ok(continuations.has('0.2-miner') && continuations.has('0.2-reviewer'));
    const fallback = frames.get('0.2-reviewer')!;
    assert.ok(fallback.find(frame => frame.transport === 'ws' && frame.body.previous_response_id));
    const http = fallback.filter(frame => frame.transport === 'sse');
    assert.deepEqual(http, [http[0],http[0],http[0]], 'The fallback request, HTTP retry and reopened generation preserve identity and full input');
    if (arm === 'family') {
      assert.deepEqual([...familyKeys.keys()].sort(), ['lead','miner','promotion','reviewer']);
      assert.equal(familyKeys.get('promotion'), familyKeys.get('reviewer'));
      assert.equal(new Set(familyKeys.values()).size, 3);
    }
    return frames;
  } finally {
    try {await harness?.close(ctx);} finally {globalThis.WebSocket = nativeSocket; await rm(dir,{recursive:true,force:true});}
  }
}

test('default Codex cache routing shares keys and preserves candidate histories, sockets, retries, promotion and SQLite resume', async () => {
  const baseline = await exercise('session');
  for (const arm of ['family','omit'] as const) assert.deepEqual(await exercise(arm), baseline);
});
