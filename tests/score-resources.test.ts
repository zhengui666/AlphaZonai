import test from 'node:test';
import assert from 'node:assert/strict';
import {once} from 'node:events';
import {mkdir, mkdtemp, rm, writeFile} from 'node:fs/promises';
import {createServer} from 'node:net';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {nautilusDriver} from '../src/extension.ts';
import {ScoreResources, scoreWorkingSet} from '../src/score-resources.ts';

function submit(resources: ScoreResources, name: string, bytes: number, started: string[], signal = new AbortController().signal) {
  const entered = Promise.withResolvers<void>();
  const finish = Promise.withResolvers<void>();
  const result = resources.run(bytes, signal, async () => {
    started.push(name);
    entered.resolve();
    await finish.promise;
    return name;
  });
  return {entered: entered.promise, finish: finish.resolve, result};
}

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

test('a large score can lend spare memory while waiting and gets its turn under continuing arrivals', async () => {
  const resources = new ScoreResources(() => ({cpus: 8, memory: 1000}));
  const started: string[] = [];
  const busy = submit(resources, 'busy', 600, started);
  const large = submit(resources, 'large', 800, started);
  const first = submit(resources, 'small', 100, started);
  const later = Array.from({length: 8}, (_, i) => submit(resources, String(i), 100, started));
  await first.entered;
  assert.deepEqual(started, ['busy', 'small']);
  first.finish();
  await first.result;
  assert.deepEqual(started, ['busy', 'small']);
  busy.finish();
  await large.entered;
  assert.equal(started[2], 'large');
  large.finish();
  for (const job of later) job.finish();
  await Promise.all([busy.result, large.result, ...later.map(job => job.result)]);
});

test('oversize scores still progress, queued cancellation is immediate, and failed work releases memory', async () => {
  const resources = new ScoreResources(() => ({cpus: 8, memory: 0}));
  const started: string[] = [];
  const first = submit(resources, 'oversize', 999, started);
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
  assert.deepEqual(started, ['oversize', 'next']);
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
    const score = driver.score('probe', {id: 'run', rules: {nanLimit: 0.3}}, controller.signal);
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
