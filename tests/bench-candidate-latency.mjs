// Usage: PYTHON=python3 node tests/bench-candidate-latency.mjs <before checkout> <after checkout> [pairs]
import assert from 'node:assert/strict';
import {makeCatalog, observations, script} from './fixtures/candidate-generation.mjs';

import {mkdtemp, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join, resolve} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {pathToFileURL} from 'node:url';
const [before, after, repeats = '10'] = process.argv.slice(2);
assert.ok(before && after, 'Supply both source checkouts');
async function load(checkout) {
  const source = name => pathToFileURL(join(resolve(checkout), 'src', name)).href;

  return {...await import(source('extension.ts')), ...await import(source('method.ts')),
    ...await import(source('store.ts')), ...await import(source('agent.ts')), ...await import(source('run-state.ts')),
    ...await import(source('driver.ts')), ...await import(source('../tests/workflow-fixture.ts'))};
}
const python = process.env.PYTHON || 'python3';
const count = Number(repeats);
assert.ok(Number.isSafeInteger(count) && count > 0);

const modelId = 'gpt-5.4', thinkingLevel = 'medium', responseMs = 350;
const workers = stateDir => ({stateDir, nautilusSettings:async () => ({python, targets:[]})});

async function generation({createCogAlpha, nautilusDriver, ctx, withAbortSignal, config, startRun, RunRecord, minute, Store}, directory, catalog) {
  const calls={},characters={};
  const {submit,reply}=script(async(api,ctx,id,prompt)=>{
    const {family:stage,value}=reply(prompt);
    calls[stage]=(calls[stage]??0)+1;
    characters[stage]=(characters[stage]??0)+prompt.length;
    await delay(responseMs,undefined,{signal:api.signal});
    return JSON.stringify(value);
  });
  const local = workers(directory), driver = nautilusDriver(local);
  const scored = [];
  let start;
  const {jobs, Run} = createCogAlpha(local, {...driver, prepare:async (...args) => {
    const coverage = await driver.prepare(...args);
    assert.ok(coverage.rows>0);
    start ??= performance.now();
    return coverage;
  }, score:async (code, ...args) => {
    scored.push(code);
    return driver.score(code, ...args);
  }},submit);
  const harness=new Store(join(directory,'alpha.sqlite'),jobs);
  try {
    const root=harness;
    const id='development',rules={...minute,initial:6,parallel:6,generations:1,repairs:2,parents:1,maxCandidates:6,maxModelCalls:100};
    const selected={connection:'api-key',model:modelId,effort:thinkingLevel,serviceTier:null};
    const task=await root.commit(tx=>startRun(tx,Run,config(id,{...selected,...observations,catalog,rules,seed:17,
      profiles:{lead:selected,research:selected,coder:selected,reviewer:selected}})),ctx);
    harness.resume();
    await harness.waitForJob(task, withAbortSignal(AbortSignal.timeout(120_000), ctx));
    const wallMs = Math.round(performance.now() - start);
    const run = await harness.snapshot(RunRecord,id,ctx);
    assert.equal(run.status, 'completed', run.error);
    const [result] = run.generations;
    const decisions = result.rows.map(row => ({id:row.id, result:row.failure || 'scored', revisions:row.revisions.length,
      ...(row.scores && {scores:row.scores})}));
    assert.ok(scored.length);
    assert.ok(scored.every(code=>!code.includes('reset_index(drop=True)')&&!code.includes('return -(')));
    const verdicts = {};
    for (const row of result.rows) {
      if (row.scores) assert.ok(Number.isFinite(row.scores.ic));
      for (const {stage, pass} of row.reviews) {
        const criterion = stage.split(':').slice(0, 2).join(':');
        const counts = verdicts[criterion] ??= {pass:0, reject:0};
        counts[pass ? 'pass' : 'reject']++;
      }
    }
    return {wallMs,characters,submissions:run.modelSubmissions,
      attempts:run.modelSubmissions,
      valid:result.rows.filter(row=>row.scores&&!row.failure).length,
      candidateMs:result.rows.map(row=>Object.values(row.timingsMs).reduce((sum,ms)=>sum+ms,0)), calls, decisions, verdicts};
  } finally {
    await harness.close(ctx);
  }
}

const dir = await mkdtemp(join(tmpdir(), 'az17-latency-'));
try {
  const catalog = join(dir, 'catalog');
  const versions = {before:await load(before), after:await load(after)};
  const samples = {before:[], after:[]};
  makeCatalog(catalog, python);
  for (let i = 0; i < count; i++) {
    for (const version of i % 2 ? ['after', 'before'] : ['before', 'after']) {
      const directory = await mkdtemp(join(dir, 'sample-'));
      const sample = await generation(versions[version], directory, catalog);
      const previous = samples[version][0];
      if (previous) {
        assert.deepEqual(sample.calls, previous.calls);
        assert.deepEqual(sample.verdicts, previous.verdicts);
      }
      samples[version].push(sample);
    }
    assert.deepEqual(samples.after[i].decisions, samples.before[i].decisions);
  }
  const elapsed = xs => ({medianMs:Math.round(versions.before.quantile(xs, 0.5)), p90Ms:Math.round(versions.before.quantile(xs, 0.9))});
  function summary(runs) {
    const callsPerGeneration = runs[0].calls;
    return {candidate:elapsed(runs.flatMap(s => s.candidateMs)), generation:elapsed(runs.map(s => s.wallMs)),
      modelCallsPerGeneration:Object.values(callsPerGeneration).reduce((a, b) => a + b, 0),
      characters:runs[0].characters,valid:runs[0].valid,submissions:runs[0].submissions,attempts:runs[0].attempts,
      callsPerGeneration, verdictsPerGeneration:runs[0].verdicts, wallMs:runs.map(s => s.wallMs)};
  }
  console.log(JSON.stringify({modelId, thinkingLevel, responseMs, count, decisions:samples.after[0].decisions,
    before:summary(samples.before), after:summary(samples.after)}, null, 2));
} finally {
  await rm(dir, {recursive:true, force:true});
}
