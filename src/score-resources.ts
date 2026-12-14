import {stat} from 'node:fs/promises';
import {availableParallelism,totalmem} from 'node:os';
import {join} from 'node:path';

// The trusted bridge and the isolated worker each load pandas and Arrow.
const pythonRuntimeBytes = 256 * 1024 ** 2;

export type SnapshotShape = {rows?: number; maxInstrumentRows?: number; decisionRows?: number; decisionInputRows?: number; featureColumns?: string[]; labelRows?: number; decisionLabelRows?: number};

// Cold estimates include the native object conversion, sort, labels and optional quotes.
// For repeated windows the bridge reports its observed high-water RSS on Linux.
export function prepareWorkingSet(snapshot: SnapshotShape, panel: boolean, streams?: number, lastPeak?: number) {
  const width = (snapshot.featureColumns?.length ?? 9) + 2;
  const rows = snapshot.rows ?? (streams === undefined ? 1_600_000 : Math.min(streams * 12_000, 1_600_000));
  const decoded = rows * width * 8 * 5 + (panel ? (snapshot.decisionInputRows ?? snapshot.decisionRows ?? rows) * 256 : 0);
  const initial = pythonRuntimeBytes + decoded;
  return Math.max(512 * 1024 ** 2, lastPeak ? Math.ceil(lastPeak * 1.1) : initial);
}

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
  const decisionRows = snapshot.decisionInputRows ?? snapshot.decisionRows ?? snapshot.decisionLabelRows ?? 0;
  const labeledCells = crossSectional ? decisionRows * (width + 4 + 3) : rows * 3;
  const decodedBytes = (rows * width + labeledCells) * 8;
  // Grouped correlations and ranks need working arrays alongside the aligned columns.
  return pythonRuntimeBytes + Math.max(snapshotBytes * 8, decodedBytes * 4);
}

type BatchMemory = {sharedBytes: number; workerBytes: number; singleBytes?: (fallback: boolean) => number | undefined};

export async function batchWorkingSet(directory: string, snapshot: SnapshotShape, singleReady?: () => boolean): Promise<BatchMemory> {
  const full = await scoreWorkingSet(directory, snapshot, false) - pythonRuntimeBytes;
  const rows = snapshot.rows ?? snapshot.labelRows ?? 0;
  // snapshot_blocks.py packs complete histories up to BATCH_ROWS. Larger instruments run alone.
  const largest = Math.max(snapshot.maxInstrumentRows ?? rows, Math.min(rows, 65_536));
  const portion = (n: number) => rows ? Math.ceil(full * Math.min(n, rows) / rows) : full;
  return {
    singleBytes: singleReady && (fallback => (fallback || singleReady()) ? full + pythonRuntimeBytes : undefined),
    sharedBytes: pythonRuntimeBytes + portion(largest),
    // Each spawned interpreter loads pandas/Arrow and needs private rolling, rank and mask arrays.
    // The evaluator refines this estimate using the compiled plan and the current block in worker_limit.
    workerBytes: 128 * 1024 ** 2 + Math.max(portion(largest), largest * 8 * 40),
  };
}

type Reservation = {bytes: number; workers: number; single: boolean};
type Work = 'score' | 'prepare';
type WaitingScore = BatchMemory & {
  work: Work; limit: () => number; passed: boolean; deadline: number;
  start: (reservation: Reservation) => void; fail: (error: unknown) => void;
};
type Host = {cpus:number; memory?:number; hardLimit?:number};
type Options = {waitTimeoutMs?:number; retryMs?:number; unknownMemoryBytes?:number};
const host = ():Host => ({
  cpus: availableParallelism(), memory: process.availableMemory(), hardLimit: process.constrainedMemory() || totalmem(),
});

export class ScoreResourceError extends Error {
  readonly required:number;
  readonly available:number;
  readonly hardLimit:number;
  readonly unknown:boolean;
  constructor(required:number,available:number,hardLimit:number,unknown:boolean) {
    super('EVALUATOR_RESOURCE');
    this.required=required;
    this.available=available;
    this.hardLimit=hardLimit;
    this.unknown=unknown;
  }
  get coverage(){
    return {requiredBytes:this.required,availableBytes:this.available,memoryUnknown:this.unknown,
      ...(Number.isFinite(this.hardLimit)&&{hardLimitBytes:this.hardLimit})};
  }
}

export class ScoreResources {
  #active = 0;
  #reserved = 0;
  #budget = 0;
  #waiting = new Set<WaitingScore>();
  #last: Work = 'score';
  #resources: () => Host;
  #options: Required<Options>;
  #timer?: ReturnType<typeof setTimeout>;
  #warned = false;

  constructor(resources = host, options:Options = {}) {
    this.#resources = resources;
    this.#options = {waitTimeoutMs:60_000,retryMs:500,unknownMemoryBytes:1024 ** 3,...options};
  }

  run<T>(bytes: number, signal: AbortSignal, score: () => Promise<T>, work: Work = 'score'): Promise<T> {
    return this.runBatch({sharedBytes: 0, workerBytes: bytes}, () => 1, signal, score, work);
  }

  async runBatch<T>(memory: BatchMemory, limit: () => number, signal: AbortSignal, score: (workers: number, single: boolean) => Promise<T>, work: Work = 'score'): Promise<T> {
    signal.throwIfAborted();
    const reservation = await new Promise<Reservation>((resolve, reject) => {
      const remove = () => {
        signal.removeEventListener('abort', cancel);
        this.#waiting.delete(request);
      };
      const cancel = () => {
        request.fail(signal.reason);
        this.#dispatch();
      };
      const request: WaitingScore = {
        ...memory, work, limit, passed: false, deadline: Date.now() + this.#options.waitTimeoutMs,
        start: reservation => { remove(); resolve(reservation); },
        fail: error => { remove(); reject(error); },
      };
      signal.addEventListener('abort', cancel, {once: true});
      this.#waiting.add(request);
      this.#dispatch();
    });
    try {
      signal.throwIfAborted();
      return await score(reservation.workers, reservation.single);
    } finally {
      this.#reserved -= reservation.bytes;
      this.#active -= reservation.workers;
      this.#dispatch();
    }
  }

  #dispatch() {
    clearTimeout(this.#timer);
    if (!this.#waiting.size) return;
    const {cpus, memory, hardLimit = Infinity} = this.#resources();
    const unknown = memory === undefined || !Number.isFinite(memory);
    if (unknown && !this.#warned) {
      process.emitWarning('Memory availability unknown. Limiting evaluation to one worker and ' + this.#options.unknownMemoryBytes + ' bytes.');
      this.#warned = true;
    }
    const capacity = unknown ? Math.min(cpus,1) : cpus;
    const free = Math.min(hardLimit, unknown ? this.#options.unknownMemoryBytes : Math.floor(memory * 0.9));
    // A worker may have reserved its bytes before the OS reflects them.
    this.#budget = this.#active ? Math.min(hardLimit, Math.max(this.#budget, free)) : free;
    let available = Math.max(0, Math.min(free, this.#budget - this.#reserved));
    let blocked: WaitingScore | undefined;
    // Give the sole snapshot reader a turn between scores, respecting the one-pass memory rule.
    const waiting = [...this.#waiting], head = waiting[0];
    const next = waiting.findIndex(request => request.work !== this.#last);
    if (!head.passed && next > 0) waiting.unshift(...waiting.splice(next, 1));
    for (const request of waiting) {
      const batchBytes = request.sharedBytes + request.workerBytes;
      const expired = request.deadline <= Date.now();
      // Let active reservations clear before splitting a batch that fits the host.
      const singleBytes = request.singleBytes?.(batchBytes > this.#budget || (expired && batchBytes > available));
      const single = singleBytes !== undefined && (singleBytes <= available || singleBytes < batchBytes);
      const required = single ? singleBytes : batchBytes;
      // A fitting job may still be waiting for another worker to release its reservation.
      if (required > hardLimit || (required > this.#budget && expired)) {
        request.fail(new ScoreResourceError(required,available,hardLimit,unknown));
        continue;
      }
      if (this.#active >= capacity || blocked?.passed) continue;
      if (required > available) {
        blocked ??= request;
        continue;
      }
      const byMemory = request.workerBytes ? Math.floor((available - request.sharedBytes) / request.workerBytes) : Infinity;
      const workers = single ? 1 : Math.min(capacity - this.#active, byMemory, request.limit());
      if (workers < 1) continue;
      if (blocked) blocked.passed = true;
      else if (request === waiting[0] && request !== head) head.passed = true;
      this.#last = request.work;
      const bytes = single ? singleBytes : request.sharedBytes + request.workerBytes * workers;
      this.#active += workers;
      this.#reserved += bytes;
      available -= bytes;
      request.start({bytes, workers, single});
    }
    if (this.#waiting.size) this.#timer = setTimeout(() => this.#dispatch(), this.#options.retryMs);
  }
}
