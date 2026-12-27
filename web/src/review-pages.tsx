import {useEffect, useRef, useState, type FormEvent, type ReactNode} from 'react'
import {CalendarClock, ChevronRight, ClipboardList, FileChartColumn, Plus, Search} from 'lucide-react'
import type {DailyScheduleState} from '../../src/daily-review.ts'
import type {PerformanceIndex, Report} from '../../src/performance.ts'
import type {Reviews as ReviewTable} from '../../src/review.ts'
import type {ReviewContext} from '../../src/review-analysis.ts'
import {reviewSources} from './review-sources'
import {errorText, fmt, link, newId, request, short, stamp, type PageProps} from './client'
import {BlockedCall, Empty, Feedback, PageTitle, useLang, useResource, useTranslation} from './shared'
import './performance.css'

type Summary = ReturnType<typeof PerformanceIndex.initial>['reports'][string]
export type ReportIndex = {reports:Summary[]}
type Mode = Report['mode']
type Review = ReturnType<typeof ReviewTable.initial>['reviews'][string]
type Entry = Pick<Review,'id'|'created'|'mode'|'status'|'kind'|'period'|'objective'|'reportIds'> & {trigger:'manual'|'daily';modes?:Mode[]}
type Daily = Pick<ReturnType<typeof DailyScheduleState.initial>,'nextAt'|'nextCheckAt'|'lastDate'|'modes'> & {enabled:boolean;time?:string}
type ReviewIndex = {reviews:Entry[];writable:boolean;daily?:Daily}
type Detail = Review & {context:ReviewContext|null}
const endpoint = '/api/performance/reviews'

export function useReviews(reportId?:string) {
  return useResource<ReviewIndex>(endpoint+(reportId ? '?reportId='+encodeURIComponent(reportId) : ''),10000)
}

export function Reviews({parts,query}:PageProps) {
  return <div className="stack">
    {parts[1]==='new' ? <NewReview reportId={query.get('reportId')} key={query.get('reportId')}/> :
      parts[1] ? <ReviewPage key={parts[1]} id={parts[1]}/> : <History/>}
  </div>
}

function modeName(t:ReturnType<typeof useLang>['t'],mode:Mode) {
  return mode==='paper' ? t('模拟','Paper') : t('实盘','Live')
}

export function ModeBadge({mode}:{mode:Mode}) {
  const {t} = useLang()
  return <span className={'badge'+(mode==='live'?' warn':'')}>{modeName(t,mode)}</span>
}

function Modes({mode,change}:{mode:Mode|'all';change:(value:Mode|'all')=>void}) {
  const {t} = useLang()
  return <div className="tabs">
    {(['all','paper','live'] as const).map(key =>
      <button key={key} type="button" className={mode===key?'active':''} aria-pressed={mode===key}
        onClick={() => change(key)}>{key==='all' ? t('全部','All') : modeName(t,key)}</button>
    )}
  </div>
}

export function ReportFilters({reports,children}:{reports:Summary[];children:(reports:Summary[])=>ReactNode}) {
  const {t} = useLang()
  const [mode,setMode] = useState<Mode|'all'>('all')
  const [search,setSearch] = useState('')
  const q = search.trim().toLowerCase()
  const rows = reports.filter(r => (mode==='all'||r.mode===mode) && (!q ||
    [r.accountId,r.strategyId,r.id,r.sessionId,stamp(r.asOf)].some(value => value.toLowerCase().includes(q))))
  return <div className="stack">
    <div className="split">
      <Modes mode={mode} change={setMode}/>
      <label className="pf-search">
        <Search size={16}/>
        <input type="search" aria-label={t('搜索报告','Search reports')} placeholder={t('搜索报告','Search reports')}
          value={search} onChange={e => setSearch(e.target.value)}/>
      </label>
    </div>
    {rows.length ? children(rows) : <Empty icon={Search} title={t('无匹配报告','No matching reports')}/>}
  </div>
}

function kindTitle(t:ReturnType<typeof useLang>['t'],entry:Pick<Entry,'kind'|'trigger'>) {
  if (entry.trigger==='daily') return t('每日复盘','Daily review')
  if (entry.kind==='question') return t('提问','Question')
  if (entry.kind==='fees') return t('手续费','Fees')
  return t('完整复盘','Full review')
}

function Status({status}:{status:Review['status']}) {
  const {t} = useLang()
  const label = {
    preparing:t('准备中','Preparing'), answering:t('回答中','Answering'), diagnosing:t('分析中','Analyzing'),
    deciding:t('整理中','Finishing'), completed:t('已完成','Complete'), blocked:t('已暂停','Paused'), failed:t('失败','Failed')
  }[status]
  const color = status==='completed' ? 'good' : status==='failed' ? 'bad' : status==='blocked' ? 'warn' : ''
  return <span className={'badge status '+color} role="status">{label}</span>
}

export function useReviewTitles(reviews:Entry[]) {
  return useTranslation(text => reviews.map(r => ({...r,objective:text(r.objective)})))
}

function History() {
  const {t} = useLang()
  const list = useReviews()
  const [mode,setMode] = useState<Mode|'all'>('all')
  const data = list.data
  const [rows,translation] = useReviewTitles((data?.reviews ?? []).filter(review => mode==='all'||(review.modes??[review.mode]).includes(mode)))
  const create = data?.writable && <a className="btn primary" href={link('reviews','new')}>
    <Plus size={17}/>{t('新建复盘','New review')}
  </a>
  return <>
    <PageTitle title={t('复盘','Reviews')}>{translation}{!!data?.reviews.length && create}</PageTitle>
    <Feedback {...list} retry={list.reload}/>
    {data && <div className="stack">
      <div className="split">
        {!!data.reviews.length && <Modes mode={mode} change={setMode}/>}
        {data.daily && <a className="btn ghost" href={link('settings','review')}>
          <CalendarClock size={17}/>{t('每日复盘','Daily review')}
          <span className="muted">{data.daily.enabled ? data.daily.time+' UTC+8' : t('已关闭','Off')}</span>
          <ChevronRight size={15}/>
        </a>}
      </div>
      {rows.length ? <ReviewLinks reviews={rows}/> :
        <Empty icon={ClipboardList} title={t('暂无复盘','No reviews yet')}>{!data.reviews.length && create}</Empty>}
      {data.daily?.enabled && <DailyStatus daily={data.daily}/>}
    </div>}
  </>
}

function DailyStatus({daily}:{daily:Daily}) {
  const {t} = useLang()
  return <details className="panel pf-extra">
    <summary>{t('每日复盘进度','Daily review status')}</summary>
    <div className="stack">
      <div className="muted small">{t('下次复盘','Next review')} · {stamp(daily.nextAt)} UTC+8</div>
      {daily.lastDate && <strong>{daily.lastDate}</strong>}
      {(['paper','live'] as const).map(mode => {
        const outcome = daily.modes[mode]
        if (!outcome) return null
        const label = {
          queued:t('已排队','Queued'), completed:t('已完成','Complete'), failed:t('失败','Failed'),
          no_activity:t('无交易','No activity'), no_data:t('无数据','No data'),
          model_unavailable:t('模型不可用','Model unavailable'), error:t('出错','Error')
        }[outcome.status]
        return <div className="row" key={mode}>
          <ModeBadge mode={mode}/>
          {outcome.reviewId ? <a className="pf-link" href={link('reviews',outcome.reviewId)}>{label}</a> : label}
        </div>
      })}
    </div>
  </details>
}

export function ReviewLinks({reviews}:{reviews:Entry[]}) {
  const {t} = useLang()
  return <div className="panel pf-list">
    {reviews.map(entry => <a key={entry.id} className="pf-item" href={link('reviews',entry.id)}>
      <span className="pf-description">
        <strong>{entry.objective || [kindTitle(t,entry),entry.period?.date].filter(Boolean).join(' · ')}</strong>
        <span className="muted small">
          {entry.objective && kindTitle(t,entry)+' · '}{(entry.modes??[entry.mode]).map(m=>modeName(t,m)).join(' / ')} · {stamp(entry.created)}
        </span>
      </span>
      <Status status={entry.status}/>
      <ChevronRight size={17} className="muted"/>
    </a>)}
  </div>
}

function NewReview({reportId}:{reportId:string|null}) {
  const {t} = useLang()
  const reports = useResource<ReportIndex>('/api/performance')
  const reviews = useResource<ReviewIndex>(endpoint)
  const data = reports.data
  const origin = data?.reports.find(r => r.id===reportId)
  return <>
    <PageTitle title={t('新建复盘','New review')} back={origin ? link('performance',origin.id) : link('reviews')}/>
    <Feedback {...reports} retry={reports.reload}/>
    {!reports.loading && <Feedback {...reviews} retry={reviews.reload}/>}
    {data && reviews.data && (!reviews.data.writable ?
      <Empty icon={ClipboardList} title={t('仅可查看','Read-only access')}/> :
      !data.reports.length ?
        <Empty icon={FileChartColumn} title={t('暂无表现报告','No reports yet')}>
          <a className="btn primary" href={link('performance')}>{t('查看表现','View performance')}</a>
        </Empty> :
        <ReviewForm reports={data.reports} origin={origin}/>)}
  </>
}

function ReviewForm({reports,origin}:{reports:Summary[];origin?:Summary}) {
  const {lang,t} = useLang()
  const [selected,setSelected] = useState<string[]>(origin ? [origin.id] : [])
  const [kind,setKind] = useState<Review['kind']>('full')
  const [objective,setObjective] = useState('')
  const [date,setDate] = useState('')
  const [error,setError] = useState<unknown>()
  const [busy,setBusy] = useState(false)
  // A transport failure can occur after the server accepted the job.
  const pending = useRef<{payload:string;id:string} | null>(null)
  async function submit(event:FormEvent) {
    event.preventDefault()
    if (busy || !selected.length) return
    const body = {reportIds:selected,kind,language:lang,...(kind==='fees' ? date && {date} : objective.trim() && {objective:objective.trim()})}
    const payload = JSON.stringify(body)
    if (pending.current?.payload!==payload) pending.current = {id:newId(),payload}
    setError(undefined)
    setBusy(true)
    try {
      const result = await request<{id:string}>(endpoint,{...body,id:pending.current.id})
      location.hash = link('reviews',result.id)
    } catch (e) {
      setError(e)
    } finally { setBusy(false) }
  }
  return <form className="pf-create" onSubmit={submit}>
    <section className="panel stack">
      <div className="split">
        <h2>{t('选择报告','Select reports')}</h2>
        <span className="muted small">{selected.length} / 8</span>
      </div>
      <ReportFilters reports={reports}>{rows =>
        <div className="pf-choices">
          {rows.map(report => {
            const checked = selected.includes(report.id)
            return <label className="pf-item" key={report.id}>
              <input type="checkbox" checked={checked} disabled={busy || (!checked && selected.length>=8)}
                onChange={() => setSelected(checked ? selected.filter(id => id!==report.id) : [...selected,report.id])}/>
              <span className="pf-description">
                <strong>{report.strategyId}</strong>
                <span className="muted small">{report.accountId} · {stamp(report.asOf)}</span>
              </span>
              <ModeBadge mode={report.mode}/>
            </label>
          })}
        </div>}
      </ReportFilters>
    </section>
    <section className="panel stack">
      <h2>{t('复盘方式','Review type')}</h2>
      <div className="tabs">
        {(['full','question','fees'] as const).map(key =>
          <button key={key} type="button" disabled={busy} className={kind===key?'active':''} aria-pressed={kind===key}
            onClick={() => setKind(key)}>{kindTitle(t,{kind:key,trigger:'manual'})}</button>)}
      </div>
      {kind==='fees' ?
        <label className="field">{t('日期（可选，UTC+8）','Date (optional, UTC+8)')}
          <input type="date" disabled={busy} value={date} onChange={e => setDate(e.target.value)}/>
        </label> :
        <label className="field">
          {kind==='question' ? t('问题','Question') : t('关注点（可选）','Focus (optional)')}
          <textarea value={objective} onChange={e => setObjective(e.target.value)} disabled={busy} rows={4}
            maxLength={2000} required={kind==='question'}/>
        </label>}
      {!!error && <div role="alert">{errorText(error,lang)}</div>}
      <button className="btn primary" disabled={busy || !selected.length || (kind==='question' && !objective.trim())}>
        {busy ? t('提交中…','Submitting…') : t('开始复盘','Start review')}
      </button>
    </section>
  </form>
}

function ReviewPage({id}:{id:string}) {
  const {t,lang} = useLang()
  const review = useResource<Detail>(endpoint+'/'+encodeURIComponent(id))
  const {data:raw,reload} = review
  useEffect(() => {
    if (!raw || raw.status==='completed' || raw.status==='failed' || review.error) return
    const timer = setTimeout(reload,5000)
    return () => clearTimeout(timer)
  },[raw,reload,review.error])
  const [data,translation] = useTranslation(text => raw && ({
    ...raw,objective:text(raw.objective),
    answer:raw.answer && {...raw.answer,answer:text(raw.answer.answer),actions:text(raw.answer.actions),limitations:text(raw.answer.limitations)},
    diagnosis:raw.diagnosis && {findings:raw.diagnosis.findings.map(item =>
      ({...item,observation:text(item.observation),uncertainty:text(item.uncertainty)}))},
    decisions:Object.fromEntries(Object.entries(raw.decisions ?? {}).map(([key,d]) => [key,d && {
      ...d,reason:text(d.reason),uncertainty:text(d.uncertainty),nextStep:text(d.nextStep),
    }])),
  }))
  const context = data?.context ?? null
  const modes = new Set(context?.reports.map(r => r.mode))
  if (data) modes.add(data.mode)
  const title = data ? kindTitle(t,{kind:data.kind,trigger:data.trigger??'manual'}) : t('复盘','Review')
  return <>
    <PageTitle title={title} back={link('reviews')}>{translation}{data && <Status status={data.status}/>}</PageTitle>
    <Feedback {...review} retry={review.reload}/>
    {data && <div className="stack">
      <div className="row muted small">
        {[...modes].map(mode => <ModeBadge mode={mode} key={mode}/>)}
        {data.period && <strong>{data.period.date}</strong>}
        <time>{stamp(data.created)} UTC+8</time>
      </div>
      {data.objective && <h2 className="pf-prose">{data.objective}</h2>}
      {data.status==='blocked' && data.blockedCallId && <BlockedCall id={data.blockedCallId} onResolved={review.reload}/>}
      {data.status==='failed' && <div className="panel" role="alert">
        {data.error ? errorText(Error(data.error),lang) : t('复盘失败','Review failed')}
      </div>}
      {data.answer && <section className="panel stack">
        <h2>{t('回答','Answer')}</h2>
        <div className="pf-prose">{data.answer.answer}</div>
        {data.answer.limitations && <div className="pf-prose muted">{data.answer.limitations}</div>}
        {data.answer.actions && <div className="pf-prose">{data.answer.actions}</div>}
        <Sources refs={data.answer.refs} context={context}/>
      </section>}
      {data.diagnosis && <section className="panel stack">
        <h2>{t('主要发现','Findings')}</h2>
        {data.diagnosis.findings.map((item,i) => <div className="pf-finding" key={i}>
          <div className="pf-prose">{item.observation}</div>
          {item.uncertainty && <div className="pf-prose muted">{item.uncertainty}</div>}
          <Sources refs={item.refs} context={context}/>
        </div>)}
      </section>}
      {data.decisions && !!Object.keys(data.decisions).length && <section className="panel stack">
        <h2>{t('下一步','Next steps')}</h2>
        {(['strategy','portfolio','parameters'] as const).map(key => {
          const decision = data.decisions?.[key]
          if (!decision) return null
          return <div key={key} className="pf-finding">
            <div className="row">
              <h3>{{strategy:t('策略','Strategy'),portfolio:t('组合','Portfolio'),parameters:t('参数','Settings')}[key]}</h3>
              <span className="badge">{{keep:t('保持','Keep'),adjust:t('调整','Adjust'),insufficient:t('数据不足','Not enough data')}[decision.action]}</span>
            </div>
            <div className="pf-prose">{decision.reason}</div>
            {decision.uncertainty && <div className="pf-prose muted">{decision.uncertainty}</div>}
            {decision.nextStep && <div className="pf-prose">{decision.nextStep}</div>}
            <Sources refs={decision.refs} context={context}/>
          </div>
        })}
      </section>}
      {context && !!context.feeTotals.length && (data.kind==='fees' ?
        <FeeTotals context={context}/> :
        <details className="panel pf-extra">
          <summary>{t('手续费','Fees')}</summary>
          <FeeTotals context={context}/>
        </details>)}
      <details className="panel pf-extra">
        <summary>{t('相关报告','Source reports')} · {data.reportIds.length}</summary>
        <div className="stack">
          {data.reportIds.map(reportId => {
            const row = context?.reports.find(item => item.ref===reportId)
            return <a key={reportId} href={link('performance',reportId)} className="row pf-link">
              {row && <ModeBadge mode={row.mode}/>}
              {row ? [row.strategyId,row.accountId,stamp(row.asOf)].join(' · ') : short(reportId)}
              <ChevronRight size={15}/>
            </a>
          })}
        </div>
      </details>
    </div>}
  </>
}

function FeeTotals({context}:{context:ReviewContext}) {
  const {t} = useLang()
  return <div className="stack">
    {context.feeTotals.map(group => <div className="panel stack" key={group.ref}>
      <div className="row">
        <ModeBadge mode={group.mode}/>
        <h3>{group.strategyId}</h3>
        <span className="muted small">{group.accountId}</span>
      </div>
      <div className="row">
        {group.currencies.length ? group.currencies.map((entry,i) =>
          <strong key={i}>{entry.total} {entry.currency}</strong>) :
          <span className="muted">{t('总额不可用','Total unavailable')}</span>}
        {!group.completeCoverage && !!group.currencies.length && <span className="badge warn">{t('范围不明','Coverage unknown')}</span>}
      </div>
      <div className="row muted small">
        <span>{t('成交','Trades')} · {fmt(group.fillCount)}</span>
        {!!group.missing && <span>{t('未记录','Missing')} · {fmt(group.missing)}</span>}
        {!!group.invalid && <span>{t('无效','Invalid')} · {fmt(group.invalid)}</span>}
        {!!group.conflicts && <span>{t('冲突','Conflicting')} · {fmt(group.conflicts)}</span>}
        {!!group.duplicateCount && <span>{t('重复','Duplicates')} · {fmt(group.duplicateCount)}</span>}
      </div>
    </div>)}
  </div>
}

function Sources({refs,context}:{refs:string[];context:ReviewContext|null}) {
  const {t} = useLang()
  if (!refs.length || !context) return null
  const sources = reviewSources(refs,context)
  return <details className="pf-extra small">
    <summary className="muted">{t('依据','Sources')} · {sources.length}</summary>
    <div className="stack">
      {sources.map(({ref,id,kind,values,fees,report}) => {
        const type = ({
          'fee-total':t('手续费','Fees'), instrument:t('品种','Instrument'),parameter:t('参数','Setting'),
          currency:t('币种','Currency'),fill:t('成交','Trade'),position:t('持仓','Position')
        } as Record<string,string>)[kind]
        const labels = fees ? [fees.strategyId,fees.accountId,report?.ref===id && stamp(report.asOf),short(id)] :
          [report?.strategyId ?? short(id)]
        return <a key={ref+'/'+id} className="pf-link" href={link('performance',id)}>
          {[...labels,type,...values].filter(Boolean).join(' · ')}
        </a>
      })}
    </div>
  </details>
}
