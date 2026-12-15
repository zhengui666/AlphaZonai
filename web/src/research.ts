import type { Candidate } from '../../src/method.ts'
import type { GenerationRecord, RunRecordData } from '../../src/run-state.ts'
import type { runStatus } from '../../src/run-api.ts'

export type Run = Omit<RunRecordData, 'admission'>
export type Live = ReturnType<typeof runStatus>
export const finished = (status: Run['status']) => ['completed', 'stopped', 'failed'].includes(status)
export const rankIC = (row: Candidate) => (row.selectionScores ?? row.scores)?.rank_ic

export function reportLabels(coverage: NonNullable<Run['coverage']>, mode?: Run['input']['evaluationMode']) {
  return (['time_series', 'cross_sectional'] as const).flatMap(key => {
    if (mode && mode !== key) return []
    const panel = key === 'cross_sectional'
    const stats = coverage.labelStats?.[key]
    const rows = stats?.validRows ?? (panel ? coverage.decisionLabelRows : coverage.labelRows)
    const target = stats?.targetField ?? (panel ? undefined : coverage.targetField)
    return rows === undefined ? [] : [{ panel, rows, target }]
  })
}

// The last generation can promote earlier candidates. Their rows stay in the original generation.
type Generation = Pick<GenerationRecord, 'index' | 'exploratory' | 'rows' | 'elites' | 'parents' | 'reasons'>
export function candidates(run: { generations: Generation[]; confirmationShortlist?: { id: string }[] }) {
  const shortlist = new Map(run.confirmationShortlist?.map(({ id }, index) => [id, index + 1]))
  const elites = new Set(run.generations.flatMap(g => g.elites))
  const parents = new Set(run.generations.flatMap(g => g.parents))
  const final = run.generations.find(g => !g.exploratory)
  return run.generations.flatMap(g => g.rows.map(row => ({
    row, generation: g.index, revision: row.revisions.at(-1),
    order: shortlist.get(row.id), elite: elites.has(row.id), parent: parents.has(row.id),
    reason: final?.reasons[row.id] ?? g.reasons[row.id],
  })))
}

export type Entry = ReturnType<typeof candidates>[number]
export const initialFilters = { search: '', generation: '', mode: '', status: '', sort: 'order', page: 0 }
export type Filters = typeof initialFilters

export function filterCandidates(entries: Entry[], { search, generation, mode, status, sort }: Filters) {
  const term = search.trim().toLowerCase()
  const filtered = entries.filter(({ row, revision, generation: gen, order, elite, parent, reason }) => {
    if (generation && generation !== String(gen)) return false
    if (mode && mode !== revision?.evaluationMode) return false
    if (term && ![row.id, row.role, revision?.name, revision?.formula, row.failure, reason]
      .some(value => value?.toLowerCase().includes(term))) return false
    switch (status) {
      case 'shortlist': return order !== undefined
      case 'passed': return row.confirmation?.status === 'passed'
      case 'elite': return elite
      case 'parent': return parent
      case 'failed': return !!row.failure
      case 'scored': return Number.isFinite(rankIC(row))
      default: return true
    }
  })
  const score = ({ row }: Entry) => {
    if (sort === 'rank') return rankIC(row) ?? -Infinity
    if (sort === 'confirmation') return row.confirmation?.scores?.rank_ic ?? -Infinity
    return row.scores?.ic ?? -Infinity
  }
  return filtered.sort((a, b) => {
    if (sort !== 'order') return score(b) - score(a)
    return (a.order ?? Infinity) - (b.order ?? Infinity) || b.generation - a.generation
  })
}

const reasons: Record<string, [string, string]> = {
  INSUFFICIENT_SUPPORT: ['有效样本不足', 'Insufficient support'],
  DIRECTION_OR_FLOOR: ['方向或得分未达标', 'Direction or score below threshold'],
  DISCOVERY_COMPARISON: ['发现期对比未通过', 'Discovery comparison failed'],
  DUPLICATE_RANKS: ['排序重复', 'Duplicate ranks'],
  DUPLICATE_DESIGN: ['设计重复', 'Duplicate design'],
  BELOW_GROUP_CUTOFF: ['低于组内分界值', 'Below group cutoff'],
  CONFIRMATION_FAILED: ['确认未通过', 'Confirmation failed'],
  UNCONFIRMED: ['尚未确认', 'Unconfirmed'],
  COMPARISON_UNCONFIRMED: ['对比结果未确认', 'Unconfirmed comparison'],
  REVIEW_UNCONFIRMED: ['评审未确认', 'Review unconfirmed'],
  REVIEW_REJECTED: ['评审未通过', 'Review rejected'],
  NOT_SHORTLISTED: ['未入围', 'Not shortlisted'],
  NO_HOLDOUT: ['没有独立确认区间', 'No holdout window'],
  NO_HOLDOUT_SCORE: ['没有确认得分', 'No holdout score'],
  DIRECTION_NOT_REPRODUCED: ['未复现预测方向', 'Direction not reproduced'],
  DESIGN_UNSUPPORTED: ['设计无法验证', 'Unsupported design'],
  LOGIC: ['逻辑评审未通过', 'Logic review failed'],
  CODE_QUALITY: ['代码评审未通过', 'Code review failed'],
  INSUFFICIENT_INPUT_COVERAGE: ['输入覆盖不足', 'Insufficient input coverage'],
  CANDIDATE_BUDGET_EXHAUSTED: ['已用完候选额度', 'Candidate budget exhausted'],
  MODEL_BUDGET_EXHAUSTED: ['已用完模型调用额度', 'Model budget exhausted'],
  plateau: ['得分进入平台期', 'Score plateau'],
  limit: ['已达代数上限', 'Generation limit reached'],
}
export function reasonText(code: string, t: (zh: string, en: string) => string) {
  return Object.hasOwn(reasons, code) ? t(...reasons[code]) : code
}

type Snapshot = Pick<Run | Live, 'status'|'current'|'progress'|'strategies'|'cleanupPending'>
export function reportChanged(previous: Snapshot, next: Snapshot) {
  return previous.status !== next.status || previous.current !== next.current ||
    previous.cleanupPending !== next.cleanupPending ||
    previous.progress?.timingsMs.wall !== next.progress?.timingsMs.wall ||
    Object.values(next.strategies ?? {}).some(s => previous.strategies?.[s.id]?.status !== s.status)
}
