import type {strategyPortfolios} from '../../src/strategy.ts'
import type {StrategyRecord} from '../../src/strategy-tasks.ts'

export type List = {backtests: ReturnType<typeof strategyPortfolios>}

export function filterRuns({backtests}: List, search: string) {
  const q = search.trim().toLowerCase()
  if (!q) return backtests
  return backtests.map(run => ({
    ...run,
    strategies: run.strategies.filter(s => [run.runDirection, run.runId, s.id, s.title, s.strategyClass, s.target, s.brief, ...s.sourceCandidates]
      .some(field => field?.toLowerCase().includes(q)))
  })).filter(run => run.strategies.length)
}

export function active(status: StrategyRecord['status']) {
  return status === 'generating' || status === 'backtesting' || status === 'blocked'
}

export function candidateId(revision: string) {
  return revision.replace(/@\d+$/, '')
}
