import {useState, type FormEvent} from 'react'
import type {Report} from '../../src/performance.ts'
import type {ReviewContext} from '../../src/review-analysis.ts'
import type {Reviews} from '../../src/review.ts'
import type {DailyScheduleState} from '../../src/daily-review.ts'
import {Back, Details, Empty, Fields, Icon, Notice, Status, errorText, link, request, short, stamp, useApi, useLang, type PageProps} from './shared.tsx'

export type Summary = Pick<Report,'id'|'accountId'|'sessionId'|'strategyId'|'mode'|'asOf'|'coverageStart'>
type Review = ReturnType<typeof Reviews.initial>['reviews'][string]
type Row = Pick<Review,'id'|'reportIds'|'objective'|'mode'|'status'|'created'|'kind'|'period'> & {trigger:'daily'|'manual'}
type Schedule = Omit<ReturnType<typeof DailyScheduleState.initial>,'task'|'settings'> & {enabled:boolean;time?:string}
export type ReviewIndex = {writable:boolean;reviews:Row[];daily?:Schedule}
type Props = PageProps & {
  reports:ReturnType<typeof useApi<{reports:Summary[]}>>
  history:ReturnType<typeof useApi<ReviewIndex>>
}
const path = '/api/performance/reviews'

export function Mode({value}:{value:Report['mode']}) {
  const {t} = useLang()
  return <span className={'pf-mode pf-'+value}>{value==='live'?t('实盘','Live'):t('模拟','Paper')}</span>
}

export function SnapshotLabel({report:r}:{report:Summary}) {
  return <div className="pf-snapshot">
    <div className="pf-between small muted"><span>{stamp(r.asOf,true)}</span><Mode value={r.mode}/></div>
    <strong>{r.strategyId}</strong><div className="small muted">{r.accountId} · {short(r.id)}</div>
  </div>
}

export function matchReport(r:Summary,query:string) {
  return !query || [r.strategyId,r.accountId,r.id,r.sessionId,r.asOf,stamp(r.asOf,true)].join(' ').toLowerCase().includes(query.trim().toLowerCase())
}

function Daily({schedule:s}:{schedule:Schedule}) {
  const {t} = useLang()
  const status = {queued:t('已排队','Queued'),completed:t('已完成','Completed'),failed:t('失败','Failed'),
    no_data:t('暂无数据','No data'),no_activity:t('无交易活动','No activity'),model_unavailable:t('模型不可用','Model unavailable'),error:t('调度出错','Schedule error')}
  return <div className="pf-schedule">
    <div className="pf-between">
      <div className="row"><Icon name="clock"/><strong>{t('每日复盘','Daily review')}</strong>
        <span>{s.enabled?s.time+' UTC+8':t('已关闭','Off')}</span>
      </div>
      <a href={link('settings','review')}>{t('日程设置','Schedule settings')}</a>
    </div>
    {s.enabled && <div className="row small muted">
      {s.nextAt && <span>{t('下次运行 ','Next run ')}{stamp(s.nextAt)}</span>}
      {s.nextCheckAt && s.nextCheckAt!==s.nextAt && <span>{t('下次检查 ','Next check ')}{stamp(s.nextCheckAt)}</span>}
      {s.lastDate && <span>{s.lastDate}</span>}
      {(['paper','live'] as const).map(mode=>{
        const entry=s.modes[mode]
        if (!entry) return null
        const label = <><Mode value={mode}/> {status[entry.status]}</>
        return entry.reviewId ? <a key={mode} href={link('reviews',entry.reviewId)}>{label}</a> : <span key={mode}>{label}</span>
      })}
    </div>}
  </div>
}

function useKinds() {
  const {t} = useLang()
  return {question:t('绩效问答','Ask a question'),full:t('全面复盘','Full review'),fees:t('手续费汇总','Fee summary')}
}

function CreateReview({snapshots,initial,refresh}:{snapshots:Summary[];initial:string|null;refresh:()=>void}) {
  const {t,lang} = useLang()
  const kinds = useKinds()
  const [kind,setKind] = useState<Review['kind']>('question')
  const [selected,select] = useState<string[]>(initial&&snapshots.some(r=>r.id===initial)?[initial]:[])
  const [search,setSearch] = useState('')
  const [sending,setSending] = useState(false)
  const [failure,setFailure] = useState('')
  const [id] = useState(()=>crypto.randomUUID())
  const visible = snapshots.filter(r=>matchReport(r,search)||selected.includes(r.id))
  if (initial) visible.sort((a,b)=>Number(b.id===initial)-Number(a.id===initial))
  async function send(event:FormEvent<HTMLFormElement>) {
    event.preventDefault()
    const fields = new FormData(event.currentTarget)
    const date = fields.get('date'), objective = fields.get('objective')?.toString().trim(), language=fields.get('language')
    const from = location.hash
    setSending(true)
    setFailure('')
    try {
      const result = await request<{id:string}>(path,{id,reportIds:selected,kind,
        ...(date&&{date}),...(objective&&{objective}),...(language&&{language})})
      if (from===location.hash) {
        refresh()
        location.replace(link('reviews',result.id))
      }
    } catch(e) {setFailure(errorText(e,lang))}
    finally {setSending(false)}
  }
  if (!snapshots.length) return <Notice>{t('需要至少一份绩效快照。','At least one performance snapshot is required.')}</Notice>
  return <form className="pf-compose" onSubmit={send}>
    <fieldset disabled={sending} className="pf-select">
      <legend>{t('选择快照','Select snapshots')} · {selected.length} / 8</legend>
      <input type="search" aria-label={t('搜索快照','Search snapshots')} placeholder={t('策略、账户或日期','Strategy, account or date')} value={search} onKeyDown={e=>{if(e.key==='Enter') e.preventDefault()}} onChange={e=>setSearch(e.target.value)}/>
      <div className="pf-options">
        {visible.map(r=>{
          const checked=selected.includes(r.id)
          return <label key={r.id}>
            <input type="checkbox" checked={checked} disabled={!checked&&selected.length===8}
              onChange={()=>select(checked?selected.filter(v=>v!==r.id):[...selected,r.id])}/>
            <SnapshotLabel report={r}/>
          </label>
        })}
        {!visible.length && <Notice>{t('没有匹配的快照','No matching snapshots')}</Notice>}
      </div>
    </fieldset>
    <fieldset className="stack" disabled={sending}>
      <legend>{t('复盘方式','Review type')}</legend>
      <div className="tabs">
        {(Object.keys(kinds) as Review['kind'][]).map(k=><button type="button" key={k} aria-pressed={k===kind}
          className={k===kind?'active':''} onClick={()=>setKind(k)}>{kinds[k]}</button>)}
      </div>
      {kind==='fees' ? <>
        <p className="muted">{t('读取 Nautilus 按币种提供的手续费。每个账户和策略需要一份覆盖所选时段的报告。','Show Nautilus fees by currency. Each account and strategy needs one report covering the selected period.')}</p>
        <label>{t('指定日期（可选）','Date (optional)')} · UTC+8<input name="date" type="date"/></label>
      </> : <>
        <label>{kind==='question'?t('想了解什么？','What would you like to know?'):t('复盘目标（可选）','Review objective (optional)')}
          <textarea name="objective" maxLength={2000} rows={5} placeholder={kind==='question'?t('哪些合约的手续费最高？','Which instruments incurred the most fees?'):t('留空使用默认目标','Leave blank to use the default objective')}/>
        </label>
        <label>{t('回复语言','Response language')}
          <select name="language" defaultValue="">
            <option value="">{t('使用复盘设置','Use review settings')}</option><option value="zh-CN">简体中文</option><option value="en">English</option>
          </select>
        </label>
        <p className="small muted">{t('提交后将使用默认模型分析选中的快照。','Submitting sends the selected snapshots for analysis by the default model.')}</p>
      </>}
      <div className="row"><button className="primary" type="submit" disabled={!selected.length}>
        {sending?t('提交中…','Submitting…'):kind==='fees'?t('查看手续费','Show fees'):t('开始复盘','Start review')} <Icon name="arrow"/>
      </button></div>
      {failure && <p className="error" role="alert">{failure}</p>}
    </fieldset>
  </form>
}

function Refs({refs}:{refs:string[]}) {
  const {t} = useLang()
  const names:Record<string,string> = {'fee-total':t('手续费汇总','Fee summary'),fees:t('手续费','Fees'),currency:t('币种','Currency'),
    window:t('对比区间','Comparison'),instrument:t('合约','Instrument'),position:t('持仓','Position'),fill:t('成交','Fill'),parameter:t('参数','Parameter')}
  return <div className="row pf-refs small">
    {refs.map(ref=>{
      const [id,kind,...rest] = ref.split('/')
      return <a key={ref} href={link('performance',id)} title={ref}>{short(id)} · {names[kind]??t('快照','Snapshot')} {rest[0]&&decodeURIComponent(rest[0])}</a>
    })}
  </div>
}

function Fees({totals}:{totals:ReviewContext['feeTotals']}) {
  const {t} = useLang()
  return <section className="stack">
    <h2>{t('手续费汇总','Fee summary')}</h2>
    {totals.map(row=><div key={row.ref} className="pf-fees">
      <div className="row"><Mode value={row.mode}/><strong>{row.strategyId}</strong><span className="muted">{row.accountId}</span></div>
      {!row.currencies.length && <span>{t('未提供原生费用合计','No native totals supplied')}</span>}
      {row.currencies.map(c=><div className="pf-between" key={c.currency}>
        <strong className="num">{c.total} {c.currency}</strong><span>{c.count} {t('笔','fills')}</span>
      </div>)}
      <div className="row small muted">
        <span>{t('去重后成交','Unique fills')} {row.fillCount}</span><span>{t('已计费','Known fees')} {row.known}</span>
        <span>{t('重复','Duplicates')} {row.duplicateCount}</span>
        {row.missing>0 && <span>{t('缺失','Missing')} {row.missing}</span>}
        {row.invalid>0 && <span>{t('无效','Invalid')} {row.invalid}</span>}
        {row.conflicts>0 && <span>{t('冲突','Conflicts')} {row.conflicts}</span>}
        {!row.completeCoverage && <span className="pf-warning">{t('覆盖范围不完整','Incomplete coverage')}</span>}
      </div>
    </div>)}
  </section>
}

function ReviewDetail({id,snapshots}:{id:string;snapshots:Summary[]}) {
  const {t} = useLang()
  const kinds = useKinds()
  const {data:r,error,reload} = useApi<Review&{context:ReviewContext|null}>(path+'/'+encodeURIComponent(id),
    row=>['completed','failed'].includes(row.status)?0:row.status==='blocked'?15000:2500)
  if (!r) return error ? <Notice error={error} retry={reload}/> : <Notice loading/>
  const categories = {strategy:t('策略','Strategy'),portfolio:t('组合','Portfolio'),parameters:t('参数','Parameters')}
  const actions = {keep:t('维持','Keep'),adjust:t('调整','Adjust'),insufficient:t('信息不足','Insufficient data')}
  const shared = r.context?.commonWindow
  return <article className="pf-article stack">
    <div className="pf-between"><h1>{r.trigger==='daily'?t('每日复盘','Daily review'):kinds[r.kind]}</h1><span role="status"><Status value={r.status}/></span></div>
    <div className="row small muted">
      {r.period && <strong>{r.period.date} UTC+8</strong>}
      <span>{t('创建于 ','Created ')}{stamp(r.created,true)}</span>
      {r.modelSettings && <span>{r.modelSettings.model}</span>}
    </div>
    {r.objective && <h2 className="pf-prose">{r.objective}</h2>}
    {error && <Notice error={error} retry={reload}/>}
    {r.error && <Notice error={t('复盘失败','Review failed')+' · '+r.error}/>}
    {r.status==='blocked' && <Notice>{t('模型调用等待处理','Model call needs attention')} · {r.blockedCallId}</Notice>}
    {r.answer && <section className="stack">
      <p className="pf-prose">{r.answer.answer}</p>
      {r.answer.limitations && <p className="muted pf-prose">{r.answer.limitations}</p>}
      {r.answer.actions && <p className="pf-prose">{r.answer.actions}</p>}
      <Refs refs={r.answer.refs}/>
    </section>}
    {r.diagnosis && <section className="stack">
      <h2>{t('诊断','Findings')}</h2>
      {r.diagnosis.findings.map((f,i)=><div className="pf-finding" key={i}>
        <p className="pf-prose">{f.observation}</p>{f.uncertainty && <p className="muted">{f.uncertainty}</p>}<Refs refs={f.refs}/>
      </div>)}
    </section>}
    {r.decisions && (Object.keys(categories) as (keyof typeof categories)[]).map(k=>{
      const d = r.decisions?.[k]
      return d && <section key={k} className="pf-finding">
        <h3>{categories[k]} · {actions[d.action]}</h3><p className="pf-prose">{d.reason}</p>
        {d.uncertainty && <p className="muted">{d.uncertainty}</p>}
        {d.nextStep && <p>{d.nextStep}</p>}<Refs refs={d.refs}/>
      </section>
    })}
    {r.context && <Fees totals={r.context.feeTotals}/>}
    <section className="pf-sources">
      <h2>{t('来源快照','Source snapshots')} · {r.reportIds.length}</h2>
      {shared && <p className="muted small">{t('共同区间','Common window')} · {stamp(shared.start,true)} – {stamp(shared.end,true)} UTC+8</p>}
      {r.reportIds.map(key=>{
        const snapshot = snapshots.find(s=>s.id===key)
        return <a className="item" key={key} href={link('performance',key)}>{snapshot?<SnapshotLabel report={snapshot}/>:key}</a>
      })}
    </section>
    {r.context && <Details title={t('复盘输入','Review inputs')}><Fields value={r.context.reports}/></Details>}
  </article>
}

export function ReviewPage({parts,query,reports,history}:Props) {
  const {t} = useLang()
  const kinds = useKinds()
  const [filter,setFilter] = useState('')
  const id = parts[1], report = query.get('report')
  const index = link('reviews'), title = t('绩效复盘','Performance reviews')
  const {data,error,reload}=history
  const snapshots = reports.data?.reports ?? []
  const byId = new Map(snapshots.map(r=>[r.id,r]))
  const reviews = data?.reviews.filter(r=>(!report||r.reportIds.includes(report))&&(!filter||r.kind===filter))
  const newLink = link('reviews','new')+(report?'?report='+encodeURIComponent(report):'')
  return <div className="page">
    {id ? <div className="stack">
      <Back href={index}>{title}</Back>
      {id!=='new' ? <ReviewDetail id={id} key={id} snapshots={snapshots}/> : <>
        <h1>{t('新建复盘','New review')}</h1>
        {error ? <Notice error={error} retry={reload}/> : data&&!data.writable ? <Notice>{t('请从本机打开页面发起复盘。','Open the app locally to start a review.')}</Notice> :
          reports.error ? <Notice error={reports.error} retry={reports.reload}/> : !data||!reports.data ? <Notice loading/> :
            <CreateReview key={report} snapshots={snapshots} initial={report} refresh={reload}/>}
      </>}
    </div> : <>
      <div className="page-head"><h1>{title}</h1><div className="row">
        <a className="button" href={link('performance')}><Icon name="performance"/>{t('交易绩效','Performance')}</a>
        {data?.writable && !!snapshots.length && <a className="button primary" href={newLink}><Icon name="plus"/>{t('新建复盘','New review')}</a>}
      </div></div>
      <div className="stack">
        {error && <Notice error={error} retry={reload}/>}
        {reports.error && <Notice error={reports.error} retry={reports.reload}/>}
        {data?.daily && <Daily schedule={data.daily}/>}
        {report && <div className="row"><a href={link('performance',report)}>{t('快照','Snapshot')} · {short(report)}</a><a href={index}>{t('查看全部复盘','View all reviews')}</a></div>}
        {!!data?.reviews.length && <div className="tabs">
          {Object.entries({'':t('全部','All'),...kinds}).map(([key,name])=>
            <button key={key} className={key===filter?'active':''} aria-pressed={key===filter} onClick={()=>setFilter(key)}>{name}</button>)}
        </div>}
        {!data && !error && <Notice loading/>}
        {reviews && (!reviews.length ? <Empty icon="review" title={t('暂无复盘记录','No reviews yet')}>
          {report||filter?t('未找到符合条件的记录。','No reviews match these filters.'):data?.writable?
            t('用一到八份绩效快照提问、复盘或统计手续费。','Select one to eight performance snapshots to ask questions, review performance or summarize fees.'):
            t('可在本机发起复盘。','You can start reviews locally.')}
        </Empty> : <div>{reviews.map(row=>
          <a key={row.id} href={link('reviews',row.id)} className="pf-review-row">
            <div className="pf-snapshot">
              <div className="row small muted"><span>{row.trigger==='daily'?t('每日复盘','Daily review'):kinds[row.kind]}</span>
                <span>{stamp(row.created,true)}</span>
                {Array.from(new Set(row.reportIds.map(id=>byId.get(id)?.mode))).map(mode=>mode&&<Mode key={mode} value={mode}/>)}
                <span>{t('快照','Snapshots')} · {row.reportIds.length}</span></div>
              <strong>{row.objective || row.period?.date || byId.get(row.reportIds[0])?.strategyId || short(row.id)}</strong>
            </div>
            <Status value={row.status}/><Icon name="chevron" size={16}/>
          </a>
        )}</div>)}
      </div>
    </>}
  </div>
}
