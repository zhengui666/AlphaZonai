import {useId, useMemo, useState, type PointerEvent} from 'react'
import type {Report} from '../../src/performance.ts'
import {Back, Details, Empty, Fields, Icon, Metrics, Notice, fmt, link, pct, stamp, useApi, useLang, useMobile, type PageProps} from './shared.tsx'
import {curveGeometry} from './PerformanceCurve.ts'
import {ReviewPage, Mode, SnapshotLabel, matchReport, type ReviewIndex, type Summary} from './review-pages.tsx'
import './performance.css'

type Currency = Report['currencies'][number]
const tone = (v:string) => Number(v) > 0 ? 'success' : Number(v) < 0 ? 'error' : ''

function Curve({curve,currency}:Currency) {
  const {t} = useLang()
  const graph = useMemo(() => curveGeometry(curve), [curve])
  const [focus,setFocus] = useState<number>()
  const gradient = useId()
  if (!graph) return <Notice>{t('暂无已实现盈亏曲线','No realized P&L history')}</Notice>
  const {points,min,max,x,y,path,nearest} = graph
  const last = points.length-1, i = focus ?? last
  const selected = points[i]
  const axis = (v:number) => Math.abs(v) > 999999 || (v && Math.abs(v) < .0001) ? v.toExponential(2) : fmt(v,5)
  const scrub = (e:PointerEvent<HTMLDivElement>) => {
    const rect = e.currentTarget.getBoundingClientRect()
    setFocus(nearest((e.clientX-rect.left)/rect.width))
  }
  const skip = Math.ceil(last/10)
  const keys:Record<string,number> = {Home:0,End:last,PageUp:i+skip,PageDown:i-skip,ArrowLeft:i-1,ArrowDown:i-1,ArrowRight:i+1,ArrowUp:i+1}
  const cx = x(i)*100+'%', cy = y(i)*100+'%'
  return <div className="pf-curve">
    <div className="row small">
      <span className="muted">{t('已实现盈亏','Realized P&L')}</span>
      <strong className="num">{selected.pnl} {currency}</strong>
      <span className="muted">{stamp(selected.time,true)} UTC+8</span>
    </div>
    <div className="pf-plot">
      <div className="pf-axis num" aria-hidden>{min===max ? <span>{axis(min)}</span> :
        [max,(min+max)/2,min].map((value,k) => <span key={k}>{axis(value)}</span>)}</div>
      <div className="pf-track" role="slider" tabIndex={0} aria-valuemin={0} aria-valuemax={last} aria-valuenow={i}
        aria-valuetext={stamp(selected.time,true)+' · '+selected.pnl+' '+currency}
        aria-label={t('已实现盈亏，方向键查看各时间点','Realized P&L, use arrow keys to inspect each point')}
        onPointerDown={e=>{e.currentTarget.setPointerCapture(e.pointerId);scrub(e)}}
        onPointerMove={scrub} onPointerLeave={e=>{if(e.pointerType==='mouse'&&!e.currentTarget.matches(':focus'))setFocus(undefined)}}
        onKeyDown={e=>{if (e.key in keys) {e.preventDefault();setFocus(Math.min(last,Math.max(0,keys[e.key])))}}}>
        <svg width="100%" height="100%" overflow="visible" aria-hidden>
          <defs><linearGradient id={gradient} x1="0" x2="0" y1="0" y2="1">
            <stop offset="0" stopColor="currentColor" stopOpacity=".16"/><stop offset="1" stopColor="currentColor" stopOpacity=".01"/>
          </linearGradient></defs>
          {[0,25,50,75,100].map(at=><line key={at} x2="100%" y1={at+'%'} y2={at+'%'} className="pf-grid"/>)}
          <svg width="100%" height="100%" viewBox="0 0 1000 200" preserveAspectRatio="none" overflow="visible">
            {last>0 && <path d={path+'L1000 200L0 200Z'} fill={'url(#'+gradient+')'}/>}
            <path d={path} fill="none" stroke="currentColor" strokeWidth="2" strokeLinejoin="round" vectorEffect="non-scaling-stroke"/>
          </svg>
          <line x1={cx} x2={cx} y2="100%" stroke="currentColor" opacity=".65" strokeDasharray="3 3"/>
          <circle cx={cx} cy={cy} r="5" fill="currentColor" stroke="white" strokeWidth="2"/>
        </svg>
      </div>
      <div className="pf-between small muted"><span>{stamp(points[0].time)}</span>{last>0 && <span>{stamp(points[last].time)}</span>}</div>
    </div>
  </div>
}

function Pnl({currencies}:{currencies:Currency[]}) {
  const {t} = useLang()
  const [index,setIndex] = useState(0)
  const c = currencies[index]
  if (!c) return <Notice>{t('这份快照没有分币种盈亏数据。','No P&L by currency in this snapshot.')}</Notice>
  return <section className="panel stack">
    <div className="pf-between">
      <div>
        <p className="muted small">{t('已实现盈亏','Realized P&L')} · {c.currency}</p>
        <strong className={'num pf-total '+tone(c.realizedPnl)}>{c.realizedPnl}</strong>
      </div>
      {currencies.length>1 && <select aria-label={t('币种','Currency')} value={index} onChange={e=>setIndex(Number(e.target.value))}>
        {currencies.map((v,i)=><option key={i} value={i}>{v.currency}</option>)}
      </select>}
    </div>
    <Metrics items={[[t('最大回撤','Max drawdown'),c.maxDrawdown],[t('手续费','Fees'),c.fees],
      [t('平仓笔数','Closed positions'),c.closedCount],[t('胜率','Win rate'),pct(c.winRate)],[t('盈利因子','Profit factor'),fmt(c.profitFactor)]]}/>
    <Curve key={index} {...c}/>
  </section>
}

function Ledger({report:r}:{report:Report}) {
  const {t} = useLang()
  const labels:Record<string,string> = {LONG:t('多头','Long'),SHORT:t('空头','Short'),BUY:t('买入','Buy'),SELL:t('卖出','Sell'),FLAT:t('已平仓','Flat')}
  function extra(i:number) {
    if (tab===0) {
      const p=r.positions[i]
      return {[t('持仓 ID','Position ID')]:p.id,[t('最大持仓量','Peak quantity')]:p.peakQuantity,[t('开仓成交 ID','Opening trade ID')]:p.openingTradeId,[t('成交 ID','Trade IDs')]:p.tradeIds}
    }
    const f=r.fills[i]
    return {[t('流动性','Liquidity')]:f.liquidity,[t('订单 ID','Order ID')]:f.orderId,[t('成交 ID','Trade ID')]:f.tradeId,[t('持仓 ID','Position ID')]:f.positionId}
  }
  const tables = [
    {title:t('持仓','Positions'),items:r.positions,
      columns:[t('合约','Instrument'),t('方向','Side'),t('数量','Quantity'),t('已实现盈亏','Realized P&L'),t('开仓','Opened'),t('平仓','Closed')],
      row:(i:number)=>{const p=r.positions[i];return [p.instrument,labels[p.side]??p.side,p.quantity,p.realizedPnl,stamp(p.opened,true),p.closed?stamp(p.closed,true):t('未平仓','Open')]}},
    {title:t('成交','Fills'),items:r.fills,
      columns:[t('合约','Instrument'),t('方向','Side'),t('数量','Quantity'),t('成交价','Fill price'),t('手续费','Commission'),t('时间','Time')],
      row:(i:number)=>{const f=r.fills[i];return [f.instrument,labels[f.side]??f.side,f.quantity,f.price+' '+f.currency,f.commission,stamp(f.time,true)]}},
    {title:t('余额','Balances'),items:r.balances,
      columns:[t('币种','Currency'),t('总计','Total'),t('可用','Free'),t('冻结','Locked')],
      row:(i:number)=>{const b=r.balances[i];return [b.currency,b.total,b.free,b.locked]}},
  ]
  const [tab,setTab] = useState(Math.max(0,tables.findIndex(a=>a.items.length)))
  const [page,setPage] = useState(0)
  const {columns,items,row} = tables[tab]
  const count = 25, start = page*count, pages = Math.ceil(items.length/count)
  return <section className="stack">
    <div className="tabs">{tables.map(({title,items},i)=>
      <button key={i} className={tab===i?'active':''} aria-pressed={tab===i} onClick={()=>{setTab(i);setPage(0)}}>{title} {items.length}</button>)}</div>
    {!items.length ? <Notice>{t('暂无记录','No entries')}</Notice> :
      <div className="scroll"><table className="pf-ledger" aria-label={tables[tab].title}>
        <thead><tr>{columns.map(c=><th key={c}>{c}</th>)}{tab!==2 && <th>{t('明细','Details')}</th>}</tr></thead>
        <tbody>{items.slice(start,start+count).map((_,k)=><tr key={tab+'-'+(k+start)}>
          {row(k+start).map((value,j)=><td key={j} data-label={columns[j]}>{value??'—'}</td>)}
          {tab!==2 && <td className="pf-more"><Details title={t('明细','Details')}><Fields value={extra(k+start)}/></Details></td>}
        </tr>)}</tbody>
      </table></div>}
    {pages>1 && <div className="row pf-paging">
      <button disabled={!page} onClick={()=>setPage(page-1)} aria-label={t('上一页','Previous page')}><Icon name="left"/></button>
      <span className="num">{page+1} / {pages}</span>
      <button disabled={page+1===pages} onClick={()=>setPage(page+1)} aria-label={t('下一页','Next page')}><Icon name="chevron"/></button>
    </div>}
  </section>
}

function Snapshot({id,history}:{id:string;history?:ReviewIndex}) {
  const {t} = useLang()
  const {data:r,error,reload} = useApi<Report>('/api/performance/'+encodeURIComponent(id))
  if (r && !r.id) return <Notice>{t('未找到该快照','Snapshot not found')}</Notice>
  if (!r) return error ? <Notice error={error} retry={reload}/> : <Notice loading/>
  const related = history?.reviews.filter(item=>item.reportIds.includes(id)).length
  return <div className="stack">
    <div className="pf-between">
      <div className="pf-title">
        <div className="row small muted"><Mode value={r.mode}/>{r.accountId}</div>
        <h2>{r.strategyId}</h2>
        <div className="muted small">{r.coverageStart?stamp(r.coverageStart,true)+' – ':t('截至 ','As of ')}{stamp(r.asOf,true)} UTC+8</div>
      </div>
      <div className="row">
        {!!related && <a className="button" href={link('reviews')+'?report='+id}>{t('相关复盘','Reviews')} {related}</a>}
        {history?.writable && <a className="button primary" href={link('reviews','new')+'?report='+id}><Icon name="review"/>{t('复盘此快照','Review snapshot')}</a>}
      </div>
    </div>
    <Pnl currencies={r.currencies}/>
    <Ledger report={r}/>
    <Details title={t('会话与策略参数','Session and strategy parameters')}>
      <Metrics items={[[t('快照 ID','Snapshot ID'),id],[t('会话 ID','Session ID'),r.sessionId]]}/>
      {r.parameters && <Fields value={r.parameters}/>}
    </Details>
  </div>
}

export default function Performance({parts,query}:PageProps) {
  const {t} = useLang()
  const mobile = useMobile()
  const [section,id] = parts
  const [search,setSearch] = useState('')
  const mode = query.get('mode')
  const reports = useApi<{reports:Summary[]}>('/api/performance')
  const history = useApi<ReviewIndex>('/api/performance/reviews',data=>
    data.reviews.some(r=>!['completed','failed','blocked'].includes(r.status)) ? 4000 :
      data.reviews.some(r=>r.status==='blocked') ? 15000 : 0)
  if (section==='reviews') return <ReviewPage parts={parts} query={query} reports={reports} history={history}/>
  const list = reports.data?.reports.filter(r=>(!mode||mode===r.mode) && matchReport(r,search)) ?? []
  const active = id || (!mobile ? list[0]?.id : undefined)
  const index = link('performance')
  const title = t('交易绩效','Performance')
  const heading = <div className="page-head">
    <h1>{title}</h1>
    <a href={link('reviews')} className="button"><Icon name="review"/>{t('复盘','Reviews')}</a>
  </div>
  if (!id && !reports.data?.reports.length) return <div className="page">
    {heading}
    {reports.error ? <Notice error={reports.error} retry={reports.reload}/> : !reports.data ? <Notice loading/> :
      <Empty icon="performance" title={t('暂无绩效快照','No performance snapshots yet')}>
        {t('NautilusTrader 上报快照后，可在这里分币种查看模拟和实盘的盈亏、手续费与成交。','Once NautilusTrader reports a snapshot, review paper and live P&L, fees and fills here by currency.')}
      </Empty>}
  </div>
  return <div className="split">
    {(!mobile||!id) && <aside className="rail">
      {heading}
      <div className="pf-filters">
        <input type="search" placeholder={t('策略、账户或日期','Strategy, account or date')} aria-label={t('搜索快照','Search snapshots')} value={search} onChange={e=>setSearch(e.target.value)}/>
        <div className="tabs">{['','paper','live'].map((v,i)=>
          <a key={v} aria-current={(mode||'')===v?'page':undefined} className={(mode||'')===v?'active':''} href={index+(v?'?mode='+v:'')}>{[t('全部','All'),t('模拟','Paper'),t('实盘','Live')][i]}</a>)}</div>
      </div>
      {reports.error ? <Notice error={reports.error} retry={reports.reload}/> : !reports.data ? <Notice loading/> :
        !list.length ? <Notice>{t('没有匹配的快照','No matching snapshots')}</Notice> :
          list.map(r=><a key={r.id} href={link('performance',r.id)+(mode?'?mode='+encodeURIComponent(mode):'')} className={'item'+(active===r.id?' active':'')} aria-current={active===r.id?'page':undefined}>
            <SnapshotLabel report={r}/>
          </a>)}
    </aside>}
    {active && <section className="page stack">
      {mobile && <><Back href={index+(mode?'?mode='+encodeURIComponent(mode):'')}>{title}</Back><h1>{t('绩效快照','Snapshot')}</h1></>}
      {history.error && <Notice error={history.error} retry={history.reload}/>}
      <Snapshot key={active} id={active} history={history.data}/>
    </section>}
  </div>
}
