import {mkdtemp, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import type {FactorResult} from './driver.ts';
import type {FactorInputs} from './method.ts';
import {batchWorkingSet, ScoreResources, type SnapshotShape} from './score-resources.ts';

type Candidate = {code: string; inputs?: FactorInputs; evaluationMode: 'time_series'; nanLimit: number; horizon?: number};
type Ready = {
  candidate: Candidate; signal: AbortSignal; cancel: () => void;
  resolve: (result: FactorResult) => void; reject: (error: unknown) => void;
};
type Group = {
  directory: string; executable: string; ready: Set<Ready>; admission?: AbortController;
};
type Invoke = (executable: string, phase: 'score-batch' | 'score', directory: string, body: unknown, signal: AbortSignal) => Promise<{results: Record<string, FactorResult>} | FactorResult>;

// Limit open artifacts per bridge independently of the memory/CPU limit on concurrent kernels.
const maxBatch = 24;

export class TimeSeriesBatches {
  #groups = new Map<string, Group>();
  #resources: ScoreResources;
  #invoke: Invoke;
  #limits = new Map<string,number>();

  setParallel(id:string, parallel?:number) { this.#limits.set(id,parallel ?? maxBatch); }
  forget(id:string) { this.#limits.delete(id); }


  constructor(resources: ScoreResources, invoke: Invoke) {
    this.#resources = resources;
    this.#invoke = invoke;
  }

  submit(directory: string, executable: string, snapshot: SnapshotShape & {id?:string; snapshotId: string; warmupSeconds?:number; labelClockNs?:string[]; rules: {parallel?: number}}, candidate: Candidate, signal: AbortSignal) {
    signal.throwIfAborted();
    const limit = () => Math.min(maxBatch,(snapshot.id && this.#limits.get(snapshot.id)) || snapshot.rules.parallel || maxBatch);
    const key = JSON.stringify([directory, snapshot.snapshotId, executable, candidate.nanLimit, candidate.horizon, snapshot.id, snapshot.warmupSeconds, snapshot.labelClockNs]);
    const existing = this.#groups.get(key);
    const group: Group = existing ?? {directory, executable, ready: new Set<Ready>()};
    const {promise, resolve, reject} = Promise.withResolvers<FactorResult>();
    const item: Ready = {candidate, signal, resolve, reject, cancel: () => {
      group.ready.delete(item);
      if (!group.ready.size) group.admission?.abort();
      reject(signal.reason);
    }};
    const cancel = () => item.cancel();
    signal.addEventListener('abort', cancel, {once: true});
    group.ready.add(item);
    if (!existing) {
      this.#groups.set(key, group);
      void this.#drain(key, group, snapshot, limit);
    }
    return promise.finally(() => signal.removeEventListener('abort', cancel));
  }

  async #drain(key: string, group: Group, snapshot: SnapshotShape, limit: () => number) {
    try {
      // Coalesce near-simultaneous job completions, then dispatch without a generation barrier.
      const [memory] = await Promise.all([
        batchWorkingSet(group.directory, snapshot, () => group.ready.size === 1), delay(25),
      ]);
      while (group.ready.size) {
        const controller = new AbortController();
        group.admission = controller;
        try {
          await this.#resources.runBatch(memory, () => Math.min(limit(), group.ready.size), controller.signal, async (workers, single) => {
            // Include candidates that became ready while this snapshot waited for resources.
            group.admission = undefined;
            if (single) {
              const [item] = group.ready;
              if (!item) return;
              group.ready.delete(item);
              item.cancel = () => {}; // The child observes item.signal and holds the reservation until close.
              try {
                item.signal.throwIfAborted();
                const result = await this.#invoke(group.executable, 'score', group.directory, item.candidate, item.signal);
                item.signal.throwIfAborted();
                item.resolve(result as FactorResult);
              } catch (error) {
                item.reject(error);
              }
              return;
            }
            const members = Array.from(group.ready).slice(0, maxBatch);
            for (const member of members) group.ready.delete(member);
            await this.#score(group, members, workers, controller);
          });
        } catch (error) {
          if (!controller.signal.aborted) throw error;
        }
      }
    } catch (error) {
      for (const item of group.ready) item.reject(error);
    } finally {
      this.#groups.delete(key);
    }
  }

  async #score(group: Group, members: Ready[], workers: number, controller: AbortController) {
    let remaining = members.length;
    let cancelDir: string | undefined;
    const markers: Promise<unknown>[] = [];
    for (const [id, item] of members.entries()) {
      item.cancel = () => {
        if (--remaining === 0) {
          // The last caller keeps the reservation until the child closes.
          controller.abort(item.signal.reason);
          return;
        }
        // A sibling still needs the process. Discard this caller's result even if marker I/O fails.
        if (cancelDir) {
          const marker = writeFile(join(cancelDir, String(id)), '').catch(error => {
            process.emitWarning(`Could not notify the evaluator of a cancelled score (${error.code}).`);
          });
          markers.push(marker);
          void marker.then(() => item.reject(item.signal.reason));
        } else item.reject(item.signal.reason);
      };
    }
    let results: Record<string, FactorResult> | undefined;
    let failure: unknown;
    try {
      cancelDir = await mkdtemp(join(tmpdir(), 'alphazonai-score-'));
      controller.signal.throwIfAborted();
      const candidates = members.flatMap((item, id) => item.signal.aborted ? [] : [{id: String(id), ...item.candidate}]);
      const response = await this.#invoke(group.executable, 'score-batch', group.directory,
        {candidates, workers: Math.min(workers, candidates.length), cancelDir}, controller.signal);
      if ('results' in response) results = response.results;
    } catch (error) {
      failure = error;
    } finally {
      const dir = cancelDir;
      cancelDir = undefined;
      await Promise.all(markers);
      if (dir) await rm(dir, {recursive: true, force: true}).catch(error => {
        process.emitWarning(`Could not remove the evaluator cancellation directory (${error.code}).`);
        failure ??= error;
      });
      for (const [id, item] of members.entries()) {
        if (item.signal.aborted) item.reject(item.signal.reason);
        else if (results?.[id]) item.resolve(results[id]);
        else item.reject(failure ?? new Error('QUANT_WORKER_FAILED'));
      }
    }
  }
}
