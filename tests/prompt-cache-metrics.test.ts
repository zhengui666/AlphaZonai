import assert from 'node:assert/strict';
import {test} from 'node:test';
import {summarizePromptCache} from './prompt-cache-metrics.mjs';

const base={connection:'chatgpt',model:'test',purpose:'coder',turn:'first',status:'succeeded',timing:{}};
test('Codex cache measurements distinguish weighted input, hit rate, retries and unobserved usage',()=>{
  const {overall,groups}=summarizePromptCache([
    {...base,callId:'1',timing:{durationMs:50,firstTextMs:0},usage:{inputTokens:100,cachedInputTokens:100,outputTokens:20,reasoningOutputTokens:4}},
    {...base,callId:'2',status:'interrupted',timing:{durationMs:10}},
    {...base,callId:'2',timing:{durationMs:200,firstTextMs:100,possibleDuplicateCharge:true,retryCount:3},
      usage:{inputTokens:900,cachedInputTokens:0,outputTokens:80,reasoningOutputTokens:16}},
    {...base,callId:'3',connection:'api-key',usage:null},
  ]);
  assert.equal(groups.length,2);
  assert.deepEqual(overall.cache,{observed:2,inputTokens:1000,cachedInputTokens:100,uncachedInputTokens:900,weightedFraction:.1,hits:1,turnHitRate:.5});
  assert.deepEqual([overall.requests,overall.attempts,overall.succeeded,overall.interrupted,overall.retries,overall.possibleDuplicateCharges],[3,4,3,1,3,1]);
  assert.deepEqual(overall.timings.firstTextMs,{observed:2,p50:50,p90:90});
  assert.deepEqual(overall.timings.durationMs,{observed:3,p50:50,p90:170});
  assert.equal(overall.outputTokens,100);
  assert.equal(overall.reasoningOutputTokens,20);
  assert.equal(groups[1].usageIncomplete,true);
  assert.equal(groups[1].cache.turnHitRate,null);
  assert.equal(groups[1].cache.inputTokens,null);
  assert.equal(groups[1].cache.uncachedInputTokens,null);
  assert.equal(groups[1].timings.firstTextMs.p90,null);
});
test('reject inconsistent Codex token counts and retain measured zeroes',()=>{
  for(const usage of [{inputTokens:17,cachedInputTokens:20},{outputTokens:2,reasoningOutputTokens:4}])
    assert.throws(()=>summarizePromptCache([{...base,usage}]),/token counts/);
  const {overall}=summarizePromptCache([{...base,usage:{inputTokens:0,cachedInputTokens:0}}]);
  assert.equal(overall.cache.weightedFraction,null);
  assert.equal(overall.cache.turnHitRate,0);
});
