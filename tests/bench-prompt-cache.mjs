import {AsyncLocalStorage} from 'node:async_hooks';
import {createHash} from 'node:crypto';
import {resolve} from 'node:path';
import {parseArgs, isDeepStrictEqual} from 'node:util';
import {getOpenAICodexWebSocketDebugStats} from '@earendil-works/pi-ai/api/openai-codex-responses';
import {cleanupSessionResources} from '@earendil-works/pi-ai/session-resources';
import {modelStore, createSettingsModels, modelView, isolateModelEnvironment} from '../src/model-settings.ts';
import {settingsStore} from '../src/settings.ts';
import {summarizePromptCache} from './prompt-cache-metrics.mjs';
import {routePromptCache} from '../src/prompt-cache.ts';

const providerId = 'openai-codex';
const arms = ['session', 'family', 'omit'];
const contentDeltas = new Set(['response.output_text.delta', 'response.refusal.delta',
  'response.reasoning_summary_text.delta', 'response.reasoning_text.delta']);
const callScope = new AsyncLocalStorage();
const tokenCount = n => Number.isSafeInteger(n) && n >= 0 ? n : null;
const elapsed = (from, to = performance.now()) => Math.round(to - from);
const slot = entry => `${entry.conversation}/${entry.turn}`;
const withoutKey = body => { const {prompt_cache_key, ...rest} = body; return rest; };

// Count a WebSocket dial (including a failed handshake), one request on a reused socket, or an SSE POST.
// The debit happens synchronously before the native operation, including retries racing in a full fan-out.
export function requestBudget(maxRequests, stop, deadline = Infinity) {
  let attempts = 0;
  return {
    get attempts() { return attempts; },
    charge() {
      if (performance.now() >= deadline) stop.abort(new Error('TIME_BUDGET_EXHAUSTED'));
      stop.signal.throwIfAborted();
      if (attempts >= maxRequests) {
        const error = new Error('REQUEST_BUDGET_EXHAUSTED');
        stop.abort(error);
        throw error;
      }
      attempts++;
    },
  };
}

// Pi's Node adapter constructs the global native WebSocket and exposes an injectable fetch only for SSE.
// Keep the native socket, frames and event delivery. Associate reconnects and sends with the active call.
export async function observeSockets(run) {
  const Native = globalThis.WebSocket;
  if (!Native) return run();
  globalThis.WebSocket = new Proxy(Native, {construct(target, args, newTarget) {
    const call = callScope.getStore();
    if (!call) return Reflect.construct(target, args, newTarget);
    call.start('websocket');
    const socket = Reflect.construct(target, args, newTarget);
    let firstSend = true;
    const send = socket.send;
    socket.send = function(frame) {
      const current = callScope.getStore();
      // The dial was already charged; subsequent sends use this same native socket.
      if (current) {
        if (!firstSend) current.start('websocket');
        current.wsFrame();
      }
      firstSend = false;
      return send.call(this, frame);
    };
    return socket;
  }});
  try { return await run(); } finally { globalThis.WebSocket = Native; }
}

export function runMeasuredCall({models, model, entry, sessionId, beforeProviderRequest, referenceBody,
  arm, pair, budget, stop, signal = stop.signal, samples, send = globalThis.fetch}) {
  const began = performance.now();
  const labels = {pair, arm, family:entry.family, conversation:entry.conversation, turn:entry.turn === 1 ? 'first' : 'later'};
  let row, startTime, endedAt, tries = 0, firstContentAt;
  function finish(status) {
    if (!row || row.status) return;
    row.durationMs = elapsed(startTime, endedAt);
    row.status = status;
  }
  function start(transport) {
    finish('failed');
    signal.throwIfAborted();
    budget.charge();
    startTime = tries ? performance.now() : began;
    endedAt = undefined;
    firstContentAt = undefined;
    row = {...labels, transport, retry:tries++ > 0, firstTokenMs:null, usage:null};
    samples.push(row);
  }
  function event(e) {
    if (!row || !e || typeof e !== 'object') return;
    if (contentDeltas.has(e.type) && typeof e.delta === 'string' && e.delta.length && row.firstTokenMs === null) {
      firstContentAt = performance.now();
      row.firstTokenMs = elapsed(startTime, firstContentAt);
    }
    if (e.response?.usage) {
      const u = e.response.usage;
      row.usage = {inputTokens:tokenCount(u.input_tokens), cachedInputTokens:tokenCount(u.input_tokens_details?.cached_tokens),
        outputTokens:tokenCount(u.output_tokens), reasoningTokens:tokenCount(u.output_tokens_details?.reasoning_tokens)};
    }
    if (e.type === 'error' || e.type === 'response.failed') endedAt = performance.now();
    if (e.type === 'response.incomplete' || e.response?.status === 'incomplete') row.incomplete = true;
  }
  const recorder = {start, wsFrame() {
    // The adapter updates its public debug counters immediately before sending the actual frame.
    row.wireRequest = true;
    row.continuation = Boolean(getOpenAICodexWebSocketDebugStats(sessionId)?.lastPreviousResponseId);
  }};
  const failExperiment = code => {
    const error = new Error(code);
    stop.abort(error);
    throw error;
  };
  return callScope.run(recorder, async () => {
    try {
      signal.throwIfAborted();
      const result = await models.streamSimple(model, entry.context, {...entry.options, sessionId, signal,
        async onPayload(payload, source) {
          const expected = routePromptCache(arm, entry.family, {model:source, payload})?.payload ?? payload;
          const rendered = await beforeProviderRequest(payload, source) ?? payload;
          // Compare wire JSON (undefined properties do not go on the wire); never log the prompt or history.
          const body = JSON.parse(JSON.stringify(rendered));
          if (payload.prompt_cache_key !== sessionId || body.prompt_cache_key !== expected.prompt_cache_key ||
              (entry.family !== 'lead' && arm === 'family' && body.prompt_cache_key === sessionId) ||
              !isDeepStrictEqual(withoutKey(body), referenceBody)) failExperiment('RENDERED_REQUEST_MISMATCH');
          return rendered;
        },
        async fetch(url, init) {
          start('sse');
          row.wireRequest = true;
          try {
            const response = await send(url, init);
            row.httpStatus = response.status;
            if (!response.ok) endedAt = performance.now();
            return response;
          } catch (error) { endedAt = performance.now(); throw error; }
        },
        onProviderStreamEvent:event,
      }).result();
      signal.throwIfAborted();
      if (!row) failExperiment('PROVIDER_FAILED_BEFORE_TRANSPORT');
      if (result.stopReason === 'stop' || result.stopReason === 'toolUse') {
        if (!row.incomplete) { finish('succeeded'); return; }
      }
      finish(row.incomplete || result.stopReason === 'aborted' || result.stopReason === 'length' ? 'interrupted' : 'failed');
      const detail = result.errorMessage ?? '';
      if (arm === 'omit' && entry.family !== 'lead' && /prompt.cache.key/i.test(detail) && /required|missing|must be (provided|specified)/i.test(detail)) {
        failExperiment('OMIT_KEY_REJECTED');
      }
      if ([401,403].includes(row.httpStatus) || /unauthorized|invalid authentication|hit your ChatGPT usage limit|quota exceeded|insufficient_quota/i.test(detail)) {
        failExperiment('PROVIDER_ACCESS_OR_QUOTA');
      }
      // A real terminal failure could change Durable's next history. Stop this pairing at the exact
      // failure instead of continuing with an invented success or adding a measurement-only retry.
      failExperiment('PROVIDER_REQUEST_FAILED');
    } finally {
      finish('interrupted');
      if (row) {
        row.requestDurationMs = elapsed(began);
        row.requestFirstTokenMs = row.status === 'succeeded' && firstContentAt !== undefined ? elapsed(began, firstContentAt) : null;
      }
    }
  });
}

function expectedRequests(corpus) {
  const entries = corpus.entries;
  const reference = new Map(entries.map(entry => [slot(entry), entry.body]));
  if (entries.length !== reference.size || !entries.length) throw new Error('INVALID_CORPUS');
  return reference;
}

// Count comparable, successful logical requests. Failed attempts can report usage too, but cannot
// supply a missing success's cache denominator, delivered first content or output-token split.
export function missingEvidence(entries, samples, pairs, requiredArms) {
  const missing = [];
  for (const pair of pairs) for (const arm of requiredArms) {
    for (const family of ['research','coder','reviewer','promotion']) for (const turn of ['first','later']) {
      const expected = entries.filter(e => e.family === family && (e.turn === 1 ? 'first' : 'later') === turn).length;
      const successes = samples.filter(s => s.pair === pair && s.arm === arm && s.family === family && s.turn === turn && s.status === 'succeeded');
      const measured = {
        completedRequests:successes.length,
        weightedCache:successes.filter(s => tokenCount(s.usage?.inputTokens) > 0 && tokenCount(s.usage?.cachedInputTokens) !== null).length,
        requestHitRate:successes.filter(s => tokenCount(s.usage?.cachedInputTokens) !== null).length,
        firstToken:successes.filter(s => Number.isFinite(s.requestFirstTokenMs)).length,
        requestDuration:successes.filter(s => Number.isFinite(s.requestDurationMs)).length,
        outputTokens:successes.filter(s => tokenCount(s.usage?.outputTokens) !== null).length,
        reasoningTokens:successes.filter(s => tokenCount(s.usage?.reasoningTokens) !== null).length,
      };
      const incomplete = Object.fromEntries(Object.entries(measured).filter(([, n]) => n < expected || !expected));
      if (Object.keys(incomplete).length) missing.push({pair, arm, family, turn, expected, observed:incomplete});
    }
  }
  return missing;
}

function positiveInt(raw, name) {
  if (!/^\d+$/.test(raw ?? '') || !Number.isSafeInteger(Number(raw)) || Number(raw) <= 0) throw Error(`INVALID_${name}`);
  return Number(raw);
}

function experimentError(error) {
  return /^[A-Z][A-Z_]+$/.test(error?.message ?? '') ? error.message : 'EXPERIMENT_INTERRUPTED';
}

async function main() {
  const {values} = parseArgs({options:{plan:{type:'boolean'}, live:{type:'boolean'}, 'state-dir':{type:'string',default:'state'},
    model:{type:'string'}, thinking:{type:'string'}, pairs:{type:'string',default:'2'}, 'max-requests':{type:'string'}, 'max-minutes':{type:'string'}}});
  if (Boolean(values.live) === Boolean(values.plan)) throw Error('Choose --plan or --live. Live runs also require --max-requests and --max-minutes.');
  const pairs = positiveInt(values.pairs, 'PAIRS');
  if (pairs < 2) throw Error('AT_LEAST_TWO_PAIRS_REQUIRED');
  const maxRequests = values.live ? positiveInt(values['max-requests'], 'REQUEST_BUDGET') : null;
  const maxMinutes = values.live ? positiveInt(values['max-minutes'], 'MINUTE_BUDGET') : null;
  if (maxMinutes * 60_000 > 2_147_483_647) throw Error('TIME_BUDGET_TOO_LARGE');
  const store = modelStore(settingsStore(resolve(values['state-dir'])));
  const defaults = await store.defaults();
  const modelId = values.model ?? (defaults?.provider === providerId ? defaults.model : 'gpt-6.2-astra');
  const thinkingLevel = values.thinking ?? (defaults?.provider === providerId ? defaults.thinking : 'medium');
  const speed = defaults?.provider === providerId ? defaults.speed ?? null : null;
  isolateModelEnvironment();
  const models = createSettingsModels(store.credentials);
  const model = models.getModel(providerId, modelId);
  if (!model || model.api !== 'openai-codex-responses' || !modelView(model).thinking.includes(thinkingLevel) ||
      (speed !== null && !modelView(model).speed.includes(speed))) throw Error('MODEL_SETTINGS_UNSUPPORTED');
  if (values.live && (await store.credentials.read(providerId))?.type !== 'oauth') throw Error('ALPHAZONAI_CODEX_OAUTH_REQUIRED (0 live requests)');
  const {buildPromptCacheCorpus} = await import('./prompt-cache-corpus.mjs');
  const options = {modelId, thinkingLevel, speed};
  const corpus = await buildPromptCacheCorpus({...options, promptCacheArm:'session'});
  const reference = expectedRequests(corpus);
  const corpusHash = createHash('sha256').update(JSON.stringify([...reference].sort(([a],[b]) => a.localeCompare(b)))).digest('hex');
  const callsPlanned = reference.size * pairs * arms.length;
  const plan = {provider:providerId, modelId, thinkingLevel, speed, fanOut:corpus.fanOut, callsPerArm:reference.size,
    pairs, arms, callsPlanned, corpusHash, maxRequests, maxMinutes};
  if (values.plan) { console.log(JSON.stringify({...plan, liveRequests:0}, null, 2)); return; }
  if (callsPlanned > maxRequests) throw Error(`REQUEST_BUDGET_BELOW_PLANNED_${callsPlanned} (0 live requests)`);
  const samples = [], completedArms = [], allSessions = new Set();
  const stop = new AbortController();
  const duration = maxMinutes * 60_000;
  const budget = requestBudget(maxRequests, stop, performance.now() + duration);
  const timer = setTimeout(() => stop.abort(new Error('TIME_BUDGET_EXHAUSTED')), duration);
  let failure, omitRejectedInPair, finishedCalls = 0;
  try {
    await observeSockets(async () => {
      for (let pair = 1; pair <= pairs; pair++) {
        const shift = Math.floor((pair - 1) / 2) % arms.length;
        const order = [...arms.slice(shift), ...arms.slice(0, shift)];
        if (pair % 2 === 0) order.reverse();
        for (const arm of order) {
          if (arm === 'omit' && omitRejectedInPair) continue;
          const seen = new Set(), sessions = new Map(), inFlight = new Set();
          let maxInFlight = 0;
          const armStop = new AbortController();
          const signal = AbortSignal.any([stop.signal, armStop.signal]);
          try {
            await buildPromptCacheCorpus({...options, promptCacheArm:arm, signal,
              async onCall(entry, {sessionId, beforeProviderRequest, signal:active}) {
                active.throwIfAborted();
                const key = slot(entry);
                if (seen.has(key) || !reference.has(key) || !isDeepStrictEqual(reference.get(key), entry.body)) throw Error('CORPUS_MISMATCH');
                seen.add(key);
                const existing = sessions.get(entry.conversation);
                if (!existing && !allSessions.has(sessionId)) {
                  sessions.set(entry.conversation, sessionId);
                  allSessions.add(sessionId);
                } else if (existing !== sessionId) throw Error('CONVERSATION_IDENTITY_MISMATCH');
                const call = runMeasuredCall({models, model, entry, sessionId, beforeProviderRequest, referenceBody:reference.get(key),
                  pair, arm, budget, stop:armStop, signal:active, samples});
                inFlight.add(call);
                maxInFlight = Math.max(maxInFlight, inFlight.size);
                try { await call; } finally { inFlight.delete(call); }
                finishedCalls++;
              }});
            if (seen.size !== reference.size) throw Error('INCOMPLETE_CORPUS');
            completedArms.push({pair, arm, maxInFlight});
          } catch (error) {
            if (arm === 'omit' && armStop.signal.reason?.message === 'OMIT_KEY_REJECTED') omitRejectedInPair = pair;
            else throw armStop.signal.reason ?? error;
          } finally {
            armStop.abort();
            await Promise.allSettled(inFlight);
            for (const id of sessions.values()) cleanupSessionResources(id);
          }
        }
      }
    });
  } catch (error) {
    const cause = stop.signal.reason ?? error;
    failure = experimentError(cause);
    stop.abort(cause);
  } finally { clearTimeout(timer); }
  const requiredArms = omitRejectedInPair === 1 ? arms.filter(arm => arm !== 'omit') : arms;
  const dispatchComplete = !failure && requiredArms.every(arm => completedArms.filter(done => done.arm === arm).length === pairs);
  const pairLabels = Array.from({length:pairs}, (_, i) => i + 1);
  const missing = missingEvidence(corpus.entries, samples, pairLabels, requiredArms);
  const evidenceComplete = dispatchComplete && missing.length === 0;
  console.log(JSON.stringify({...plan, dispatchComplete, evidenceComplete, failure, missingEvidence:missing, omitRejectedInPair,
    liveAttempts:budget.attempts, finishedCalls, completedArms,
    ...summarizePromptCache(samples, {pairs:pairLabels, arms}), samples}, null, 2));
  if (!evidenceComplete) process.exitCode = 1;
}

if (import.meta.main) main().catch(error => { console.error(error.message); process.exitCode = 1; });
