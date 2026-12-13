import type { Candidate } from '../../src/method.ts'
import type { ModeBenchmark } from '../../src/factor-benchmark.ts'

export const scoreKeys = ['scores', 'selectionScores', 'rawScores', 'rawSelectionScores'] as const
export type ScoreKey = typeof scoreKeys[number]
export function scoreSeries(row: Pick<Candidate, ScoreKey | 'confirmation'>) {
  return scoreKeys.flatMap(key => {
    const discovery = row[key], confirmation = row.confirmation?.[key]
    return discovery || confirmation ? [{ key, discovery, confirmation }] : []
  })
}

// A finalist's comparisons can be copied into multiple generation reports.
export function comparisons(groups: ModeBenchmark[], id: string) {
  const references = new Map<string, {
    discovery?: ModeBenchmark['discovery']['comparisons'][number]
    confirmation?: ModeBenchmark['discovery']['comparisons'][number]
  }>()
  for (const group of groups) {
    for (const phase of ['discovery', 'confirmation'] as const) {
      for (const pair of group[phase]?.comparisons ?? []) {
        if (pair.candidateId !== id) continue
        const key = pair.referenceId
        references.set(key, { ...references.get(key), [phase]: pair })
      }
    }
  }
  return references
}
