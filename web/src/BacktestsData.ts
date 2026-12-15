import type {StudySummary} from '../../src/studies.ts'

export function filterStudies(studies: StudySummary[], search: string) {
  const q = search.trim().toLowerCase()
  return q ? studies.filter(s => [s.id, s.title, s.target, ...(s.factors ?? [])]
    .some(field => field?.toLowerCase().includes(q))) : studies
}

export function validAccount(report?: {sessions: number; latestBalance: string | null; invalidSessions: unknown[]}) {
  return !!report && report.sessions > 0 && report.latestBalance != null && report.invalidSessions.length === 0
}

export function active(status: StudySummary['status']) {
  return status === 'generating' || status === 'backtesting' || status === 'blocked'
}
