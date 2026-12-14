import test from 'node:test';
import assert from 'node:assert/strict';
import {once} from 'node:events';
import {access, mkdir, mkdtemp, readFile, rm, writeFile} from 'node:fs/promises';
import {createServer} from 'node:net';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {nautilusDriver} from '../src/driver.ts';
import {batchWorkingSet, ScoreResources, scoreWorkingSet, prepareWorkingSet} from '../src/score-resources.ts';
import {TimeSeriesBatches} from '../src/score-batches.ts';

function submit(resources: ScoreResources, name: string, bytes: number, started: string[], signal = new AbortController().signal, work?: 'prepare' | 'score') {
  const entered = Promise.withResolvers<void>();
  const finish = Promise.withResolvers<void>();
  const result = resources.run(bytes, signal, async () => {
    started.push(name);
    entered.resolve();
    await finish.promise;
    return name;
  }, work);
  return {entered: entered.promise, finish: finish.resolve, result};
}

test('queued preparations alternate with FIFO scores on the next free CPU', async () => {
  const resources = new ScoreResources(() => ({cpus: 1, memory: 1000}));
  const started: string[] = [];
  const busy = submit(resources, 'busy', 100, started);
  const first = submit(resources, 'first', 100, started);
  const last = submit(resources, 'last', 100, started);
  const cancel = new AbortController();
  const cancelled = submit(resources, 'cancelled', 100, started, cancel.signal, 'prepare');
  const reader = submit(resources, 'reader', 100, started, undefined, 'prepare');
  const next = submit(resources, 'next', 100, started, undefined, 'prepare');
  cancel.abort();
  await assert.rejects(cancelled.result, {name: 'AbortError'});
  assert.deepEqual(started, ['busy']);
  const jobs = [busy, first, last, reader, next];
  for (const job of jobs) job.finish();
  await Promise.all(jobs.map(job => job.result));
  assert.deepEqual(started, ['busy', 'reader', 'first', 'next', 'last']);
});

test('local scores refill a free CPU while a slower peer is still running', async () => {
  const resources = new ScoreResources(() => ({cpus: 2, memory: 1000}));
  const started: string[] = [];
  const slow = submit(resources, 'slow', 100, started);
  const fast = submit(resources, 'fast', 100, started);
  const next = submit(resources, 'next', 100, started);
  await Promise.all([slow.entered, fast.entered]);
  assert.deepEqual(started, ['slow', 'fast']);
  fast.finish();
  await next.entered;
  assert.deepEqual(started, ['slow', 'fast', 'next']);
  slow.finish();
  next.finish();
  await Promise.all([slow.result, fast.result, next.result]);
});

for (const work of ['prepare', 'score'] as const)
test('a large score can be passed once under continuing arrivals — ' + work, async () => {
  const resources = new ScoreResources(() => ({cpus: 8, memory: 1000}));
  const started: string[] = [];
  const busy = submit(resources, 'busy', 600, started);
  const large = submit(resources, 'large', 800, started);
  const first = submit(resources, 'small', 100, started, undefined, work);
  const later = Array.from({length: 8}, (_, i) => submit(resources, String(i), 100, started));
  const reader = submit(resources, 'reader', 100, started, undefined, 'prepare');
  await first.entered;
  assert.deepEqual(started, ['busy', 'small']);
  first.finish();
  await first.result;
  assert.deepEqual(started, ['busy', 'small']);
  busy.finish();
  await large.entered;
  assert.equal(started[2], 'large');
  large.finish();
  reader.finish();
  for (const job of later) job.finish();
  await Promise.all([busy.result, large.result, reader.result, ...later.map(job => job.result)]);
});

test('a reserved worker can finish before another fitting score needs its memory', async () => {
  for (const cpus of [1,2]) {
    const resources = new ScoreResources(() => ({cpus, memory:1000}), {waitTimeoutMs:0});
    const started:string[] = [];
    const busy = submit(resources,'busy',700,started);
    await busy.entered;
    const next = submit(resources,'next',600,started);
    assert.deepEqual(started,['busy']);
    busy.finish();
    next.finish();
    await Promise.all([busy.result,next.result]);
    assert.deepEqual(started,['busy','next']);
  }
});

test('known zero waits, unknown runs conservatively, hard limits reject before starting', async () => {
  let memory: number | undefined = 0;
  const resources = new ScoreResources(() => ({cpus: 8, memory, hardLimit:1000}), {waitTimeoutMs:20,retryMs:2,unknownMemoryBytes:400});
  const started: string[] = [];
  await assert.rejects(submit(resources,'huge',1001,started).result, {message:'EVALUATOR_RESOURCE',required:1001,hardLimit:1000});
  await assert.rejects(submit(resources,'zero',100,started).result, {message:'EVALUATOR_RESOURCE',required:100,available:0,unknown:false});
  const controller = new AbortController();
  const cancelled = submit(resources,'cancel',100,started,controller.signal);
  controller.abort();
  await assert.rejects(cancelled.result,{name:'AbortError'});
  const waiting = submit(resources,'recovered',100,started);
  assert.deepEqual(started,[]);
  memory=200;
  await waiting.entered;
  waiting.finish();
  await waiting.result;
  memory=undefined;
  const workers=await resources.runBatch({sharedBytes:0,workerBytes:100},()=>8,new AbortController().signal,async n=>n);
  assert.equal(workers,1);
  assert.deepEqual(started,['recovered']);
});

test('queued cancellation is immediate, and failed work releases memory', async () => {
  const resources = new ScoreResources(() => ({cpus: 8, memory: 1000}));
  const started: string[] = [];
  const first = submit(resources, 'full', 900, started);
  await first.entered;
  const controller = new AbortController();
  const cancelled = submit(resources, 'cancelled', 1, started, controller.signal);
  controller.abort();
  await assert.rejects(cancelled.result, {name: 'AbortError'});
  const failed = resources.run(1, new AbortController().signal, async () => { throw new Error('score failed'); });
  const error = assert.rejects(failed, /score failed/);
  const next = submit(resources, 'next', 50, started);
  first.finish();
  await next.entered;
  assert.deepEqual(started, ['full', 'next']);
  next.finish();
  await Promise.all([first.result, error, next.result]);
});

test('memory estimates account for compressed inputs and the files each scoring mode reads', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'az-score-size-'));
  try {
    const base = await scoreWorkingSet(dir, {}, false);
    for (const [name, size] of Object.entries({
      'features.parquet': 100, 'labels.parquet': 40, 'decisions.parquet': 500, 'decision_labels.parquet': 80,
    })) await writeFile(join(dir, name), Buffer.alloc(size));
    assert.equal(await scoreWorkingSet(dir, {}, false), base + 140 * 8);
    assert.equal(await scoreWorkingSet(dir, {}, true), base + 680 * 8);
    const shape = {rows: 1_500_000, decisionRows: 3_000_000, featureColumns: ['level','observed','min','max','flag']};
    const native = await scoreWorkingSet(dir, shape, false);
    assert.ok(native - base >= 4 * 97 * 1024 ** 2);
    assert.ok(await scoreWorkingSet(dir, shape, true) > native);
    const warm = {...shape, decisionRows: 50, decisionInputRows: 1_400_000};
    assert.equal(await scoreWorkingSet(dir, warm, true), await scoreWorkingSet(dir, {...shape, decisionRows: warm.decisionInputRows}, true));
    const current = await batchWorkingSet(dir, {...shape, maxInstrumentRows: 310_000});
    const old = await batchWorkingSet(dir, shape);
    assert.ok(current.sharedBytes < old.sharedBytes);
    assert.ok(current.workerBytes < old.workerBytes);
    assert.ok(current.workerBytes >= 128 * 1024 ** 2 + 310_000 * 8 * 40);
    const packed = await batchWorkingSet(dir, {...shape, maxInstrumentRows: 58});
    assert.equal(packed.workerBytes, 128 * 1024 ** 2 + 65_536 * 8 * 40);
    const small = await batchWorkingSet(dir, {rows: 2000, maxInstrumentRows: 100});
    assert.equal(small.workerBytes, 128 * 1024 ** 2 + 2000 * 8 * 40);
    const host = new ScoreResources(() => ({cpus: 8, memory: 1024 ** 3}));
    const active = Promise.withResolvers<number>(), finish = Promise.withResolvers<void>();
    const signal = new AbortController().signal;
    const first = host.runBatch(small, () => 2, signal, async count => {
      active.resolve(count);
      await finish.promise;
    });
    assert.equal(await active.promise, 2);
    const second = await host.runBatch(small, () => 4, signal, async count => count);
    assert.equal(second, 1);
    finish.resolve();
    await first;
  } finally {
    await rm(dir, {recursive: true, force: true});
  }
});

test('batches reserve a shared working set once and account for each concurrent kernel', async () => {
  let memory = 1000;
  const resources = new ScoreResources(() => ({cpus: 4, memory}));
  const slow = submit(resources, 'slow', 250, []);
  await slow.entered;
  const running = Promise.withResolvers<number>(), finish = Promise.withResolvers<void>();
  // 900 available less 250 already reserved, 200 shared and two 200-byte workers.
  const batch = resources.runBatch({sharedBytes: 200, workerBytes: 200}, () => 8, new AbortController().signal, async workers => {
    running.resolve(workers);
    await finish.promise;
  });
  assert.equal(await running.promise, 2);
  const waiting = submit(resources, 'waiting', 100, []);
  memory = 200;
  finish.resolve();
  await batch;
  await waiting.entered;
  slow.finish();
  waiting.finish();
  await Promise.all([slow.result, waiting.result]);
  const count = await resources.runBatch({sharedBytes: 110, workerBytes: 60}, () => 4,
    new AbortController().signal, async workers => workers);
  assert.equal(count, 1);
});

test('ready scores share one batch and cancelling a member preserves its peers and the next wave', {timeout: 5000}, async () => {
  const resources = new ScoreResources(() => ({cpus: 4, memory: 4 * 1024 ** 3}));
  const first = Promise.withResolvers<any>(), finish = Promise.withResolvers<void>();
  const waves: string[][] = [];
  const queue = new TimeSeriesBatches(resources, async (_exe, _phase, _dir, raw, signal) => {
    const body = raw as {candidates: {id: string; code: string}[]; cancelDir: string; workers: number};
    waves.push(body.candidates.map(item => item.code));
    if (waves.length === 1) {
      first.resolve({body, signal});
      await finish.promise;
    }
    return {results: Object.fromEntries(body.candidates.map(item => [item.id,
      item.code === 'bad' ? {failure: 'UNSUPPORTED_FACTOR'} : {score: item.code}]))};
  });
  const submit = (code: string, signal = new AbortController().signal) => queue.submit(tmpdir(), 'python',
    {snapshotId: 'discovery', rules: {parallel: 2}}, {code, evaluationMode: 'time_series', nanLimit: 0.3}, signal);
  const early = new AbortController(), late = new AbortController();
  const before = assert.rejects(submit('before', early.signal), {name: 'AbortError'});
  early.abort();
  const keep = submit('keep'), bad = submit('bad');
  const after = assert.rejects(submit('cancel', late.signal), {name: 'AbortError'});
  const {body, signal} = await first.promise;
  const next = [submit('later1'), submit('later2')];
  assert.deepEqual(waves, [['keep', 'bad', 'cancel']]);
  assert.equal(body.workers, 2);
  late.abort();
  await Promise.all([before, after]);
  assert.equal(signal.aborted, false);
  assert.equal(await readFile(join(body.cancelDir, body.candidates[2].id), 'utf8'), '');
  finish.resolve();
  assert.deepEqual(await Promise.all([keep, bad, ...next]),
    [{score: 'keep'}, {failure: 'UNSUPPORTED_FACTOR'}, {score: 'later1'}, {score: 'later2'}]);
  assert.deepEqual(waves[1], ['later1', 'later2']);
  await assert.rejects(access(body.cancelDir), {code: 'ENOENT'});
});

test('scores becoming ready during resource admission share the next decoded input pass', {timeout: 5000}, async () => {
  let reads = 0;
  const waiting = Promise.withResolvers<void>();
  const resources = new ScoreResources(() => {
    if (++reads === 2) waiting.resolve();
    return {cpus: 1, memory: 4 * 1024 ** 3};
  });
  const blocker = submit(resources, 'preflight', 100, []);
  await blocker.entered;
  const waves: string[][] = [];
  const queue = new TimeSeriesBatches(resources, async (_exe, _phase, _dir, raw) => {
    const {candidates} = raw as {candidates: {id: string; code: string}[]};
    waves.push(candidates.map(item => item.code));
    return {results: Object.fromEntries(candidates.map(item => [item.id, {scores: {ic: 0.1}}]))};
  });
  const score = (code: string) => queue.submit(tmpdir(), 'python', {snapshotId: 'snap', rules: {}},
    {code, evaluationMode: 'time_series', nanLimit: 0.3}, new AbortController().signal);
  const first = score('first');
  await waiting.promise;
  const later = score('later');
  blocker.finish();
  await Promise.all([blocker.result, first, later]);
  assert.deepEqual(waves, [['first', 'later']]);
});

test('cancelling every dispatched score holds its reservation until the shared child closes', {timeout: 5000}, async () => {
  const resources = new ScoreResources(() => ({cpus: 1, memory: 4 * 1024 ** 3}));
  const started = Promise.withResolvers<AbortSignal>(), closed = Promise.withResolvers<void>();
  const queue = new TimeSeriesBatches(resources, async (_exe, _phase, _dir, _body, signal) => {
    started.resolve(signal);
    await closed.promise;
    signal.throwIfAborted();
  });
  const a = new AbortController(), b = new AbortController();
  const score = (signal: AbortSignal) => queue.submit(tmpdir(), 'python', {snapshotId: 'snap', rules: {}},
    {code: 'factor', evaluationMode: 'time_series', nanLimit: 0.3}, signal);
  const one = assert.rejects(score(a.signal), {name: 'AbortError'});
  let settled = false;
  const two = assert.rejects(score(b.signal).finally(() => { settled = true; }), {name: 'AbortError'});
  const child = await started.promise;
  const otherStarts: string[] = [];
  const waiting = submit(resources, 'waiting', 100, otherStarts);
  a.abort();
  await one;
  assert.equal(child.aborted, false);
  b.abort();
  assert.equal(child.aborted, true);
  assert.equal(settled, false);
  assert.deepEqual(otherStarts, []);
  closed.resolve();
  await two;
  await waiting.entered;
  waiting.finish();
  await waiting.result;
});

test('the local driver batches only named time-series snapshots and keeps held-out inputs separate', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'az-score-route-'));
  try {
    const executable = join(dir, 'batch.cjs');
    await writeFile(executable, `#!/usr/bin/env node
let text = '';
process.stdin.on('data', data => { text += data; });
process.stdin.on('end', () => {
  const cfg = JSON.parse(text), phase = process.argv.at(-2);
  const all = cfg.candidates?.map(x => x.code);
  console.log(JSON.stringify(all ? {results: Object.fromEntries(cfg.candidates.map(x => [x.id, {phase, all}]))} : {phase, ...cfg}));
});
`, {mode: 0o755});
    const driver = nautilusDriver({stateDir: dir, nautilusSettings: async () => ({python: executable, targets: []})});
    const signal = new AbortController().signal;
    const base = {id: 'run', horizon: 1, rules: {nanLimit: 0.3}}, discovery = {...base, benchmarkPhase: 'discovery', snapshotId: 'd'};
    const native = {...base, evaluationMode:'time_series'};
    assert.equal((await driver.prepare(native, signal)).evaluationMode, 'time_series');
    const warm = {...native,warmupSeconds:3600};
    assert.equal((await driver.prepare(warm,signal)).warmupSeconds,3600);
    assert.equal((await driver.compare!([],warm,signal,'time_series')).warmupSeconds,3600);
    const clock = {...warm,maxLabelAgeSeconds:0,labelClockNs:['1790816400000000001','1790816400000000002']};
    assert.deepEqual((await driver.prepare(clock,signal)).labelClockNs,clock.labelClockNs);
    assert.deepEqual((await driver.compare!([],clock,signal,'time_series')).labelClockNs,clock.labelClockNs);
    const finished: string[] = [];
    await Promise.all(['evaluation','evaluation','evaluation','confirmation','discovery'].map(async benchmarkPhase => {
      await driver.prepare({...native, benchmarkPhase}, signal);
      finished.push(benchmarkPhase);
    }));
    assert.deepEqual(finished, ['evaluation','evaluation','confirmation','discovery','evaluation']);
    for (const benchmarkPhase of ['discovery', 'confirmation', 'evaluation']) {
      const prepared = await driver.prepare({...native, benchmarkPhase, decisionIntervalSeconds:300, maxQuoteAgeSeconds:60}, signal);
      assert.equal(prepared.evaluationMode, undefined);
      assert.equal(prepared.decisionIntervalSeconds, 300);
      assert.equal(prepared.maxQuoteAgeSeconds, 60);
    }
    const scores = await Promise.all([
      driver.score('a', discovery, signal, 'time_series'), driver.score('b', discovery, signal, 'time_series'),
      driver.score('c', {...discovery, snapshotId: 'h', benchmarkPhase: 'confirmation'}, signal, 'time_series'),
      driver.score('warm', {...discovery,warmupSeconds:3600}, signal, 'time_series'),
      driver.score('cross', discovery, signal, 'cross_sectional'),
      driver.score('unnamed', base, signal, 'time_series'),
    ]);
    assert.deepEqual(scores.map(value => value.phase), ['score-batch', 'score-batch', 'score', 'score', 'score', 'score']);
    assert.deepEqual(scores.slice(0, 3).map(value => value.all), [['a', 'b'], ['a', 'b'], undefined]);
  } finally {
    await rm(dir, {recursive: true, force: true});
  }
});

test('the local driver waits for an aborted worker to close', {skip: process.platform === 'win32', timeout: 10_000}, async () => {
  const dir = await mkdtemp(join(tmpdir(), 'az-score-close-'));
  const server = createServer();
  let worker;
  try {
    const runDir = join(dir, 'run');
    await mkdir(runDir);
    const executable = join(dir, 'slow-close.cjs');
    await writeFile(executable, `#!/usr/bin/env node
const socket = require('node:net').connect(require('node:path').join(process.argv.at(-1), 'worker.sock'));
process.on('SIGTERM', () => socket.write('stopping'));
socket.on('data', () => process.exit(0));
socket.write('ready');
setTimeout(() => process.exit(1), 5000).unref();
`, {mode: 0o755});
    server.listen(join(runDir, 'worker.sock'));
    await once(server, 'listening');
    const deadline = AbortSignal.timeout(8_000);
    const connection = once(server, 'connection', {signal:deadline});
    const driver = nautilusDriver({stateDir: dir, nautilusSettings: async () => ({python: executable, targets: []})});
    const controller = new AbortController();
    let settled = false;
    const score = driver.score('probe', {id: 'run', horizon: 1, rules: {nanLimit: 0.3}}, controller.signal, 'time_series');
    const cancelled = assert.rejects(score.finally(() => { settled = true; }), {name: 'AbortError'});
    [worker] = await connection;
    const [ready] = await once(worker, 'data', {signal:deadline});
    assert.equal(ready.toString(), 'ready');
    const stopping = once(worker, 'data', {signal:deadline});
    controller.abort();
    assert.equal((await stopping)[0].toString(), 'stopping');
    assert.equal(settled, false);
    worker.end('exit');
    await cancelled;
  } finally {
    worker?.destroy();
    server.close();
    await rm(dir, {recursive: true, force: true});
  }
});

test('a queued batch reads the current cap when admitted, without splitting the snapshot by its submission limit', async () => {
  let reads=0;
  const waiting=Promise.withResolvers<void>();
  const resources = new ScoreResources(() => {
    if (++reads===2) waiting.resolve();
    return {cpus:8,memory:4*1024**3};
  });
  const blocker=submit(resources,'busy',Math.floor(4*1024**3*.9),[]);
  await blocker.entered;
  const admitted:number[]=[];
  const batches=new TimeSeriesBatches(resources,async (_exe,_phase,_dir,body)=>{
    const {workers,candidates}=body as {workers:number;candidates:{id:string}[]};
    admitted.push(workers);
    return {results:Object.fromEntries(candidates.map(c=>[c.id,{scores:{ic:.1}}]))};
  });
  const score=(parallel:number)=>batches.submit(tmpdir(),'fixture',{id:'run',snapshotId:'one',rules:{parallel}},
    {code:'sample',evaluationMode:'time_series',nanLimit:.3},new AbortController().signal);
  const first=Array.from({length:7},()=>score(8));
  await waiting.promise;
  batches.setParallel('run',2);
  first.push(score(2));
  blocker.finish();
  await Promise.all([blocker.result,...first]);
  batches.setParallel('run',undefined);
  await Promise.all(Array.from({length:8},()=>score(2)));
  assert.deepEqual(admitted,[2,8]);
});

const shortHistories = {snapshotId:'short', rows:65_536, maxInstrumentRows:64,
  featureColumns:['open','high','low','close','volume'], rules:{}};

test('multiple ready scores can run individually when a packed worker exceeds the host budget', async () => {
  const MiB = 1024 ** 2;
  let hardLimit = 414 * MiB;
  const resources = new ScoreResources(() => ({cpus:2, memory:460*MiB, hardLimit}));
  const phases:string[] = [];
  const queue = new TimeSeriesBatches(resources, async (_exe,phase,_dir,body) => {
    phases.push(phase);
    return {detail:(body as {code:string}).code};
  });
  const score = (code:string) => queue.submit(tmpdir(),'python',shortHistories,
    {code,evaluationMode:'time_series',nanLimit:.3},new AbortController().signal);
  assert.deepEqual(await Promise.all([score('first'),score('second')]),[{detail:'first'},{detail:'second'}]);
  hardLimit = 256 * MiB;
  await Promise.all(['third','fourth'].map(code=>assert.rejects(score(code),
    {message:'EVALUATOR_RESOURCE',required:276*MiB,hardLimit})));
  assert.deepEqual(phases,['score','score']);
});

test('a temporarily blocked batch stays together unless its admission wait expires', async () => {
  const MiB = 1024 ** 2;
  const memory = await batchWorkingSet(tmpdir(),shortHistories,()=>false);
  for(const waitTimeoutMs of [60_000,0]){
    const resources = new ScoreResources(() => ({cpus:3,memory:700*MiB,hardLimit:600*MiB}),{waitTimeoutMs});
    const busy = submit(resources,'busy',200*MiB,[]);
    await busy.entered;
    const queued = resources.runBatch(memory,()=>2,new AbortController().signal,async (workers,single)=>({workers,single}));
    busy.finish();
    await busy.result;
    assert.deepEqual(await queued,waitTimeoutMs ? {workers:2,single:false} : {workers:1,single:true});
  }
});

test('one ready series selects standalone only when its full reservation fits', async () => {
  const shape = {snapshotId:'s', rows:2_000_000, maxInstrumentRows:5_000, featureColumns:['price','size','ts_event','ts_init'], rules:{}};
  const full = await scoreWorkingSet(tmpdir(), shape, false);
  for (const free of [full, full - 1]) {
    const host = new ScoreResources(() => ({cpus:2, memory:Math.ceil(free / .9), hardLimit:free}));
    const started: string[] = [];
    let next: ReturnType<typeof submit> | undefined;
    const queue = new TimeSeriesBatches(host, async (_exe, phase) => {
      if (phase === 'score') {
        next = submit(host, 'queued', 1, started);
        await Promise.resolve();
        assert.deepEqual(started, []);
        return {detail:phase};
      }
      return {results:{'0':{detail:phase}}};
    });
    const result = await queue.submit(tmpdir(),'python',shape,{code:'sample',evaluationMode:'time_series',nanLimit:.3},
      new AbortController().signal);
    assert.equal(result.detail, free === full ? 'score' : 'score-batch');
    if (next) {
      await next.entered;
      next.finish();
      await next.result;
    }
  }
});

test('preparation reserves for decoded rows, panel quotes and the last observed catalog peak', () => {
  const MiB = 1024 ** 2;
  assert.equal(prepareWorkingSet({}, false, 1), 512 * MiB);
  const week = {rows: 1_604_893};
  assert.ok(prepareWorkingSet(week, true) > 1_242 * MiB);
  assert.ok(prepareWorkingSet(week, true) > prepareWorkingSet(week, false));
  assert.equal(prepareWorkingSet({}, true, 853, 1_242 * MiB), Math.ceil(1_242 * MiB * 1.1));
});
