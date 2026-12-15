import type {strategyPortfolios} from '../../src/strategy.ts'
import type {StrategyRecord} from '../../src/strategy-tasks.ts'
import type {StudySummary} from '../../src/studies.ts'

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

export function filterStudies(studies: StudySummary[], search: string) {
  const q = search.trim().toLowerCase()
  return q ? studies.filter(s => [s.id, s.title, s.target, ...(s.factors ?? [])]
    .some(field => field?.toLowerCase().includes(q))) : studies
}

export function validAccount(report?: {sessions: number; latestBalance: string | null; invalidSessions: unknown[]}) {
  return !!report && report.sessions > 0 && report.latestBalance != null && report.invalidSessions.length === 0
}

export function active(status: StrategyRecord['status'] | StudySummary['status']) {
  return status === 'generating' || status === 'backtesting' || status === 'blocked'
}

export function candidateId(revision: string) {
  return revision.replace(/@\d+$/, '')
}
