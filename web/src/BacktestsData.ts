import type {PaperEntry} from '../../src/papers.ts'
import type {StudySummary} from '../../src/studies.ts'
export {scheduledWindows} from '../../src/windows.ts'
import {short, type translate} from './client.ts'

export function inWorkspace(study: Pick<StudySummary,'action'|'researchId'>, backtests: boolean) {
  return backtests ? study.action === 'replay' : study.action !== 'replay' && !study.researchId
}

export function filterStudies<T extends StudySummary>(studies: T[], search: string, translations?: ReadonlyMap<string,string>) {
  const q = search.trim().toLowerCase()
  return q ? studies.filter(s => [s.id, s.title, s.title && translations?.get(s.title), s.query, s.target, ...(s.factors ?? []), ...(s.parents ?? []),
    (s.action === 'generate'||s.action==='import') ? `G${s.generation ?? 1}` : undefined]
    .some(field => field?.toLowerCase().includes(q))) : studies
}

export function validAccount(report?: {sessions: number; latestBalance: string | null; invalidSessions: unknown[]}) {
  return !!report && report.sessions > 0 && report.latestBalance != null && report.invalidSessions.length === 0
}

export function running({status}: Pick<StudySummary,'status'>) {
  return status === 'generating' || status === 'backtesting'
}

export function pollStudy(study: Pick<StudySummary,'status'>) {
  return running(study) || study.status === 'blocked'
}

// Date pickers include the final day. The receiver uses an exclusive end date.
export function dayAfter(iso:string) {
  const end = new Date(Date.parse(iso) + 86_400_000)
  if (!Number.isFinite(end.getTime()) || end.getUTCFullYear()>9999) throw Error('INVALID_DATES')
  return end.toISOString().slice(0,10)
}

export function replayWeights(source?:Pick<StudySummary,'factors'|'rankWeights'>):Record<string,string> {
  const {factors,rankWeights}=source??{}
  return factors && rankWeights ? Object.fromEntries(factors.map((id,i)=>[id,String(rankWeights[i])])) : {}
}

export function planningStopped(study:StudySummary) {
  const first=study.rounds?.[0]
  return study.status==='completed' && first?.decision==='stop' && !first.replay
}

export function parseSignalSettings(text:string):StudySummary['config'] {
  let config
  try { config = JSON.parse(text) }
  catch { throw Error('STUDY_CONFIG_INVALID') }
  if (!config || typeof config !== 'object' || Array.isArray(config)) throw Error('STUDY_CONFIG_INVALID')
  return config
}

export function studyRequest(action:string,id:string,data:FormData,parents:string[]) {
  const replay = {target:data.get('target'),start:data.get('start'),end:data.get('end'),execute:data.has('execute')}
  const ids = (name:string)=>[...new Set(String(data.get(name)??'').split(/[\s,，]+/).filter(Boolean))]
  const contextReplays = action==='replay' ? [] : ids('contextReplays')
  const selectedBy = ids('selectedBy')
  const basis = {
    ...(contextReplays.length && {contextReplays}), ...(selectedBy.length && {selectedBy}),
    ...(data.get('externalEnd') && {externalEnd:dayAfter(String(data.get('externalEnd')))}),
    ...(data.has('incomplete') && {incomplete:true}),
  }
  const inputs = Object.keys(basis).length || data.has('sourceBasis') ? {basis} : {}
  const rankWeights = data.getAll('rankWeights').map(Number)
  const weights = rankWeights.length ? {rankWeights} : {}
  if (action==='replay') {
    const factors=data.getAll('factors')
    return {action,id,...replay,...inputs,...(data.has('fromReplay') && {fromReplay:data.get('fromReplay')}),
      factors,retrospective:data.has('retrospective'),
      ...(data.has('pairedObservation') ? {pairedObservation:true} : (factors.length>1 || rankWeights.length===1) && data.get('combination')!=='separate' && weights)}
  }
  const config = parseSignalSettings(String(data.get('config')))
  if (action==='import') return {action,id,title:data.get('title'),source:data.get('source'),config,researchEnd:data.get('researchEnd')}
  const query = String(data.get('query')).trim()
  if (!query) throw Error('STUDY_QUERY_REQUIRED')
  const definition = {action,id,...inputs,brief:data.get('brief'),config,query,...(data.get('literatureLimit')&&{literatureLimit:Number(data.get('literatureLimit'))})}
  const holdoutControls=data.getAll('holdoutControls')
  if (action==='research') return {...definition,...replay,
    ...(String(data.get('objective')??'').trim()&&{search:{objective:data.get('objective'),branches:Number(data.get('branches')),
      ...weights,...(holdoutControls.length&&{holdoutControls}),
      ...(data.get('validationStart')&&{validationStart:data.get('validationStart')}),
      ...(data.get('holdoutStart')&&{holdoutStart:data.get('holdoutStart')}),
      ...(data.get('additionalGroups')&&{additionalGroups:String(data.get('additionalGroups')).split('\n')
        .map(s=>s.trim()).filter(Boolean).map(line=>line.split(/[,，\s]+/).map(Number))}),
      ...(data.has('stability')&&{stability:{
        ...(data.get('holdoutProfit')&&{holdoutProfit:data.get('holdoutProfit')}),
        ...(data.get('beatSinglesBy')&&{beatSinglesBy:data.get('beatSinglesBy')}),minActiveDaysPerBlock:Number(data.get('activeDays')),minPositiveBlocks:Number(data.get('positiveBlocks'))}}),
      constraints:String(data.get('constraints')??'').split('\n').map(s=>s.trim()).filter(Boolean)}}),generations:Number(data.get('generations')),...(data.has('fixedGenerations')&&{fixedGenerations:true})}
  const feedback = data.getAll('feedback')
  return {...definition,researchEnd:data.get('researchEnd'),...(replay.target && {target:replay.target}),
    ...(replay.execute && {execute:true}),...(parents.length && {parents}),...(feedback.length && {feedback})}
}

export function filterPapers(papers:PaperEntry[],search:string,translations?:ReadonlyMap<string,string>) {
  const q=search.trim().toLowerCase()
  return q ? papers.filter(p=>[p.title,translations?.get(p.title),p.source,p.doi,p.arxivId,p.published,p.text,...p.factors,...Object.values(p.notes??{})]
    .some(field=>field?.toLowerCase().includes(q))) : papers
}

export function accountCurve(daily: {date:string;balance:string|null;cumulativeReturn?:number;drawdown?:number}[], metric:string) {
  const curve = []
  for (const row of daily) {
    const value = metric === 'balance' ? row.balance : metric === 'return' ? row.cumulativeReturn : row.drawdown
    if (value == null) return []
    curve.push({time:row.date,pnl:typeof value==='number'?String(value*100):value})
  }
  return curve
}

export function lastDay(end:string) {
  return new Date(Date.parse(end) - 86400000).toISOString().slice(0, 10)
}

export function differentSettings(signals: Pick<StudySummary,'config'>[]) {
  const keys = new Set(signals.flatMap(s=>Object.keys(s.config)))
  return [...keys].filter(k=>new Set(signals.map(s=>JSON.stringify(s.config[k],(_,v)=>
    v && typeof v==='object' && !Array.isArray(v) ? Object.fromEntries(Object.entries(v).sort(([a],[b])=>a.localeCompare(b))) : v))).size>1)
}

export function dates(study: Pick<StudySummary,'start'|'end'>) {
  if (!study.start || !study.end) return ''
  const last = lastDay(study.end)
  return last === study.start ? last : study.start + ' – ' + last
}

export function replayLabel(study: StudySummary, t: ReturnType<typeof translate>) {
  return [dates(study), study.pairedObservation ? t('配对观察','Paired observation') : study.execute ? t('账户','Account') : t('信号','Signals'), short(study.id)].join(' · ')
}

export function hasRunning({studies}:{studies:StudySummary[]}) {
  return studies.some(pollStudy)
}
