import assert from 'node:assert/strict';
import {test} from 'node:test';
import {summarizePromptCache} from './prompt-cache-metrics.mjs';

const plan = {pairs:[1, 2], arms:['session', 'shared']};
const base = {pair:1, arm:'session', family:'coder', turn:'first', status:'succeeded', retry:false};

test('cache token weighting, hits and retry-aware time distributions use their own denominators', () => {
  const {byPair, pooled} = summarizePromptCache([
    {...base, firstTokenMs:0, durationMs:50, requestFirstTokenMs:0, requestDurationMs:50,
      usage:{inputTokens:100, cachedInputTokens:100, outputTokens:20, reasoningTokens:4}},
    {...base, status:'failed', durationMs:10},
    {...base, retry:true, firstTokenMs:100, durationMs:200, requestFirstTokenMs:140, requestDurationMs:240,
      usage:{inputTokens:900, cachedInputTokens:0, outputTokens:80, reasoningTokens:16}},
    {...base, pair:2, usage:{inputTokens:1000, cachedInputTokens:800, outputTokens:40, reasoningTokens:0}},
    {...base, arm:'shared', turn:'later', usage:{inputTokens:10000, cachedInputTokens:10000}},
    {...base, family:'promotion', firstTokenMs:5},
  ], plan);
  const row = byPair.find(r => r.pair === 1 && r.arm === 'session' && r.family === 'coder' && r.turn === 'first')!;
  assert.deepEqual(row.cache, {weightedRequests:2, inputTokens:1000, cachedInputTokens:100, uncachedInputTokens:900,
    weightedFraction:0.1, observedRequests:2, hits:1, requestHitRate:0.5});
  assert.deepEqual([row.requests, row.attempts, row.succeeded, row.failed, row.interrupted, row.retries], [2, 3, 2, 1, 0, 1]);
  assert.deepEqual(row.firstTokenMs, {observed:2, p50:50, p90:90});
  assert.deepEqual(row.attemptDurationMs, {observed:3, p50:50, p90:170});
  assert.deepEqual(row.requestFirstTokenMs, {observed:2, p50:70, p90:126});
  assert.deepEqual(row.requestDurationMs, {observed:2, p50:145, p90:221});
  assert.deepEqual([row.outputTokens, row.reasoningTokens, row.nonReasoningOutputTokens],
    [{observed:2, total:100}, {observed:2, total:20}, {observed:2, total:80}]);
  const both = pooled.find(r => r.arm === 'session' && r.family === 'coder' && r.turn === 'first')!;
  assert.equal(both.cache.weightedFraction, 0.45);
  assert.equal(both.cache.requestHitRate, 2 / 3);
});

test('unobserved or partial usage, interrupted responses and empty strata remain explicit', () => {
  const {byPair, pooled} = summarizePromptCache([
    {...base, usage:{inputTokens:200, outputTokens:18}},
    {...base, usage:{cachedInputTokens:32, reasoningTokens:3}},
    {...base, usage:{inputTokens:0, cachedInputTokens:0}},
    {...base, status:'interrupted', firstTokenMs:1, durationMs:90,
      usage:{inputTokens:999, cachedInputTokens:999, outputTokens:6, reasoningTokens:2}},
    {...base, family:'lead', usage:null},
  ], plan);
  const row = pooled.find(r => r.arm === 'session' && r.family === 'coder' && r.turn === 'first')!;
  assert.deepEqual(row.cache, {weightedRequests:1, inputTokens:0, cachedInputTokens:0, uncachedInputTokens:0,
    weightedFraction:null, observedRequests:2, hits:1, requestHitRate:0.5});
  assert.deepEqual(row.firstTokenMs, {observed:0, p50:null, p90:null});
  assert.equal(row.interrupted, 1);
  assert.deepEqual([row.outputTokens, row.reasoningTokens, row.nonReasoningOutputTokens],
    [{observed:2, total:24}, {observed:2, total:5}, {observed:1, total:4}]);
  const empty = byPair.find(r => r.pair === 2 && r.arm === 'shared' && r.family === 'promotion' && r.turn === 'later')!;
  assert.equal(empty.requests, 0);
  assert.equal(empty.cache.observedRequests, 0);
  assert.equal(empty.cache.requestHitRate, null);
  assert.equal(empty.cache.inputTokens, null);
  assert.equal(empty.requestDurationMs.p90, null);
  assert.deepEqual(empty.reasoningTokens, {observed:0, total:null});
  assert.ok(pooled.some(r => r.family === 'lead'));
});

test('misclassified samples and contradictory provider token totals cannot enter a report', () => {
  assert.throws(() => summarizePromptCache([{...base, arm:'unplanned'}], plan), /unexpected/);
  assert.throws(() => summarizePromptCache([{...base, status:'started'}], plan), /terminal/);
  assert.throws(() => summarizePromptCache([{...base, usage:{inputTokens:17, cachedInputTokens:20}}], plan), /token counts/);
  assert.throws(() => summarizePromptCache([{...base, usage:{outputTokens:2, reasoningTokens:4}}], plan), /token counts/);
});
