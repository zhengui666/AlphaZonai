import {readdir, stat} from 'node:fs/promises';
import {availableParallelism} from 'node:os';
import {join} from 'node:path';

// The trusted bridge and the isolated worker each load pandas and Arrow.
const pythonRuntimeBytes = 256 * 1024 ** 2;

type SnapshotShape = {rows?: number; decisionRows?: number; featureColumns?: string[]; labelRows?: number; decisionLabelRows?: number};

export async function scoreWorkingSet(directory: string, snapshot: SnapshotShape, crossSectional: boolean, endNs?: string) {
  const files = crossSectional
    ? ['features.parquet', 'decisions.parquet', 'decision_labels.parquet']
    : ['features.parquet', 'labels.parquet'];
  if (endNs !== undefined) {
    const end = BigInt(endNs);
    const shards = await readdir(join(directory, 'walk-forward')).catch(() => [] as string[]);
    for (const name of shards) {
      if (name === 'quotes.parquet' || (/^-?\d+\.parquet$/.test(name) && BigInt(name.split('.')[0]) <= end)) {
        files.push(join('walk-forward', name));
      }
    }
  }
  // The evaluator diagnoses incomplete snapshots. For highly compressible
  // columns the known row/column counts give a floor for the decoded data.
  const sizes = await Promise.all(files.map(file => stat(join(directory, file)).then(s => s.size, () => 0)));
  const snapshotBytes = sizes.reduce((total, size) => total + size, 0);
  const width = (snapshot.featureColumns?.length ?? 0) + 2; // Timestamp and instrument form the index.
  const rows = snapshot.rows ?? snapshot.labelRows ?? 0;
  const decisionRows = snapshot.decisionRows ?? snapshot.decisionLabelRows ?? 0;
  const labeledCells = crossSectional ? decisionRows * (width + 4 + 3) : rows * 3;
  const decodedBytes = (rows * width + labeledCells) * 8;
  // Lookahead checks keep the original frame and multiple independent copies.
  return pythonRuntimeBytes + Math.max(snapshotBytes * 8, decodedBytes * 4);
}

type WaitingScore = {bytes: number; passed: boolean; start: () => void};

export class ScoreResources {
  #active = 0;
  #reserved = 0;
  #budget = 0;
  #waiting = new Set<WaitingScore>();
  #resources: () => {cpus: number; memory: number};

  // Node 24's libuv accounts for process affinity and container CPU/memory limits.
  constructor(resources = () => ({cpus: availableParallelism(), memory: process.availableMemory()})) {
    this.#resources = resources;
  }

  async run<T>(bytes: number, signal: AbortSignal, score: () => Promise<T>): Promise<T> {
    signal.throwIfAborted();
    await new Promise<void>((resolve, reject) => {
      const request = {bytes, passed: false, start: () => {
        signal.removeEventListener('abort', cancel);
        resolve();
      }};
      const cancel = () => {
        this.#waiting.delete(request);
        reject(signal.reason);
        this.#dispatch();
      };
      signal.addEventListener('abort', cancel, {once: true});
      this.#waiting.add(request);
      this.#dispatch();
    });
    try {
      signal.throwIfAborted();
      return await score();
    } finally {
      this.#reserved -= bytes;
      this.#active--;
      this.#dispatch();
    }
  }

  #dispatch() {
    if (!this.#waiting.size) return;
    const {cpus, memory} = this.#resources();
    const free = memory * 0.9;
    // Reserve from the memory available before worker startup, then recheck
    // current headroom in case other applications have consumed memory.
    this.#budget = this.#active ? Math.max(this.#budget, free) : free;
    let available = Math.min(free, this.#budget - this.#reserved);
    let blocked: WaitingScore | undefined;
    for (const request of this.#waiting) {
      if (this.#active >= cpus) break;
      // The oldest waiting score may lend idle capacity for one dispatch.
      // Further arrivals must let its memory accumulate, even on a busy host.
      if (this.#active && request.bytes > available) {
        if (request.passed) break;
        blocked ??= request;
        continue;
      }
      if (blocked) blocked.passed = true;
      this.#waiting.delete(request);
      this.#active++;
      this.#reserved += request.bytes;
      available -= request.bytes;
      request.start();
    }
  }
}
