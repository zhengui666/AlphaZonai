import {stat} from 'node:fs/promises';
import {availableParallelism} from 'node:os';
import {join} from 'node:path';

// The trusted bridge and the isolated worker each load pandas and Arrow.
const pythonRuntimeBytes = 256 * 1024 ** 2;

export type SnapshotShape = {rows?: number; maxInstrumentRows?: number; decisionRows?: number; featureColumns?: string[]; labelRows?: number; decisionLabelRows?: number};

export async function scoreWorkingSet(directory: string, snapshot: SnapshotShape, crossSectional: boolean) {
  const files = crossSectional
    ? ['features.parquet', 'decisions.parquet', 'decision_labels.parquet']
    : ['features.parquet', 'labels.parquet'];
  // The evaluator diagnoses incomplete snapshots. For highly compressible
  // columns the known row/column counts give a floor for the decoded data.
  const sizes = await Promise.all(files.map(file => stat(join(directory, file)).then(s => s.size, () => 0)));
  const snapshotBytes = sizes.reduce((total, size) => total + size, 0);
  const width = (snapshot.featureColumns?.length ?? 0) + 2; // Timestamp and instrument form the index.
  const rows = snapshot.rows ?? snapshot.labelRows ?? 0;
  const decisionRows = snapshot.decisionRows ?? snapshot.decisionLabelRows ?? 0;
  const labeledCells = crossSectional ? decisionRows * (width + 4 + 3) : rows * 3;
  const decodedBytes = (rows * width + labeledCells) * 8;
  // Grouped correlations and ranks need working arrays alongside the aligned columns.
  return pythonRuntimeBytes + Math.max(snapshotBytes * 8, decodedBytes * 4);
}

type BatchMemory = {sharedBytes: number; workerBytes: number};

export async function batchWorkingSet(directory: string, snapshot: SnapshotShape): Promise<BatchMemory> {
  const full = await scoreWorkingSet(directory, snapshot, false) - pythonRuntimeBytes;
  const rows = snapshot.rows ?? snapshot.labelRows ?? 0;
  // Old snapshots have no largest-instrument count. Reserve for the whole population in that case.
  const largest = snapshot.maxInstrumentRows ?? rows;
  const portion = (n: number) => rows ? Math.ceil(full * Math.min(n, rows) / rows) : full;
  return {
    // Blocks of up to 65,536 rows are repartitioned before loading one complete instrument.
    sharedBytes: pythonRuntimeBytes + portion(Math.max(largest, 65_536)),
    // Each spawned interpreter loads pandas/Arrow and needs private rolling, rank and mask arrays.
    // The evaluator refines this estimate using the compiled plan and the current block in worker_limit.
    workerBytes: 128 * 1024 ** 2 + Math.max(portion(largest), largest * 8 * 40),
  };
}

type Reservation = {bytes: number; workers: number};
type WaitingScore = BatchMemory & {limit: () => number; passed: boolean; start: (reservation: Reservation) => void};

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

  run<T>(bytes: number, signal: AbortSignal, score: () => Promise<T>): Promise<T> {
    return this.runBatch({sharedBytes: 0, workerBytes: bytes}, () => 1, signal, score);
  }

  async runBatch<T>(memory: BatchMemory, limit: () => number, signal: AbortSignal, score: (workers: number) => Promise<T>): Promise<T> {
    signal.throwIfAborted();
    const reservation = await new Promise<Reservation>((resolve, reject) => {
      const request: WaitingScore = {...memory, limit, passed: false, start: reservation => {
        signal.removeEventListener('abort', cancel);
        resolve(reservation);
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
      return await score(reservation.workers);
    } finally {
      this.#reserved -= reservation.bytes;
      this.#active -= reservation.workers;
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
      if (this.#active && request.sharedBytes + request.workerBytes > available) {
        if (request.passed) break;
        blocked ??= request;
        continue;
      }
      if (blocked) blocked.passed = true;
      this.#waiting.delete(request);
      const byMemory = request.workerBytes ? Math.floor((available - request.sharedBytes) / request.workerBytes) : Infinity;
      const workers = Math.max(1, Math.min(cpus - this.#active, byMemory, request.limit()));
      const bytes = request.sharedBytes + request.workerBytes * workers;
      this.#active += workers;
      this.#reserved += bytes;
      available -= bytes;
      request.start({bytes, workers});
    }
  }
}
