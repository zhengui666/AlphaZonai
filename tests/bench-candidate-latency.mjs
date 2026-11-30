// Usage: PYTHON=python3 node tests/bench-candidate-latency.mjs <before checkout> <after checkout> [pairs]
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {existsSync} from 'node:fs';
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
  const timings = new URL(source('provider-timings.ts'));
  return {...await import(source('extension.ts')), ...await import(source('method.ts')),
    ...(existsSync(timings) && await import(timings))};
}
const python = process.env.PYTHON || 'python3';
const count = Number(repeats);
assert.ok(Number.isSafeInteger(count) && count > 0);

// Scripted hypotheses and reviewer decisions, shared across both prompt protocols.
const expressions = ['size', 'price', 'size + price', 'size', 'price', 'size - price'];
const codes = ["df['size']", "df['price']", "df['size'] + df['price']", "df['size']", "df['price']", "df['size'] - df['price']"];
function draft(branch, repairNumber) {
  const index = Number(branch.split('.')[1]);
  let expression = codes[index];
  if ((index === 4 && repairNumber < 3) || (index === 2 && repairNumber === 0)) expression = '(' + expression + ').reset_index(drop=True)';
  if (index === 3 || (index === 5 && repairNumber === 0)) expression = '-(' + expression + ')';
  return {name:'Signal ' + branch, hypothesis:'A higher ' + expressions[index] + ' predicts a higher next-minute return.',
    formula:expressions[index], code:'def factor(df):\n    return ' + expression,
    inputs:{fields:['price', 'size']}, evaluationMode:'time_series'};
}

function reply(prompt, repairs) {
  const line = prompt.split('\n').find(s => s.startsWith('{"lenses":'));
  if (line) return ['lead', {briefs:Object.fromEntries(JSON.parse(line).lenses.map(l => [l.name, 'Test whether the observed size and price predict the next minute.']))}];
  if (prompt.includes('{"summary":"..."}')) return ['feedback', {summary:'Recorded factor scores and both review gates.'}];
  if (prompt.includes('{"guidance":"..."}')) return ['guidance', {guidance:'Test observed size and price.'}];
  const promotion = prompt.includes('Independently confirm this revision for promotion.');
  const combined = prompt.includes('codeQuality') && prompt.includes('logic');
  const quality = prompt.includes('Check syntax, column access');
  const logic = prompt.includes('Trace the prediction through');
  if (promotion || combined || quality || logic) {
    const codeQuality = prompt.includes('.reset_index(drop=True)')
      ? {pass:false, reason:'reset_index discards the required timestamp/instrument index.'}
      : {pass:true, reason:'The aligned series preserves the input index.'};
    const reasoning = prompt.includes('return -(')
      ? {pass:false, reason:'The implementation negates the positive relationship claimed by the hypothesis.'}
      : {pass:true, reason:'The sign of the implementation matches the formula.'};
    if (combined || promotion) return [promotion ? 'confirmation' : 'review', {codeQuality, logic:reasoning}];
    return quality ? ['quality', codeQuality] : ['logic', reasoning];
  }
  const branch = prompt.match(/\nBranch (\d+\.\d+) · /)?.[1];
  assert.ok(branch, 'Unknown prompt: ' + prompt.slice(-160));
  const repair = prompt.includes('\n{"candidate":');
  const repairNumber = repair ? (repairs.get(branch) ?? 0) + 1 : 0;
  if (repair) repairs.set(branch, repairNumber);
  return [repair ? 'repair' : 'draft', draft(branch, repairNumber)];
}

const modelId = 'gpt-5.4', thinkingLevel = 'medium', responseMs = 350;
function replayModels(calls, observe = provider => provider) {
  const provider = observe(openaiProvider());
  const repairs = new Map();
  let responseId = 0;
  async function transport(_url, options) {
    const body = JSON.parse(options.body);
    assert.equal(body.model, modelId);
    assert.equal(body.reasoning.effort, thinkingLevel);
    const content = body.input.findLast(m => m.role === 'user').content;
    const prompt = typeof content === 'string' ? content : content.map(part => part.text).join('');
    const [stage, value] = reply(prompt, repairs);
    calls[stage] = (calls[stage] || 0) + 1;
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

// Real Nautilus catalog ingestion and isolated Python factor scoring on fixed observations.
function makeCatalog(path) {
  execFileSync(python, ['-c', `
import sys
from nautilus_trader.model.data import TradeTick
from nautilus_trader.model.enums import AggressorSide
from nautilus_trader.model.identifiers import InstrumentId, TradeId
from nautilus_trader.model.objects import Price, Quantity
from nautilus_trader.persistence.catalog import ParquetDataCatalog
ticks, price = [], 10000
for i in range(120):
    ts = 1767225600000000000 + i * 60_000_000_000
    size = 1 + i * 11 % 13
    ticks.append(TradeTick(InstrumentId.from_str("FIXTURE.TEST"), Price.from_str(f"{price/100:.2f}"),
                           Quantity.from_int(size), AggressorSide.BUYER, TradeId(str(i)), ts, ts))
    price += (size - 7) * 4 + (i * 17 % 7) - 3
ParquetDataCatalog(sys.argv[1]).write_data(ticks)
`, path]);
}

const observations = {start:'2026-01-01T00:00:00Z', end:'2026-01-01T02:00:00Z', horizon:1,
  decisionIntervalSeconds:60, evaluationMode:'time_series', data:{data_cls:'TradeTick'}};
const workers = stateDir => ({stateDir, nautilusSettings:async () => ({python, targets:[]})});

async function generation({createCogAlpha, nautilusDriver, Runs, minute, observeResearchProvider}, directory, catalog) {
  const calls = {}, models = replayModels(calls, observeResearchProvider);
  const local = workers(directory), driver = nautilusDriver(local);
  const scored = [];
  let start;
  const {extension, Run} = createCogAlpha(local, {...driver, keys:['ic'], prepare:async (...args) => {
    const coverage = await driver.prepare(...args);
    assert.equal(coverage.rows, 120);
    assert.equal(coverage.labelRows, 119);
    start = performance.now();
    return coverage;
  }, score:async (code, ...args) => {
    scored.push(code);
    return driver.score(code, ...args);
  }});
  const registry = createRegistry();
  registry.install(extension);
  const harness = await Harness.open(await openNodeSqliteStorage(join(directory, 'pi.sqlite')), {registry, models}, ctx);
  try {
    const root = await harness.root(ctx, {agent:{model:{provider:'openai', modelId}, thinkingLevel}});
    const id = 'development', rules = {...minute, initial:6, parallel:6, generations:0, repairs:1, parents:1,
      floors:[-1], eliteFloors:[-1], qualified:0.75, elite:0.75};
    const task = await root.commit(async tx => {
      (await tx.doc(Runs, root.id)).runs[id] = {id, status:'queued', generations:[]};
      return tx.createTask(Run, {id, leadPlanning:true, seed:17, ...observations, catalog, rules}, {ownership:{kind:'conversation'}});
    }, ctx);
    harness.resume();
    await harness.waitForTask(task, withAbortSignal(AbortSignal.timeout(120_000), ctx));
    const wallMs = Math.round(performance.now() - start);
    const run = (await harness.snapshot(Runs, root.id, ctx)).runs[id];
    assert.equal(run.status, 'completed', run.error);
    const [result] = run.generations;
    if (observeResearchProvider) {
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
    assert.deepEqual(decisions.map(d => d.result), ['scored', 'scored', 'scored', 'LOGIC', 'scored', 'scored']);
    assert.deepEqual(decisions.map(d => d.revisions), [1, 1, 2, 2, 4, 2]);
    assert.equal(scored.length, 5);
    assert.ok(scored.every(code => !code.includes('reset_index(drop=True)') && !code.includes('return -(')));
    assert.deepEqual(result.elites, ['0.0']);
    const verdicts = {};
    for (const row of result.rows) {
      if (row.scores) assert.ok(Object.values(row.scores).every(Number.isFinite));
      for (const {stage, pass} of row.reviews) {
        const criterion = stage.split(':').slice(0, 2).join(':');
        const counts = verdicts[criterion] ??= {pass:0, reject:0};
        counts[pass ? 'pass' : 'reject']++;
      }
    }
    return {wallMs, candidateMs:candidates.map(t => t.endedAt - t.input.queuedAt), calls, decisions, verdicts};
  } finally {
    await harness.close(ctx);
  }
}

const dir = await mkdtemp(join(tmpdir(), 'az17-latency-'));
try {
  const catalog = join(dir, 'catalog');
  const versions = {before:await load(before), after:await load(after)};
  const samples = {before:[], after:[]};
  makeCatalog(catalog);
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
  // Check the two rejected drafts against actual isolated outputs outside the timed runs.
  const driver = versions.after.nautilusDriver(workers(dir));
  const input = {id:'rejection-check', ...observations, catalog, rules:{nanLimit:0.3}};
  const signal = AbortSignal.timeout(30_000);
  await driver.prepare(input, signal);
  const check = async branch => {
    const {code, inputs} = draft(branch, 0);
    return driver.score(code, input, signal, observations.evaluationMode, inputs);
  };
  const badIndex = await check('0.4'), reversed = await check('0.3');
  assert.equal(badIndex.failure, 'OUTPUT_ALIGNMENT');
  const positive = samples.after[0].decisions[0].scores.ic;
  assert.ok(positive > 0 && Math.abs(reversed.scores.ic + positive) < 1e-12);
  const elapsed = xs => ({medianMs:Math.round(versions.before.quantile(xs, 0.5)), p90Ms:Math.round(versions.before.quantile(xs, 0.9))});
  function summary(runs) {
    const callsPerGeneration = runs[0].calls;
    return {candidate:elapsed(runs.flatMap(s => s.candidateMs)), generation:elapsed(runs.map(s => s.wallMs)),
      modelCallsPerGeneration:Object.values(callsPerGeneration).reduce((a, b) => a + b, 0),
      callsPerGeneration, verdictsPerGeneration:runs[0].verdicts, wallMs:runs.map(s => s.wallMs)};
  }
  console.log(JSON.stringify({modelId, thinkingLevel, responseMs, count, decisions:samples.after[0].decisions,
    rejectedInputs:{alignment:badIndex.failure, reversedIc:reversed.scores.ic}, before:summary(samples.before), after:summary(samples.after)}, null, 2));
} finally {
  await rm(dir, {recursive:true, force:true});
}
