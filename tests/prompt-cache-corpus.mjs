import {piAsk} from '../src/agent.ts';
import {RunRecord} from '../src/run-state.ts';
import {config,startRun} from './workflow-fixture.ts';
import assert from 'node:assert/strict';
import {mkdtemp, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {zstdDecompressSync} from 'node:zlib';
import {BACKGROUND_CONTEXT as ctx, withAbortSignal} from '@earendil-works/chord/context';
import {createModels} from '@earendil-works/pi-ai/models';
import {openaiCodexProvider} from '@earendil-works/pi-ai/providers/openai-codex';
import {createRegistry, Harness} from '@earendil-works/pi-durable';
import {openNodeSqliteStorage} from '@earendil-works/pi-durable/storage/sqlite/node';
import {createCogAlpha, setModelSpeed} from '../src/extension.ts';
import {minute} from '../src/method.ts';
import {choice, modelView} from '../src/model-settings.ts';
import {makeCatalog, observations, script} from './fixtures/candidate-generation.mjs';

// The local Codex renderer needs an account-shaped claim. The fetch below always
// returns fixture SSE in memory. An optional caller runs the measured request.
const claim = {'https://api.openai.com/auth':{chatgpt_account_id:'fixture'}};
const localKey = `fixture.${Buffer.from(JSON.stringify(claim)).toString('base64')}.fixture`;

function frozenResponse(id, value) {
  const item = {type:'message', id:'msg_' + id, role:'assistant', content:[{type:'output_text', text:JSON.stringify(value)}]};
  const events = [
    {type:'response.created', response:{id:'resp_' + id}},
    {type:'response.output_item.done', output_index:0, item},
    {type:'response.completed', response:{id:'resp_' + id, status:'completed', output:[item]}},
  ];
  return new Response(events.map(e => 'data: ' + JSON.stringify(e) + '\n\n').join(''),
    {headers:{'Content-Type':'text/event-stream'}});
}

function lastPrompt(context) {
  const content = context.messages.findLast(message => message.role === 'user').content;
  return typeof content === 'string' ? content : content.map(part => part.text).join('');
}

// Collect one complete, naturally dispatched minute generation per call. Pi owns
// the sessions. Its requests use the current role instructions, tools and history.
// Identical scripted answers keep every subsequent request comparable across arms.
export async function buildPromptCacheCorpus({modelId, thinkingLevel, speed = null, python = process.env.PYTHON || 'python3',
  promptCacheArm, onCall, signal = AbortSignal.timeout(5 * 60_000)}) {
  signal.throwIfAborted();
  const directory = await mkdtemp(join(tmpdir(), 'az-cache-'));
  const abort = new AbortController();
  const active = AbortSignal.any([abort.signal, signal]);
  const provider = openaiCodexProvider();
  const models = createModels();
  const sessions = new Set(), transcripts = new Map(), {submit,reply} = script(piAsk);
  const entries = [];
  const fanOut = minute.initial;
  let harness;
  try {
    choice({provider:'openai-codex', model:modelId, thinking:thinkingLevel, speed}, provider.getModels().map(modelView));
    models.setProvider({...provider,
      auth:{apiKey:{name:'Fixed corpus', resolve:async () => ({auth:{apiKey:localKey}, source:'fixture'})}},
      streamSimple(model, context, options) {
        const prompt = lastPrompt(context);
        const {family,candidate,value:scripted}=reply(prompt);
        const conversation = family === 'lead' ? 'lead' : family + ':' + candidate;
        const sessionId = options.sessionId;
        assert.ok(sessionId);
        if (!transcripts.has(conversation)) {
          assert.ok(!sessions.has(sessionId), 'Different conversations shared a provider session');
          transcripts.set(conversation, {sessionId, turns:0});
          sessions.add(sessionId);
        }
        const transcript = transcripts.get(conversation);
        assert.equal(sessionId, transcript.sessionId);
        const turn = ++transcript.turns;
        // Exercise the existing promotion format retry with a frozen incomplete
        // response. The next turn must belong to this independent reviewer.
        const value = family === 'promotion' && turn === 1 ? {codeQuality:scripted.codeQuality} : scripted;
        const frozenOptions = {};
        for (const key of ['reasoning','thinkingBudgets','transport','cacheRetention','disableContinuation',
          'temperature','maxTokens','samplingParams','toolChoice','identity','timeoutMs','websocketConnectTimeoutMs',
          'maxRetries','maxRetryDelayMs']) {
          if (options[key] !== undefined) frozenOptions[key] = structuredClone(options[key]);
        }
        return provider.streamSimple(model, context, {...options, transport:'sse', fetch:async (_url, init) => {
          try {
            active.throwIfAborted();
            const json = init.headers.get('content-encoding') === 'zstd' ? zstdDecompressSync(init.body) : init.body;
            const {prompt_cache_key:cacheKey, ...body} = JSON.parse(json);
            const entry = {family, conversation, turn, context:structuredClone(context), options:frozenOptions, body};
            entries.push(entry);
            await onCall?.(entry, {model, sessionId, beforeProviderRequest:options.onPayload, cacheKey, signal:active});
            return frozenResponse(conversation.replace(/[^a-z0-9]/g, '_') + '_' + turn, value);
          } catch (error) {
            abort.abort(error);
            throw error;
          }
        }});
      }
    });

    const {extension, Run} = createCogAlpha({stateDir:directory, nautilusSettings:async () => ({python, targets:[]}), promptCacheArm},undefined,submit);
    const registry = createRegistry();
    registry.install(extension);
    const catalog = join(directory, 'catalog');
    makeCatalog(catalog, python);
    harness = await Harness.open(await openNodeSqliteStorage(join(directory, 'pi.sqlite')), {registry, models}, ctx);
    const root = await harness.root(ctx, {agent:{model:{provider:'openai-codex', modelId}, thinkingLevel}});
    const id = 'fixed-minute-generation';
    const task = await root.commit(async tx => {
      await setModelSpeed(tx, root.id, speed);
      const selected={provider:'openai-codex',model:modelId,thinking:thinkingLevel,speed};
      return startRun(tx,Run,config(id,{...selected,catalog,...observations,seed:17,profiles:{lead:selected,research:selected,coder:selected,reviewer:selected},
        rules:{...minute,generations:1,maxCandidates:fanOut,maxModelCalls:fanOut*15}}));
    }, ctx);
    harness.resume();
    try {
      await harness.waitForTask(task, withAbortSignal(active, ctx));
    } catch (error) {
      active.throwIfAborted();
      throw error;
    }
    const run = await harness.snapshot(RunRecord,id,ctx);
    assert.equal(run.status, 'completed', run.error);
    const [generation] = run.generations;
    assert.equal(generation.rows.length, fanOut);
    for (const family of ['research','coder']) {
      assert.equal(entries.filter(entry => entry.family === family && entry.turn === 1).length, fanOut);
    }
    const reviewed=generation.rows.filter(row=>row.sessions.reviewer).length;
    assert.equal(entries.filter(entry=>entry.family==='reviewer'&&entry.turn===1).length,reviewed);
    assert.equal(transcripts.get('lead').turns, 1);
    assert.ok(generation.rows.some(row => row.promotion?.status === 'confirmed'));
    assert.equal(entries.length, Object.keys(generation.modelCalls).length);
    return {modelId, thinkingLevel, speed, fanOut, entries};
  } finally {
    await harness?.close(ctx);
    await rm(directory, {recursive:true, force:true});
  }
}
