// Usage: PYTHON=python3 node tests/bench-candidate-latency.mjs <before checkout> <after checkout> [pairs]
import assert from 'node:assert/strict';
import {makeCatalog, observations, script} from './fixtures/candidate-generation.mjs';

import {mkdtemp, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join, resolve} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {pathToFileURL} from 'node:url';
import {BACKGROUND_CONTEXT as ctx, withAbortSignal} from '@earendil-works/chord/context';
import {createModels} from '@earendil-works/pi-ai/models';
import {openaiProvider} from '@earendil-works/pi-ai/providers/openai';
import {createRegistry, Harness} from '@earendil-works/pi-durable';
import {openNodeSqliteStorage} from '@earendil-works/pi-durable/storage/sqlite/node';

const [before, after, repeats = '10'] = process.argv.slice(2);
assert.ok(before && after, 'Supply both source checkouts');
async function load(checkout) {
  const source = name => pathToFileURL(join(resolve(checkout), 'src', name)).href;

  return {...await import(source('extension.ts')), ...await import(source('method.ts')),
    ...await import(source('provider-timings.ts')), ...await import(source('agent.ts')), ...await import(source('run-state.ts')),
    ...await import(source('driver.ts')), ...await import(source('../tests/workflow-fixture.ts'))};
}
const python = process.env.PYTHON || 'python3';
const count = Number(repeats);
assert.ok(Number.isSafeInteger(count) && count > 0);

const modelId = 'gpt-5.4', thinkingLevel = 'medium', responseMs = 350;
function replayModels(calls, observe, reply, characters) {
  const provider = observe(openaiProvider());

  let responseId = 0;
  async function transport(_url, options) {
    const body = JSON.parse(options.body);
    assert.equal(body.model, modelId);
    assert.equal(body.reasoning.effort, thinkingLevel);
    const content = body.input.findLast(m => m.role === 'user').content;
    const prompt = typeof content === 'string' ? content : content.map(part => part.text).join('');
    const {family:stage,value}=reply(prompt);
    calls[stage] = (calls[stage] || 0) + 1;
    characters[stage]=(characters[stage]??0)+prompt.length;
    const id = 'resp-' + ++responseId;
    const item = {type:'message', id:'msg-' + responseId, role:'assistant', content:[{type:'output_text', text:JSON.stringify(value)}]};
    return new Response(new ReadableStream({async start(controller) {
      const emit = event => controller.enqueue(new TextEncoder().encode('data: ' + JSON.stringify(event) + '\n\n'));
      await delay(50, undefined, {signal:options.signal});
      emit({type:'response.created', response:{id}});
      await delay(responseMs - 50, undefined, {signal:options.signal});
      emit({type:'response.output_item.done', output_index:0, item});
      emit({type:'response.completed', response:{id, status:'completed', output:[item]}});
      controller.close();
    }}), {headers:{'Content-Type':'text/event-stream'}});
  }
  const models = createModels();
  models.setProvider({...provider, auth:{apiKey:{name:'Development replay', resolve:async () => ({auth:{apiKey:'fixture'}, source:'fixture'})}},
    streamSimple:(model, context, options) => provider.streamSimple(model, context, {...options, fetch:transport})});
  return models;
}

const workers = stateDir => ({stateDir, nautilusSettings:async () => ({python, targets:[]})});

async function generation({createCogAlpha, nautilusDriver, piAsk, config, startRun, RunRecord, minute, observeResearchProvider}, directory, catalog) {
  const {submit,reply}=script(piAsk);
  const calls = {}, characters={}, models = replayModels(calls, observeResearchProvider,reply,characters);
  const local = workers(directory), driver = nautilusDriver(local);
  const scored = [];
  let start;
  const {extension, Run} = createCogAlpha(local, {...driver, prepare:async (...args) => {
    const coverage = await driver.prepare(...args);
    assert.ok(coverage.rows>0);
    start ??= performance.now();
    return coverage;
  }, score:async (code, ...args) => {
    scored.push(code);
    return driver.score(code, ...args);
  }},submit);
  const registry = createRegistry();
  registry.install(extension);
  const harness = await Harness.open(await openNodeSqliteStorage(join(directory, 'pi.sqlite')), {registry, models}, ctx);
  try {
    const root = await harness.root(ctx, {agent:{model:{provider:'openai', modelId}, thinkingLevel}});
    const id='development',rules={...minute,initial:6,parallel:6,generations:1,repairs:2,parents:1,maxCandidates:6,maxModelCalls:100};
    const selected={provider:'openai',model:modelId,thinking:thinkingLevel,speed:null};
    const task=await root.commit(tx=>startRun(tx,Run,config(id,{...selected,...observations,catalog,rules,seed:17,
      profiles:{lead:selected,research:selected,coder:selected,reviewer:selected}})),ctx);
    harness.resume();
    await harness.waitForTask(task, withAbortSignal(AbortSignal.timeout(120_000), ctx));
    const wallMs = Math.round(performance.now() - start);
    const run = await harness.snapshot(RunRecord,id,ctx);
    assert.equal(run.status, 'completed', run.error);
    const [result] = run.generations;
    {
      assert.equal(Object.keys(result.modelCalls).length, Object.values(calls).reduce((a, b) => a + b, 0));
      for (const {attempts} of Object.values(result.modelCalls)) {
        assert.equal(attempts.length, 1);
        assert.equal(attempts[0].status, 'succeeded');
        assert.ok(attempts[0].firstResponseMs > 0);
      }
    }
    const candidates = (await harness.commit(tx => tx.scanTasks({kind:'alphazonai.candidate'}, 20), ctx)).items;
    assert.equal(candidates.length, 6);
    assert.ok(Math.max(...candidates.map(t => t.startedAt)) < Math.min(...candidates.map(t => t.endedAt)),
      'All six candidates must overlap');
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
      attempts:Object.values(result.modelCalls).reduce((n,c)=>n+c.attempts.length,0),
      valid:result.rows.filter(row=>row.scores&&!row.failure).length,
      candidateMs:candidates.map(t => t.endedAt - t.input.queuedAt), calls, decisions, verdicts};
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
