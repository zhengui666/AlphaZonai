import type {PaperEntry} from '../../src/papers.ts'
import {factorLibrary} from '../../src/factor-library.ts'
import type {StudySummary} from '../../src/studies.ts'

export function filterStudies(studies: StudySummary[], search: string, library = false) {
  if (library) studies = factorLibrary(studies)
  const q = search.trim().toLowerCase()
  return q ? studies.filter(s => [s.id, s.title, s.query, s.target, ...(s.factors ?? []), ...(s.parents ?? []),
    (s.action === 'generate'||s.action==='import') ? `G${s.generation ?? 1}` : undefined]
    .some(field => field?.toLowerCase().includes(q))) : studies
}

export function validAccount(report?: {sessions: number; latestBalance: string | null; invalidSessions: unknown[]}) {
  return !!report && report.sessions > 0 && report.latestBalance != null && report.invalidSessions.length === 0
}

export function active(status: StudySummary['status']) {
  return status === 'generating' || status === 'backtesting' || status === 'blocked'
}

export function studyRequest(action:string,id:string,data:FormData,parents:string[]) {
  const replay = {target:data.get('target'),start:data.get('start'),end:data.get('end'),execute:data.has('execute')}
  if (action==='replay') return {action,id,...replay,factors:data.getAll('factors'),retrospective:data.has('retrospective')}
  const query = String(data.get('query')).trim()
  const definition = {action,id,brief:data.get('brief'),config:JSON.parse(String(data.get('config'))),query}
  if (action==='research') return {...definition,...replay,generations:Number(data.get('generations'))}
  const feedback = data.getAll('feedback')
  return {...definition,researchEnd:data.get('researchEnd'),...(parents.length && {parents}),...(feedback.length && {feedback})}
}

export function filterPapers(papers:PaperEntry[],search:string) {
  const q=search.trim().toLowerCase()
  return q ? papers.filter(p=>[p.title,p.source,p.doi,p.arxivId,p.published,p.text,...p.factors,...Object.values(p.notes??{})]
    .some(field=>field?.toLowerCase().includes(q))) : papers
}
