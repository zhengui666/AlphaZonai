import {useId, useMemo, useState, type FormEvent, type ReactNode} from 'react'
import {ChartNoAxesCombined, ChevronLeft, ChevronRight, FileUp, Search} from 'lucide-react'
import type {Report} from '../../src/performance.ts'
import {fmt, link, pct, request, stamp, type PageProps} from './client'
import {Dialog, Empty, Feedback, PageTitle, TokenField, useLang, useResource} from './shared'
import {curveGeometry} from './PerformanceCurve'
import {ModeBadge, ReportFilters, ReviewLinks, useReviews, useReviewTitles, type ReportIndex} from './review-pages'
import './performance.css'

const endpoint = '/api/performance'

export function Performance({parts}: PageProps) {
  return <div className="stack">{parts[1] ? <ReportPage id={parts[1]} key={parts[1]}/> : <Reports/>}</div>
}

function Reports() {
  const {t} = useLang()
  const list = useResource<ReportIndex>(endpoint)
  const [importing, setImporting] = useState(false)
  const upload = <button className="btn primary" onClick={() => setImporting(true)}>
    <FileUp size={17}/>{t('导入报告', 'Import report')}
  </button>
  return <>
    <PageTitle title={t('表现', 'Performance')}>{!!list.data?.reports.length && upload}</PageTitle>
    <Feedback {...list} retry={list.reload}/>
    {list.data && (list.data.reports.length ?
      <ReportFilters reports={list.data.reports}>{reports =>
        <div className="panel pf-list">
          {reports.map(report => <a className="pf-item" key={report.id} href={link('performance',report.id)}>
            <span className="pf-description">
              <strong>{report.strategyId}</strong>
              <span className="muted small">{report.accountId}</span>
            </span>
            <ModeBadge mode={report.mode}/>
            <time className="muted small">{stamp(report.asOf)}</time>
            <ChevronRight size={17} className="muted"/>
          </a>)}
        </div>}
      </ReportFilters> :
      <Empty icon={ChartNoAxesCombined} title={t('暂无表现报告', 'No reports yet')}>{upload}</Empty>)}
    {importing && <ImportReport close={() => setImporting(false)}/>}
  </>
}

function ImportReport({close}: {close: () => void}) {
  const {t} = useLang()
  const [busy,setBusy] = useState(false)
  const [error,setError] = useState<unknown>()
  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (busy) return
    const form = new FormData(event.currentTarget)
    const file = form.get('report')
    if (!(file instanceof File)) return
    setBusy(true)
    setError(undefined)
    try {
      if (file.size > 32 * 1024 * 1024) throw Error('PERFORMANCE_REPORT_TOO_LARGE')
      const report = JSON.parse(await file.text())
      const {id} = await request<{id: string}>(endpoint,report,undefined,String(form.get('token')).trim())
      location.hash = link('performance',id)
    } catch (error) {
      setError(error instanceof SyntaxError ? Error('INVALID_PERFORMANCE_REPORT') : error)
    } finally { setBusy(false) }
  }
  return <Dialog title={t('导入报告','Import report')} onClose={close}>
    <form className="stack" onSubmit={submit}>
      <label className="field">{t('JSON 文件','JSON file')}
        <input type="file" name="report" accept=".json,application/json" required/>
      </label>
      <TokenField/>
      <Feedback error={error}/>
      {error instanceof Error && error.message==='STRATEGY_AUTH_REQUIRED' &&
        <a href={link('settings','nautilus')}>{t('策略密钥设置','Strategy token settings')}</a>}
      <button className="btn primary" disabled={busy}>{busy ? t('导入中…','Importing…') : t('导入','Import')}</button>
    </form>
  </Dialog>
}

function ReportPage({id}: {id:string}) {
  const {t} = useLang()
  const report = useResource<Report>(endpoint+'/'+encodeURIComponent(id))
  const reviews = useReviews(id)
  const [rows,translation] = useReviewTitles(reviews.data?.reviews ?? [])
  const data = report.data
  return <>
    <PageTitle title={data?.strategyId ?? t('表现报告','Report')} back={link('performance')}>
      {data && reviews.data?.writable && <a className="btn primary" href={link('reviews','new')+'?reportId='+encodeURIComponent(id)}>
        {t('新建复盘','New review')}
      </a>}
    </PageTitle>
    <Feedback {...report} retry={report.reload}/>
    {data && <div className="stack">
      <div className="row muted small">
        <ModeBadge mode={data.mode}/>
        <span>{data.accountId}</span>
        <span>{data.coverageStart && stamp(data.coverageStart)+' – '}{stamp(data.asOf)} UTC+8</span>
      </div>
      {!!data.currencies.length && <Results report={data}/>}
      <Ledger report={data}/>
      <Feedback {...reviews} retry={reviews.reload}/>
      {!!rows.length && <section className="stack">
        <div className="split"><h2>{t('相关复盘','Reviews')}</h2>{translation}</div>
        <ReviewLinks reviews={rows}/>
      </section>}
    </div>}
  </>
}

function Results({report}: {report:Report}) {
  const {t} = useLang()
  const [index,setIndex] = useState(0)
  const result = report.currencies[index]
  return <section className="panel stack">
    <div className="split">
      <h2>{t('已实现盈亏','Realized profit')}</h2>
      {report.currencies.length > 1 ?
        <select aria-label={t('币种','Currency')} className="pf-currency" value={index} onChange={e => setIndex(Number(e.target.value))}>
          {report.currencies.map((c,i) => <option key={i} value={i}>{c.currency}</option>)}
        </select> : <span className="badge">{result.currency}</span>}
    </div>
    <div className="pf-stats">
      <strong className={Number(result.realizedPnl)<0 ? 'pf-loss' : 'pf-gain'}>{fmt(result.realizedPnl,8)}</strong>
      <span>{t('胜率','Win rate')}<b>{pct(result.winRate)}</b></span>
      <span>{t('最大回撤','Largest drop')}<b>{fmt(result.maxDrawdown,8)}</b></span>
      <span>{t('手续费','Fees')}<b>{fmt(result.fees,8)}</b></span>
      <span>{t('已平仓','Closed positions')}<b>{fmt(result.closedCount)}</b></span>
    </div>
    <ProfitChart key={index} curve={result.curve}/>
  </section>
}

export function ProfitChart({curve,title,unit}: {title?:string; unit?:string; curve:Report['currencies'][number]['curve']}) {
  const {lang,t} = useLang()
  const shade = useId()
  const graph = useMemo(() => curveGeometry(curve),[curve])
  const [hover,setHover] = useState<number>()
  if (!graph) return null
  const {min,max,points,path,x,y,nearest} = graph
  const last = points.length-1
  const at = Math.min(hover ?? last,last)
  const axis = new Intl.NumberFormat(lang,{maximumSignificantDigits:4, notation:'compact'})
  const label = (index:number) => {
    const {time,pnl} = points[index]
    return unit ? time+' · '+fmt(pnl,3)+' '+unit : stamp(time)+' · '+fmt(pnl,8)
  }
  return <div className="pf-graph">
    <div className="pf-axis muted small">
      <span>{axis.format(max)}</span>
      {min !== max && <span>{axis.format(min)}</span>}
    </div>
    <div>
      <svg viewBox="0 0 1000 200" preserveAspectRatio="none" tabIndex={0} role="slider"
        aria-label={title ?? t('盈亏走势','Profit over time')} aria-valuetext={label(at)}
        aria-valuemin={0} aria-valuemax={last} aria-valuenow={at}
        onPointerMove={event => {
          const bounds = event.currentTarget.getBoundingClientRect()
          setHover(nearest((event.clientX-bounds.left)/bounds.width))
        }}
        onPointerLeave={() => setHover(undefined)}
        onKeyDown={event => {
          if (event.key==='ArrowLeft' || event.key==='ArrowDown') setHover(Math.max(at-1,0))
          else if (event.key==='ArrowRight' || event.key==='ArrowUp') setHover(Math.min(at+1,last))
          else if (event.key==='Home') setHover(0)
          else if (event.key==='End') setHover(last)
          else return
          event.preventDefault()
        }}>
        <defs>
          <linearGradient id={shade} x1="0" y1="0" x2="0" y2="1">
            <stop stopColor="currentColor" stopOpacity=".28"/>
            <stop offset="1" stopColor="currentColor" stopOpacity=".02"/>
          </linearGradient>
        </defs>
        <path d="M0 0H1000M0 100H1000M0 200H1000" stroke="var(--line)" strokeDasharray="4 6"/>
        {last > 0 && <path d={path+' L1000 200 L0 200 Z'} fill={'url(#'+shade+')'}/>}
        <path d={path} fill="none" stroke="currentColor" strokeWidth="2.5" vectorEffect="non-scaling-stroke"/>
        <path d={'M'+1000*x(at)+' 0V200'} stroke="currentColor" strokeDasharray="4 4"/>
        <circle cx={1000*x(at)} cy={200*y(at)} r="4" fill="var(--text)" stroke="currentColor" strokeWidth="2"/>
      </svg>
      <div className="split small muted">
        <span>{stamp(points[0].time).slice(0,10)}</span>
        <output>{label(at)}</output>
        <span>{stamp(points[last].time).slice(0,10)}</span>
      </div>
    </div>
  </div>
}

function Ledger({report}: {report:Report}) {
  const {t} = useLang()
  const {fills,positions,balances,parameters} = report
  const [tab,setTab] = useState(fills.length ? 'fills' : positions.length ? 'positions' : balances.length ? 'balances' : 'details')
  const sections = [
    ['fills',t('成交','Trades'),fills.length],
    ['positions',t('持仓','Positions'),positions.length],
    ['balances',t('余额','Balances'),balances.length],
    ['details',t('详情','Details'),null]
  ] as const
  const direction = (side:string) => ({
    BUY:t('买入','Buy'), SELL:t('卖出','Sell'), SHORT:t('空头','Short'), LONG:t('多头','Long'), FLAT:t('已平仓','Closed')
  } as Record<string,string>)[side] ?? side
  return <section className="panel stack">
    <div className="tabs">
      {sections.map(([key,label,count]) =>
        <button key={key} className={tab===key?'active':''} aria-pressed={tab===key} onClick={() => setTab(key)}>
          {label} {count===null?'':fmt(count)}
        </button>)}
    </div>
    {tab==='fills' && <Records rows={fills} headers={[t('品种','Instrument'),t('方向','Side'),t('数量','Quantity'),t('价格','Price'),t('手续费','Fees'),t('时间','Time')]}
      cells={f => [f.instrument,direction(f.side),fmt(f.quantity,8),fmt(f.price,8)+' '+f.currency,f.commission ?? '—',stamp(f.time,true)]}/>}
    {tab==='positions' && <Records rows={positions} headers={[t('品种','Instrument'),t('方向','Side'),t('数量','Quantity'),t('开仓','Opened'),t('平仓','Closed'),t('已实现盈亏','Realized profit')]}
      cells={p => [p.instrument,direction(p.side),fmt(p.quantity,8),stamp(p.opened),stamp(p.closed),p.realizedPnl ?? '—']}/>}
    {tab==='balances' && <Records rows={balances} headers={[t('币种','Currency'),t('总额','Total'),t('可用','Available'),t('冻结','Locked')]}
      cells={b => [b.currency,fmt(b.total,8),fmt(b.free,8),fmt(b.locked,8)]}/>}
    {tab==='details' && <dl className="pf-details">
      <dt>{t('报告编号','Report ID')}</dt><dd>{report.id}</dd>
      <dt>{t('会话编号','Session ID')}</dt><dd>{report.sessionId}</dd>
      {report.currencies.map((c,i) => <div key={i}>
        <dt>{t('盈亏比','Profit factor')} · {c.currency}</dt><dd>{fmt(c.profitFactor)}</dd>
      </div>)}
      {Object.entries(parameters??{}).map(([key,value]) => <div key={key}><dt>{key}</dt><dd>{String(value)}</dd></div>)}
    </dl>}
  </section>
}

function Records<T extends {instrument:string}|{currency:string}>({rows,headers,cells}: {
  rows:T[], headers:string[], cells:(row:T) => ReactNode[]
}) {
  const {t} = useLang()
  const [search,setSearch] = useState('')
  const [offset,setOffset] = useState(0)
  const size = 10
  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase()
    return q ? rows.filter(row => ('instrument' in row ? row.instrument : row.currency).toLowerCase().includes(q)) : rows
  },[rows,search])
  if (!rows.length) return <span className="muted">{t('暂无记录','No records')}</span>
  return <>
    <label className="pf-search">
      <Search size={16}/>
      <input type="search" placeholder={t('搜索品种','Search symbol')} aria-label={t('搜索品种','Search symbol')}
        value={search} onChange={e => {setSearch(e.target.value); setOffset(0)}}/>
    </label>
    {filtered.length ? <div className="table-wrap">
      <table><thead><tr>{headers.map(label => <th key={label}>{label}</th>)}</tr></thead>
        <tbody>{filtered.slice(offset,offset+size).map((row,i) =>
          <tr key={i}>{cells(row).map((value,j) => <td key={j}>{value}</td>)}</tr>)}
        </tbody>
      </table>
    </div> : <span className="muted">{t('无匹配结果','No matches')}</span>}
    {filtered.length > size && <div className="row">
      <button className="icon-btn" disabled={!offset} onClick={() => setOffset(offset-size)} aria-label={t('上一页','Previous page')}><ChevronLeft size={16}/></button>
      <span className="muted small">{offset+1}–{Math.min(offset+size,filtered.length)} / {filtered.length}</span>
      <button className="icon-btn" disabled={offset+size>=filtered.length} onClick={() => setOffset(offset+size)} aria-label={t('下一页','Next page')}><ChevronRight size={16}/></button>
    </div>}
  </>
}
