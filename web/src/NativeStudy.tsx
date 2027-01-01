import {useMemo, useState, type ReactNode} from 'react'
import {ArrowUpRight, ChartNoAxesCombined, ChevronDown, Copy, Download, GitBranch, Sparkles} from 'lucide-react'
import type {StudyRecord, StudySummary} from '../../src/studies'
import type {basisSummary} from '../../src/study-basis'
import type {Comparison} from '../../src/comparison'
import type {StudyReceipt} from '../../src/strategy'
import {signalsOnly, holdoutGroups} from '../../src/windows'
import {ProfitChart} from './Performance'
import {accountCurve, pollStudy, hasRunning, dates, replayLabel, validAccount, planningStopped} from './BacktestsData'
import {signalFields, signalValue} from './ideas'
import {errorText, fmt, link, pct, short, stamp, type PageProps} from './client'
import {BlockedCall, Feedback, PageTitle, StudyStatus, useLang, useResource, useTranslation} from './shared'
import './backtests.css'

type Index = Map<string, StudySummary>
type Detail = StudyRecord & {usage?:Usage[];basisSummary?:ReturnType<typeof basisSummary>;holdoutBasis?:ReturnType<typeof basisSummary>}
type Sessions = NonNullable<StudyReceipt['metrics']['study']['sessions']>
type Stat = [string, string, string?]

function signed(value: number | null, unit: 'amount' | 'percent') {
  if (value == null || !Number.isFinite(value)) return '—'
  return (value > 0 ? '+' : '') + (unit === 'percent' ? pct(value, 3) : fmt(value, 2))
}

function tone(value: number | null) {
  return !value ? '' : value > 0 ? 'study-positive' : 'study-negative'
}

function Fold({title, children, onOpen}: {title: string; children: ReactNode; onOpen?: () => void}) {
  return <details className="panel study-fold" onToggle={e => { if (e.currentTarget.open) onOpen?.() }}>
    <summary>{title}<ChevronDown aria-hidden size={17}/></summary>
    <div className="stack">{children}</div>
  </details>
}

function Source({source}: {source: string}) {
  const {t} = useLang()
  const [python, setPython] = useState<typeof import('./python')>()
  const [copied, setCopied] = useState<boolean>()
  const code = useMemo(() => python?.highlightPython(source), [python, source])
  const title = t('源代码', 'Source code')
  function load() {
    if (!python) import('./python').then(setPython).catch(() => { /* Keep the plain text. */ })
  }
  async function copy() {
    try { await navigator.clipboard.writeText(source); setCopied(true) }
    catch { setCopied(false) }
  }
  return <Fold title={title} onOpen={load}>
    <div className="split small muted">Python
      <button className="btn compact" type="button" onClick={copy} onBlur={() => setCopied(undefined)} aria-live="polite">
        <Copy aria-hidden/>{copied === undefined ? t('复制', 'Copy') : copied ? t('已复制', 'Copied') : t('请手动复制', 'Copy manually')}
      </button>
    </div>
    <pre className="study-source hljs" tabIndex={0} aria-label={title}>
      {code ? <>
        <span aria-hidden="true">{code.lines}</span>
        <code className="language-python" dangerouslySetInnerHTML={{__html: code.html}}/>
      </> : <code>{source}</code>}
    </pre>
  </Fold>
}

function Stats({items}: {items: Stat[]}) {
  return <dl className="study-stats">
    {items.map(([label, value, accent]) => <div key={label}>
      <dt className="small muted">{label}</dt>
      <dd className={accent}>{value}</dd>
    </div>)}
  </dl>
}

function Parameters({config}: {config: StudyRecord['config']}) {
  const {t, lang} = useLang()
  if (!Object.keys(config).length) return null
  const stats: Stat[] = []
  const extra = {...config}
  for (const {key,label} of signalFields(lang)) {
    const value = config[key]
    if (typeof value==='number') stats.push([label,signalValue(key,value,lang)])
    else if (key==='top' && value===null) stats.push([label,t('不限','Unlimited')])
    else continue
    delete extra[key]
  }
  return <>
    <h3>{t('信号参数','Signal settings')}</h3>
    {!!stats.length && <Stats items={stats}/>}
    {!!Object.keys(extra).length && <CustomSettings data={extra}/>}
  </>
}

function CustomSettings({data,nested=false}: {data: object; nested?: boolean}) {
  const {t} = useLang()
  const [open,setOpen] = useState(!nested)
  function show(value: unknown): ReactNode {
    if (typeof value==='boolean') return value ? t('是','Yes') : t('否','No')
    if (value && typeof value==='object') return <CustomSettings data={value} nested/>
    return String(value) || '""'
  }
  const rows = open && <dl className="study-params">
    {Object.entries(data).map(([key,value]) => <div key={key}>
      <dt>{Array.isArray(data) ? '#'+(Number(key)+1) : key}</dt><dd>{show(value)}</dd>
    </div>)}
  </dl>
  if (!nested) return rows
  const count = Object.keys(data).length
  if (!count) return Array.isArray(data) ? t('空列表','Empty list') : t('空对象','Empty object')
  return <details onToggle={e=>setOpen(e.currentTarget.open)}>
    <summary>{count} {t('项',count===1?'item':'items')}</summary>
    {rows}
  </details>
}

function AccountChart({sessions}: {sessions: Sessions}) {
  const {t} = useLang()
  const labels = {
    balance:t('收盘余额','Closing balance'),
    return:t('累计收益率','Cumulative return'),
    drawdown:t('回撤','Drawdown'),
  }
  const [metric,setMetric] = useState<keyof typeof labels>('balance')
  const daily = sessions.daily
  if (!daily || daily.length !== sessions.sessions) return null
  const curve = accountCurve(daily,metric)
  if (!curve.length) return null
  const unit = metric === 'balance' ? 'USD' : '%'
  return <section className="panel stack">
    <div className="split">
      <h2>{t('账户走势','Account history')} · {unit}</h2>
      <div className="row">{(['balance','return','drawdown'] as const).map(key =>
        <button disabled={key!=='balance'&&daily[0]?.cumulativeReturn==null} key={key} className={'btn compact'+(metric===key?' primary':'')} aria-pressed={metric===key}
          onClick={() => setMetric(key)}>{labels[key]}</button>)}</div>
    </div>
    <ProfitChart key={metric} curve={curve} title={labels[metric]} unit={unit}/>
  </section>
}

function Monthly({items}: {items: NonNullable<Sessions['monthly']>}) {
  const {t} = useLang()
  const peak = items.reduce((max, row) => Math.max(max, Math.abs(row.returnPct)), 0) || 1
  return <section className="panel study-monthly">
    <h2>{t('每月表现', 'Monthly results')}</h2>
    <div className="table-wrap">
      <table>
        <thead><tr>
          <th>{t('月份', 'Month')}</th><th>{t('收益率', 'Return')}</th>
          <th>{t('净收益', 'Net gain')} · USD</th><th>{t('交易日', 'Market days')}</th>
        </tr></thead>
        <tbody>{items.map(row => {
          const width = Math.abs(row.returnPct) / peak * 99
          return <tr key={row.month}>
            <td>{row.month}</td>
            <td className={tone(row.returnPct)}>
              <div className="study-bar">
                <svg viewBox="0 0 200 16" preserveAspectRatio="none" aria-hidden>
                  <path d="M100 0v16" stroke="var(--muted)" strokeWidth=".8"/>
                  <rect x={row.returnPct < 0 ? 100 - width : 100} y="3" height="10" width={width} rx="2" fill="currentColor"/>
                </svg>
                {signed(row.returnPct, 'percent')}
              </div>
            </td>
            <td>{fmt(row.netPnl, 2)}</td><td>{fmt(row.sessions)}</td>
          </tr>
        })}</tbody>
      </table>
    </div>
  </section>
}

function pair(left:unknown,right:unknown) {
  return fmt(left)+' / '+fmt(right)
}

function PairedObservation({report:p}:{report:Record<string,unknown>}) {
  const {t}=useLang()
  const selectionOnly=p.mark==='selectionOnly'
  const exclusive:Stat[]=selectionOnly?[]:[
    [t('仅基准，可定价 / 入选','Baseline only, priced / active'),pair(p.baselineOnlyPriced,p.baselineOnly)],
    [t('仅候选，可定价 / 入选','Candidate only, priced / active'),pair(p.candidateOnlyPriced,p.candidateOnly)],
  ]
  return <section className="panel stack">
    <h2>{t('同刻配对观察','Paired observation')} · {selectionOnly?t('入选覆盖','Selection coverage'):
      p.mark==='bidToAsk'?t('买一到卖一','Bid to ask'):t('卖一到买一','Ask to bid')}</h2>
    {selectionOnly ? <>
      <div className="small muted">{t('信用价差的两腿方向相反，此处只比较入选情况，未计联合报价收益。',
        'Credit spreads have opposing legs. Only selections are compared. No joint return is available.')}</div>
      <Stats items={[[t('共同入选','Both active'),fmt(p.both)],
        [t('仅基准 / 仅候选','Baseline only / candidate only'),pair(p.baselineOnly,p.candidateOnly)]]}/>
    </> : <>
    <div className="small muted">{t('候选减基准。各自入选的标的等权，整篮报价齐全才计价。此处比较报价回报，未计成交与费用。',
      'Candidate minus baseline. Each basket uses equal weights and requires all quotes. Returns exclude fills and fees.')}</div>
    <Stats items={[
      [t('机会等权差','Mean Δ per opportunity')+' · bp',fmt(p.meanDeltaBp)],
      [t('日等权差','Mean Δ per priced day')+' · bp',fmt(p.meanDailyDeltaBp)],
      [t('双方可定价 / 共同入选','Priced pairs / both active'),pair(p.pairedPriced,p.both)],
      [t('配对均值，基准 / 候选','Paired means, baseline / candidate')+' · bp',pair(p.pairedBaselineMeanBp,p.pairedCandidateMeanBp)],
      [t('仅基准均值','Baseline-only mean')+' · bp',fmt(p.baselineOnlyMeanBp)],
      [t('仅候选均值','Candidate-only mean')+' · bp',fmt(p.candidateOnlyMeanBp)],
    ]}/>
    </>}
    <details>
      <summary>{t('行动覆盖与逐日差异','Decision coverage and daily differences')}</summary>
      <Stats items={[
        [t('决策时点 / 无报价','Decisions / no quotes'),pair(p.decisions,p.noQuotes)],
        ...exclusive,
        [t('双方均空','Neither active'),fmt(p.neither)],
        [t('同名单 / 同顺序','Same picks / same order'),pair(p.samePicks,p.sameOrder)],
        [t('同权重 / 双方有权重','Same weights / both sized'),pair(p.sameWeights,p.bothSized)],
        [t('边界并列，基准 / 候选','Cutoff ties, baseline / candidate'),pair(p.baselineTies,p.candidateTies)],
      ]}/>
      {Array.isArray(p.daily) && <div className="table-wrap"><table>
        <thead><tr><th>{t('日期','Date')}</th><th>{t('共同入选','Both active')}</th><th>{t('仅基准','Baseline only')}</th>
          <th>{t('仅候选','Candidate only')}</th>{!selectionOnly&&<><th>{t('配对计价','Priced pairs')}</th><th>{t('平均差','Mean Δ')} · bp</th></>}</tr></thead>
        <tbody>{p.daily.map(d=><tr key={d.date}><td>{d.date}</td><td>{fmt(d.both)}</td><td>{fmt(d.baselineOnly)}</td>
          <td>{fmt(d.candidateOnly)}</td>{!selectionOnly&&<><td>{fmt(d.pairedPriced)}</td><td>{fmt(d.meanDeltaBp)}</td></>}</tr>)}</tbody>
      </table></div>}
    </details>
  </section>
}

function Results({receipt, execute, environment}: {receipt: StudyReceipt; execute?: boolean; environment?:StudyRecord['environment']}) {
  const {t} = useLang()
  const {metrics} = receipt
  const {factor, rank, costs, sessions, coverage} = metrics.study
  const paired=factor.pairedObservation as Record<string,unknown>|undefined
  const valid = validAccount(sessions)
  const benchmark = sessions?.performanceBenchmark
  const gain = sessions?.netPnl == null ? null : Number(sessions.netPnl)
  const average = (rank.bidToAsk??rank.askToBid).selectedMean
  const observation = environment && signalsOnly(environment)
  const selectionOnly=paired?.mark==='selectionOnly'||rank.scope==='selection_only'
  const quotes: Stat[] = observation || selectionOnly ? [[t('发出信号','Signals'),fmt(factor.selected)]] : [
    [t('买入报价至卖出报价 Rank IC','Ask-to-bid Rank IC'), fmt(rank.askToBid.rankIC)],
    [t('评分样本','Scored observations'), fmt(rank.scored)],
    [rank.bidToAsk?t('买一至卖一平均回报','Avg. bid-to-ask return'):
      rank.scope==='individual_long_leg_marks_only'?t('按买入单腿计的平均回报','Avg. individual long-leg return'):
      t('卖一至买一平均回报','Avg. ask-to-bid return'), signed(average, 'percent'), tone(average)],
    [t('发出信号', 'Signals'), fmt(factor.selected)],
    [t('报价完整的信号', 'Priced signals'), fmt(rank.selectedMeasured)],
  ]
  if (!observation && !selectionOnly && rank.bidToAsk) quotes.splice(1, 0, [t('卖出报价至买入报价 Rank IC','Bid-to-ask Rank IC'), fmt(rank.bidToAsk.rankIC)])
  const stats: Stat[] = [
    [t('检查次数', 'Checks'), fmt(factor.decisions)],
    [t('入选边界并列', 'Cutoff ties'), fmt(factor.ties)],
    [t('样本不足', 'Too few stocks'), fmt(factor.insufficient)],
  ]
  if (coverage && !observation) {
    stats.push([t('有报价日 / 计划日','Quoted / scheduled days'),fmt(coverage.quotedDays)+' / '+fmt(coverage.scheduled)],
      [t('有报价 / 分配标的日','Observed / assigned instrument-days'),fmt(coverage.observed)+' / '+fmt(coverage.assigned)])
  }
  return <>
    {paired && <PairedObservation report={paired}/>}
    {sessions && valid ? <>
      <section className="panel stack">
        <h2>{t('账户回测', 'Account backtest')}</h2>
        <Stats items={[
          [t('总收益率', 'Total return'), signed(sessions?.totalReturn ?? null, 'percent'), tone(gain)],
          [t('年化夏普比率', 'Annualized Sharpe'), fmt(sessions.annualizedSharpe, 2)],
          [t('最大回撤', 'Maximum drawdown'), pct(sessions.maxDrawdown, 3)],
          [t('基准区间收益率', 'Benchmark period return') + (benchmark ? ' · ' + benchmark.name : ''), signed(benchmark?.totalReturn ?? null, 'percent')],
          [t('超额收益率', 'Excess return'), signed(benchmark?.excessReturn ?? null, 'percent'), tone(benchmark?.excessReturn ?? null)],
          [t('净收益', 'Net gain') + ' · USD', signed(gain, 'amount'), tone(gain)],
          [t('期末余额', 'Final balance') + ' · USD', fmt(sessions.latestBalance, 2)],
        ]}/>
      </section>
      <AccountChart sessions={sessions}/>
      {sessions.stability&&<section className="panel stack">
        <h3>{t('分段表现','Chronological blocks')} · USD</h3>
        {sessions.stability.blocks.map(b=><div key={b.first}>{b.first} – {b.last} · {t('成交天数','Active days')} {b.activeDays} · {t('净损益','Net P&L')} {fmt(b.netPnl,2)}</div>)}
        <div>{t('剔除最佳单日后的净损益','Net P&L excluding best day')} {fmt(sessions.stability.netExBestDay,2)}</div>
      </section>}
      {costs?.pnl && <section className="panel stack">
        <h2>{t('损益归因','P&L attribution')} · USD</h2>
        <Stats items={[
          [t('报价侧损益','Quote-side P&L'),fmt(costs.pnl.quoteSidePnl)],
          [t('点差成本（统计）','Spread cost (reference)'),fmt(costs.pnl.spreadCost)],
          [t('成交与报价差成本','Fill vs. quote cost'),fmt(costs.pnl.fillVsQuoteCost)],
          [t('舍入成本','Rounding cost'),fmt(costs.pnl.roundingCost)],
          [t('佣金前损益','Before commission'),fmt(costs.pnl.beforeFees)],
          [t('佣金','Commission'),fmt(costs.pnl.commission)],
        ]}/>
      </section>}
      {!!sessions.monthly?.length && <Monthly items={sessions.monthly}/>}
      <Fold title={t('账户明细', 'Account details')}>
        <Stats items={[
          [t('期初余额', 'Initial balance') + ' · USD', fmt(sessions.openingBalance, 2)],
          [t('交易日', 'Market days'), fmt(sessions.sessions)],
          [t('无成交日', 'Idle days'), fmt(sessions.zeroTradeDays)],
          [t('成交订单', 'Filled orders'), fmt(metrics.filledOrders)],
          [t('佣金', 'Commission') + ' · USD', fmt(costs?.commission, 2)],
          [t('平均日收益率', 'Avg. daily return'), pct(sessions.mean, 3)],
        ]}/>
      </Fold>
    </> : (execute || sessions) && <div className="panel row" role="status">
      <span className="badge warn">{t('账户数据不完整', 'Incomplete account data')}</span>
      {!!sessions?.invalidSessions.length && <span>{t('异常天数', 'Invalid days')} · {sessions.invalidSessions.length}</span>}
    </div>}
    {valid ? <Fold title={t('信号表现', 'Signal results')}><Stats items={[...quotes, ...stats]}/></Fold>
      : <section className="panel stack"><h2>{paired?t('候选信号表现','Candidate signal results'):t('信号表现', 'Signal results')}</h2><Stats items={quotes}/><Stats items={stats}/></section>}
  </>
}

function Difference({value:c}:{value:Comparison}) {
  const {t}=useLang()
  const {risk:r,pickCoverage:p,fillOverlap:f}=c
  const buys=f?.equityBuys
  const field={
    clockCount:t('有效时点数','Valid clock count'),utcDays:t('UTC 日数','UTC day count'),
    firstAtNs:t('首个时点','First clock'),lastAtNs:t('最后时点','Last clock'),
    firstHorizonNs:t('首个观察间隔','First horizon'),pricedPairs:t('计价证券时点数','Priced pairs'),
  }
  const sample=(s:Comparison['askToBidSample'])=>s?.status==='different'
    ? t('样本有差异','Sample differs')+' · '+s.differences.map(key=>field[key]).join(' / ')
    : t('未确认同样本','Sample alignment unknown')
  const stats:Stat[]=[
    [t('买入报价至卖出报价 IC 差','Ask-to-bid IC Δ'),fmt(c.rankICDelta)],
    [t('评分样本变化','Scored observations Δ'),fmt(c.scoredDelta)],
  ]
  if(c.bidToAskICDelta!=null) stats.splice(1,0,[t('卖出报价至买入报价 IC 差','Bid-to-ask IC Δ'),fmt(c.bidToAskICDelta)])
  if(c.commonDecisions) stats.push([t('同刻同选 / 至少一方选股','Same picks / active paired decisions'),c.samePicks+' / '+c.commonDecisions])
  if(c.mode==='account') stats.unshift(
    [t('净收益差','Net gain Δ')+' · USD',fmt(c.netDelta,2),tone(Number(c.netDelta))],
    [t('日均差','Mean daily Δ')+' · bp',fmt(c.meanDeltaBp,3),tone(c.meanDeltaBp)],
    [t('配对天数','Paired days'),fmt(c.daily.length)],
    [t('报价侧损益差','Quote-side P&L Δ')+' · USD',fmt(c.quoteSidePnlDelta)],
    [t('点差成本变化','Spread cost Δ')+' · USD',fmt(c.spreadCostDelta)],
    [t('佣金变化','Commission Δ')+' · USD',fmt(c.commissionDelta)],
  )
  return <div className="stack">
    <span className="small muted">{t('本次减基线，成本差为正表示成本增加','Current minus baseline. A positive cost difference means higher costs.')}</span>
    <Stats items={stats}/>
    {c.rankICDelta!=null && <span className="small muted">{t('买入报价至卖出报价 IC','Ask-to-bid IC')} · {sample(c.askToBidSample)}</span>}
    {c.bidToAskICDelta!=null && <span className="small muted">{t('卖出报价至买入报价 IC','Bid-to-ask IC')} · {sample(c.bidToAskSample)}</span>}
    {c.mode==='account' && <div className="row small muted">
      <span>{t('未配对天数','Excluded days')} · {c.excludedDays}</span>
      <span>{t('最长间隔（天）','Longest gap (days)')} · {fmt(c.maxGapDays)}</span>
      {c.extremeDay && <span>{t('最大绝对日差','Largest absolute daily difference')} · {c.extremeDay.date} · {fmt(c.extremeDay.deltaBp,3)} bp</span>}
    </div>}
    {r && <details>
      <summary>{t('共同亏损日 / 配对日','Shared loss days / paired days')} · {pair(r.bothLossDays,r.pairedDays)}</summary>
      <Stats items={[
        [t('亏损日，基准 / 本次','Loss days, baseline / current'),pair(r.baselineLossDays,r.candidateLossDays)],
        [t('基准亏损日中本次也亏损','Loss overlap on baseline loss days'),pct(r.lossOverlap)],
        [t('最大回撤，基准 / 本次','Max drawdown, baseline / current'),pct(r.baselineMaxDrawdown,3)+' / '+pct(r.candidateMaxDrawdown,3)],
      ]}/>
      <div className="small muted">{t('配对日内的最差日，基准 / 本次','Worst paired days, baseline / current')} · bp</div>
      <div>{t('基准','Baseline')} · {r.baselineWorst.date} · {pair(r.baselineWorst.baselineBp,r.baselineWorst.candidateBp)}</div>
      <div>{t('本次','Current')} · {r.candidateWorst.date} · {pair(r.candidateWorst.baselineBp,r.candidateWorst.candidateBp)}</div>
    </details>}
    {p && <details>
      <summary>{t('选股记录覆盖','Pick record coverage')}</summary>
      <Stats items={[
        [t('双方有选择 / 双方均空','Both active / neither'),pair(p.both,p.neither)],
        [t('仅基准 / 仅本次','Baseline only / current only'),pair(p.baselineOnly,p.candidateOnly)],
        [t('缺记录，基准 / 本次','Missing, baseline / current'),pair(p.missingBaseline,p.missingCandidate)],
        [t('并列，基准 / 本次','Ties, baseline / current'),pair(p.baselineTies,p.candidateTies)],
      ]}/>
    </details>}
    {f && <details>
      <summary>{t('逐笔成交一致','Identical fills')} · {f.identical==null?'—':f.identical?t('是','Yes'):t('否','No')}</summary>
      <span className="small muted">{t('仅统计有成交的订单，按同标的、同方向、同纳秒汇总。','Filled orders only, grouped by instrument, side and nanosecond.')}</span>
      <div className="table-wrap"><table>
        <thead><tr><th>{t('分组依据','Grouped by')}</th><th>{t('基准','Baseline')}</th><th>{t('本次','Current')}</th>
          <th>{t('共同组','Shared')}</th><th>{t('数量相同','Same quantity')}</th></tr></thead>
        <tbody>{[f.bySubmission,f.byFill].map((g,i)=><tr key={i}>
          <td>{i?t('成交时间','Fill time'):t('提交时间','Submission time')}</td>
          <td>{fmt(g?.baselineGroups)}</td><td>{fmt(g?.candidateGroups)}</td><td>{fmt(g?.bothGroups)}</td><td>{fmt(g?.sameQuantity)}</td>
        </tr>)}</tbody>
      </table></div>
      {buys && <Stats items={[
        [t('股票买入提交组，基准 / 本次','Filled equity buy groups, baseline / current'),pair(buys.baseline.groups,buys.candidate.groups)],
        [t('累计买入额，基准 / 本次','Buy turnover, baseline / current')+' · USD',pair(buys.baseline.totalUsd,buys.candidate.totalUsd)],
        [t('同股同刻提交买入额，基准 / 本次','Shared buy turnover, baseline / current')+' ('+buys.sharedGroups+') · USD',pair(buys.baseline.sharedUsd,buys.candidate.sharedUsd)],
      ]}/>}
    </details>}
    {!!c.daily.length && <ProfitChart curve={c.daily.map(d=>({time:d.date,pnl:String(d.deltaBp)}))}
      title={t('逐日收益差','Daily return difference')} unit="bp"/>}
  </div>
}

function Compare({study,index,initial}:{study:StudyRecord;index:Index;initial?:string|null}) {
  const {t}=useLang()
  const [choice,select]=useState(initial ?? '')
  const options=[...index.values()].filter(s=>s.action==='replay' && !s.pairedObservation && s.id!==study.id && s.target===study.target &&
    s.execute===study.execute && s.start===study.start && s.end===study.end)
  const base=options.find(s=>s.id===choice)
  const result=useResource<{comparison:Comparison;environmentKnown:boolean;sameConfig:boolean}>(
    base?.status==='completed' ? '/api/compare/'+base.id+'/'+study.id : null)
  if(!options.length) return null
  return <section className="panel stack">
    <label className="field">{t('同窗对照','Same-window comparison')} · {options.length+1} {t('次尝试','attempts')}
      <select value={choice} onChange={e=>select(e.target.value)}>
        <option value="">{t('选择基线回测','Select a baseline')}</option>
        {options.map(s=><option key={s.id} value={s.id} title={s.id}>
          {s.factors?.map(k=>index.get(k)?.title ?? short(k)).join(' + ')} · {short(s.id)}
          {s.retrospective && t(' · 回顾性',' · Retrospective')}
        </option>)}
      </select>
    </label>
    {base && <div className="row"><a href={link('backtests',base.id)}>{t('基线','Baseline')} · {short(base.id)} ↗</a><StudyStatus status={base.status}/></div>}
    <Feedback {...result} retry={result.reload}/>
    {result.data && <>
      {!result.data.environmentKnown && <span className="small muted">{t('缺少历史环境版本，无法确认底层数据一致','Environment revision unknown. Underlying data may differ.')}</span>}
      {!result.data.sameConfig && <span className="small muted">{t('信号参数不同，差异可能来自多个变量','Signal settings differ. Multiple variables may have changed.')}</span>}
      <Difference key={choice} value={result.data.comparison}/>
    </>}
  </section>
}

type Usage={connection?:string;hits:number;measured:number;measuredInputTokens:number;recorded:number;timed:number;purpose:string;model:string;attempts:number;durationMs:number;totalTokens:number;inputTokens:number;cachedInputTokens:number;missing:number;pending:number}
function UsageRows({rows}:{rows:Usage[]}) {
  const {t}=useLang()
  const inputs=rows.reduce((s,r)=>s+r.measuredInputTokens,0), cached=rows.reduce((s,r)=>s+r.cachedInputTokens,0)
  const measured=rows.reduce((s,r)=>s+r.measured,0), attempts=rows.reduce((s,r)=>s+r.attempts,0)
  return <Fold title={t('整个任务的模型用量','Whole-task model usage')}>
    {inputs>0&&<p>{t('已测输入的缓存命中率','Measured cache share')} {pct(cached/inputs)} · {t('未缓存','Uncached')} {fmt(inputs-cached)} tokens · {t('已测请求','Measured attempts')} {measured}/{attempts}</p>}
    {rows.map(r=><div key={r.connection+'/'+r.purpose+'/'+r.model} className="split">
      <div>{r.purpose} · {r.model}{r.connection&&' · '+r.connection}<div className="small muted">
        {t('尝试','Attempts')} {r.attempts} · {r.timed===0 ? '—' : fmt(r.durationMs/1000,1)+' s'}
        {r.timed!=null && r.timed<r.attempts && ' ('+r.timed+'/'+r.attempts+')'}
        {r.missing>0 && ' · '+t('缺失','Missing')+' '+r.missing}
        {r.pending>0 && ' · '+t('运行中','Pending')+' '+r.pending}
      </div></div>
      <div>{r.recorded===0 ? '—' : fmt(r.totalTokens)} tokens
        {r.recorded!=null && r.recorded<r.attempts && ' ('+r.recorded+'/'+r.attempts+')'}
        <div className="small muted">{t('缓存输入','Cached input')} · {r.measuredInputTokens ? fmt(r.cachedInputTokens)+' / '+fmt(r.measuredInputTokens)+' · '+pct(r.cachedInputTokens/r.measuredInputTokens) : '—'}
          {!!r.measured && <span> · {t('请求命中','Request hits')} {r.hits}/{r.measured}</span>}
        </div>
      </div>
    </div>)}
  </Fold>
}

function Holdout({study,index}:{study:StudyRecord;index:Index}) {
  const {t,lang}=useLang()
  const controls=study.search?.holdoutControls??[]
  const main=study.holdoutReplay
  const selected=main && index.get(main)
  const shortPut=study.environment?.optionStructure==='secured_put'||!!study.holdoutMeasured?.bidToAsk
  const groups=selected ? holdoutGroups(selected.factors??[],selected.rankWeights,controls) : []
  function role(value:string) {
    const [kind,i]=value.split(':')
    if(kind==='equalWeight') return t('等权','Equal weight')
    if(kind==='members') return t('各成员','Members')
    if(kind==='member') return t('成员 ','Member ')+i
    return i ? t('去除成员 ','Omit member ')+i : t('逐个去除','Leave one out')
  }
  return <>
    {!!controls.length && <div className="small muted">
      {t('留出期对照','Holdout controls')} · {controls.map(role).join(' / ')} · {t('相同组共用回放，编号按入选顺序。','Identical groups share a run. Positions follow the selection order.')}
    </div>}
    {main && <div className="table-wrap"><table>
      <thead><tr><th>{t('留出回放','Holdout run')}</th><th>{t('信号与排名权重','Signals and rank weights')}</th>
        <th>{study.execute?t('净额 USD / 成交','Net USD / fills'):shortPut?t('卖出 IC / 有效选股','Sell IC / priced picks'):t('买入 IC / 有效选股','Buy IC / priced picks')}</th>
        <th>{t('状态','Status')}</th><th>{t('主组减对照','Selection minus control')} · {study.execute?t('净额 USD','Net USD'):'Rank IC'}</th></tr></thead>
      <tbody>{[main,...study.holdoutControlIds??[]].map((id,i)=>{
        const run=index.get(id)
        const item=study.holdoutComparisons?.[id]
        const m=i ? item?.measured : study.holdoutMeasured
        const label=i ? (item?.roles??groups[i-1]?.roles)?.map(role).join(' / ') || t('对照','Control') : t('主组','Selection')
        return <tr key={id}>
          <td><a href={link('backtests',id)}>{label} ↗</a><div className="small muted">{short(id)}</div></td>
          <td>{run?.factors?.map((f,j)=><div key={f}><a href={link('research',f)} title={index.get(f)?.title}>
            {short(f)}</a> × {run.rankWeights?.[j]??1}</div>)}</td>
          <td>{study.execute ? fmt(m?.netPnl,2)+' / '+fmt(m?.filledOrders) : fmt((shortPut?m?.bidToAsk:m?.askToBid)?.rankIC)+' / '+fmt(m?.selectedMeasured)}
            {m && study.execute && (m.status!=='reconciled' || !!m.invalidSessions) && <div className="small muted">
              {m.status==='no_fills' && !m.invalidSessions ? t('无成交','No fills') : t('账户未通过核对','Account unresolved')}</div>}</td>
          <td>{run && <StudyStatus status={run.status}/>}</td>
          <td>{item?.error ? errorText(Error(item.error),lang) : item?.comparison ?
            <a href={link('backtests',main)+'?compare='+encodeURIComponent(id)}>
              {study.execute?fmt(item.comparison.netDelta,2):fmt(shortPut?item.comparison.bidToAskICDelta:item.comparison.rankICDelta)} · {t('比较','Compare')} ↗</a> : '—'}</td>
        </tr>
      })}</tbody>
    </table></div>}
  </>
}

function Rounds({study, index}: {study: StudyRecord; index: Index}) {
  const {t} = useLang()
  if(planningStopped(study)) return <section className="panel stack">
    <h2>{t('规划结束，未生成信号','Planning concluded without a signal')}</h2>
    <div className="study-text">{study.plan}</div>
    <a href={link('research',study.rounds![0].factor)}>{t('查看文献综述','View literature synthesis')} ↗</a>
  </section>
  if(study.search)return <section className="panel stack">
    <h2>{t('组合实验','Portfolio experiment')}</h2>
    <p>{study.search.objective}</p>
    {study.search.stability&&<div>{t('每段最少成交天数','Minimum active days per block')} {study.search.stability.minActiveDaysPerBlock} · {t('最少盈利段数','Minimum profitable blocks')} {study.search.stability.minPositiveBlocks}/3</div>}
    {study.search.stability?.beatSinglesBy&&<div>{t('须超过全部单因子','Must beat all singles')} · {study.search.stability.beatSinglesBy}</div>}
    {study.search.stability?.holdoutProfit&&<div>{t('留出期盈利要求','Holdout profit requirement')} · {study.search.stability.holdoutProfit}</div>}
    {study.search.constraints.map((rule,i)=><div key={i}>{rule}</div>)}
    <div className="row">{study.branchIds?.map((id,i)=>{
      const branch=index.get(id)
      return <a key={id} className="btn compact" href={link('research',id)}>
        {t('分支','Branch')} {i+1}{study.search?.rankWeights && ' × '+study.search.rankWeights[i]}
        {branch && (planningStopped(branch)?t(' · 未生成',' · No signal'):<StudyStatus status={branch.status}/>)}
      </a>
    })}</div>
    {study.split && <div>{t('验证开始','Validation from')} {study.split.validationStart} · {t('留出开始','Holdout from')} {study.split.holdoutStart}</div>}
    {study.skippedGroups?.map(({branches},i)=><p key={i}>{t('因子缺失或重复，已跳过组合','Skipped group due to missing or duplicate factors')} {branches.join(' + ')}</p>)}
    {study.validationIds&&<strong>{t('验证组数','Validation groups')} · {study.validationIds.length}</strong>}
    {study.validationIds?.map((id,i)=><a key={id} href={link('backtests',id)}>
      {study.selectedReplay===id?'✓ ':''}{i===0?t('完整组合','Full portfolio'):t('候选或对照','Candidate or control')} · {index.get(id)?.factors?.map(f=>index.get(f)?.title||short(f)).join(' + ')||short(id)}
      {study.validationIssues?.[id]&&<small> · {study.validationIssues[id]}</small>}</a>)}
    {study.diagnosis&&<p>{study.diagnosis}</p>}
    <Holdout study={study} index={index}/>
    {study.verdict&&<p><strong>{t('留出结论','Holdout verdict')} · {
      ({pass:t('符合目标','Pass'),fail:t('未达目标','Fail'),insufficient:t('信息不足','Insufficient')})[study.verdict.outcome]
    }</strong> {study.verdict.reason}</p>}
  </section>
  const rows = study.rounds ?? []
  return <section className="panel">
    <div className="split">
      <h2>{t('研究进度', 'Progress')}</h2>
      <span className="muted">{t('轮次', 'Round')} {rows.length} / {study.generations}</span>
    </div>
    {study.status==='completed' && rows.at(-1)?.selectedFactor && <p className="retained">
      {t('最终保留','Retained signal')} · <a href={link('research',rows.at(-1)!.selectedFactor!)}>
        {index.get(rows.at(-1)!.selectedFactor!)?.title || short(rows.at(-1)!.selectedFactor!)}</a>
    </p>}
    <ol className="study-rounds">
      {rows.map(({factor,replay,baselineReplay,comparison,decision,diagnosis,selectedFactor}, i) => {
        const signal = index.get(factor)
        const run = replay && index.get(replay)
        const status = (run || signal)?.status
        return <li key={factor}>
          <span className="study-number">{String(i + 1).padStart(2, '0')}</span>
          <div>
            <a className="study-link" href={link('research', factor)}>
              {signal?.title || t('第' + (i + 1) + '轮信号', 'Round ' + (i + 1) + ' signal')} <ArrowUpRight aria-hidden size={15}/>
            </a>
            {run && <div className="muted small">{dates(run)}</div>}
          </div>
          <div className="row">
            {status && <StudyStatus status={status}/>}
            {baselineReplay && <a className="btn compact" href={link('backtests',baselineReplay)}>{t('基线','Baseline')} · {short(baselineReplay)}</a>}
            {replay && <a className="btn compact" href={link('backtests', replay)+(baselineReplay?'?compare='+encodeURIComponent(baselineReplay):'')}>{t('候选回测', 'Candidate')} · {short(replay)}</a>}
          </div>
          {(comparison || diagnosis || decision) && <div className="stack round-review">
            <div className="row">
              {decision && <span className="badge">{({stop:t('结束','Stop'),keep:t('保留','Keep'),improve:t('改进','Improve')})[decision]}</span>}
              {selectedFactor && <a href={link('research',selectedFactor)}>{t('保留版本','Retained version')} · {short(selectedFactor)} ↗</a>}
            </div>
            {diagnosis && <div className="study-text">{diagnosis}</div>}
            {comparison && <Difference value={comparison}/>}
          </div>}
        </li>
      })}
    </ol>
  </section>
}

function Related({title, ids, index,backtests}: {title: string; ids?: string[]; index: Index;backtests?:boolean}) {
  const {t} = useLang()
  if (!ids?.length) return null
  return <section className="study-related">
    <h3>{title}</h3>
    {ids.map(id => {
      const record = index.get(id)
      const name = record?.action === 'replay' ? replayLabel(record,t) : record?.title || record?.query || short(id)
      return <a className="study-link split" key={id} title={id} href={link(backtests || record?.action === 'replay' ? 'backtests' : 'research', id)}>
        <span>{name} <ArrowUpRight aria-hidden size={15}/></span>
        <span className="row">
          {record?.retrospective && <span className="badge warn">{t('回顾性', 'Retrospective')}</span>}
          {record && <StudyStatus status={record.status}/>}
        </span>
      </a>
    })}
  </section>
}

function Signal({study, index}: {study: StudyRecord; index: Index}) {
  const {t} = useLang()
  const studies = [...index.values()]
  const children = studies.filter(s => s.parents?.includes(study.id)).map(s => s.id)
  const runs = studies.filter(s => s.factors?.includes(study.id)).map(s => s.id)
  return <>
    {study.hypothesis && <section className="panel stack">
      <h2>{t('信号思路', 'Signal idea')}</h2>
      <div className="study-text">{study.hypothesis}</div>
    </section>}
    {!!runs.length && <div className="panel"><Related title={t('回测记录', 'Backtests')} ids={runs} index={index}/></div>}
    {(study.parents?.length || study.feedback?.length || children.length || study.diagnosis) ? <Fold title={t('版本记录', 'Version history')}>
      {study.diagnosis && <div className="study-text">{study.diagnosis}</div>}
      <Related title={t('基于', 'Based on')} ids={study.parents} index={index}/>
      <Related title={t('参考回测', 'Backtests used')} ids={study.feedback} index={index}/>
      <Related title={t('衍生版本', 'Later versions')} ids={children} index={index}/>
    </Fold> : null}
    {!!study.references?.length && <Fold title={t('参考资料', 'References') + ' · ' + study.references.length}>
      {study.references.map(({paperId, section, application}, i) => {
        const paper = study.literature?.find(doc => 'id' in doc && doc.id === paperId)
        return <article key={i} className="study-reference">
          <a className="study-link" href={link('papers', paperId)}>{paper?.title || section} <ArrowUpRight aria-hidden size={15}/></a>
          {paper && <span className="muted small">{section}</span>}
          <span>{application}</span>
        </article>
      })}
    </Fold>}
    {study.source && <Source source={study.source}/>}
  </>
}

function Actions({study}: {study: Detail}) {
  const {t} = useLang()
  const latest = study.rounds?.at(-1)
  if (latest?.replay) return <a className="btn primary" href={link('backtests', latest.replay)}>
    <ChartNoAxesCombined size={17}/>{t('最新回测', 'Latest backtest')}
  </a>
  const ids = study.action === 'replay' ? study.factors : study.status === 'ready' ? [study.id] : undefined
  if (!ids?.length) return null
  const refine = new URLSearchParams({parents: ids.join(',')})
  if (study.action === 'replay' && study.status === 'completed') refine.set('feedback', study.id)
  const replay = new URLSearchParams(study.action === 'replay' ? {fromReplay:study.id} : {factors:ids.join(',')})
  const start=[study.end,study.basisSummary?.end].filter(Boolean).sort().at(-1)
  return <>
    {study.status === 'ready' && <a className="btn" href={link('signals', study.id)}>{t('血缘图谱','Lineage')}</a>}
    {study.action==='replay' && study.status==='completed' && <a className="btn" href={link('new','research')+'?'+new URLSearchParams({contextReplays:study.id,...(start&&{start})})}>
      {t('作为研究案例','Use as a research case')}</a>}
    <a className="btn" href={link('new', 'generate') + '?' + refine}><GitBranch size={16}/>{t('改进信号', 'Refine signal')}</a>
    <a className="btn primary" href={link('new', 'replay') + '?' + replay}>
      <ChartNoAxesCombined size={17}/>{study.action === 'replay' ? t('重新回测', 'Backtest again') : t('回测', 'Backtest')}
    </a>
  </>
}

export function NativeStudy({parts, query}: PageProps) {
  const {t, lang} = useLang()
  const endpoint = '/api/studies/' + encodeURIComponent(parts[1])
  const {data, error, loading, reload} = useResource<Detail>(endpoint, 4000, pollStudy)
  const list = useResource<{studies: StudySummary[]}>('/api/studies?compact=1', 4000, hasRunning)
  const [{study,index},translation] = useTranslation(text => {
    const related = new Set([...(data?.parents ?? []), ...(data?.factors ?? []), ...(data?.rounds ?? []).map(r => r.factor)])
    const index = new Map(list.data?.studies.map(s => [s.id, s.title && (related.has(s.id) || (data && s.parents?.includes(data.id)))
      ? {...s,title:text(s.title)} : s]))
    const study = data && {
      ...data, title:text(data.title), brief:text(data.brief), hypothesis:text(data.hypothesis),
      plan:text(data.plan), synthesis:text(data.synthesis), diagnosis:text(data.diagnosis),
      branchHypothesis:data.branchHypothesis && text(data.branchHypothesis),verdict:data.verdict && {...data.verdict,reason:text(data.verdict.reason)},
      rounds:data.rounds?.map(r => ({...r,diagnosis:text(r.diagnosis)})),
      references:data.references?.map(r => ({...r,section:text(r.section),application:text(r.application)})),
      literature:data.literature?.map(doc => 'id' in doc && data.references?.some(r => r.paperId === doc.id)
        ? {...doc,title:text(doc.title)} : doc),
    }
    return {study,index}
  })
  const planOnly=study?.action==='generate' && study.status==='completed' && !study.source
  const title = study?.title || (planOnly ? t('规划资料','Planning material') : !study || study.action === 'research' ? t('研究详情', 'Research details')
    : study?.action === 'replay' ? t('回测详情', 'Backtest details') : t('信号详情', 'Signal details'))
  const back = query.get('from') === 'signals' ? link('signals')
    : study?.action === 'replay' ? link('backtests')
    : study?.researchId ? link('research', study.researchId) : link('research')
  const basis=study?.basisSummary
  const timing=study?.receipt?.metrics
  const spread=study?.receipt?.metrics.study.execution?.maxEntrySideSpreadBp
  return <div className="stack study-view">
    <PageTitle title={title} back={back}>{translation}{study && <Actions study={study}/>}</PageTitle>
    <Feedback loading={loading && !study} error={error} retry={reload}/>
    {study && <>
      <div className="row muted small" role="status">
        <StudyStatus status={study.status}/>
        {study.retrospective && <span className="badge warn">{t('请求标记回顾性', 'Marked retrospective in request')}</span>}
        {basis?.retrospective && !study.retrospective && <span className="badge warn">{t('依据日期重叠，回顾性','Overlapping inputs, retrospective')}</span>}
        {basis?.incomplete && <span className="badge">{t('依据不完整','Incomplete inputs')}</span>}
        {study.researchId && <a href={link('research',study.researchId)}>{t('所属研究','Parent study')} · {short(study.researchId)} ↗</a>}
        {study.pairedObservation && <span className="badge">{t('配对观察','Paired observation')}</span>}
        {!planOnly && (study.action === 'generate' || study.action === 'import') &&
          <span>{t('版本', 'Version')} {study.generation ?? 1}</span>}
        {study.start && <span>{dates(study)}</span>}
        <span>{t('创建于', 'Created')} {stamp(study.createdAt)}</span>
      </div>
      {study.error && <div className="study-negative" role="alert">{errorText(Error(study.error), lang)}</div>}
      {study.rankWeights&&<div>{t('因子排名权重','Signal rank weights')} · {study.rankWeights.join(' / ')}</div>}
      {study.reusedReplay&&<a href={link('backtests',study.reusedReplay)}>{t('复用回执','Reused receipt')} · {short(study.reusedReplay)} ↗</a>}
      {study.failedReplay && <a href={link('backtests',study.failedReplay)}>{t('触发修订的回测','Replay prompting the repair')} ↗</a>}
      {study.detail && <div className={study.repairOf?'muted':'study-negative'}>{study.detail.type} · {t('信号','Signal')} {study.detail.index+1} · {t('行','Line')} {study.detail.line} {study.detail.field}</div>}
      {study.fromReplay && <a href={link('backtests',study.fromReplay)}>{t('来源回测','Original backtest')} · {short(study.fromReplay)} ↗</a>}
      {study.repairOf && <a href={link('research',study.repairOf)}>{t('修订自','Repaired from')} · {short(study.repairOf)} ↗</a>}
      {study.blockedCallId && <BlockedCall id={study.blockedCallId} onResolved={() => { reload(); list.reload() }}/>}
      {study.action==='research' && <Rounds study={study} index={index}/>}
      {basis && <Fold title={(study.action==='research'?t('发起依据','Initial inputs'):t('选择依据','Selection inputs'))+' · '+(basis.end?t('早于 ','Before ')+basis.end+' UTC':'—')}>
        <div>{t('资料早于','Sources before')} {study.researchEnd} UTC</div>
        {basis.incomplete && <div className="small muted">{t('日期只覆盖已知依据，其他输入的使用范围未知。','The date covers known inputs only. Other inputs may be missing.')}</div>}
        {study.basis?.externalEnd && <div>{t('外部结果早于','External results before')} {study.basis.externalEnd} UTC</div>}
        <Related title={t('模型参考案例','Cases supplied to the model')} ids={basis.contextReplays} index={index} backtests/>
        <Related title={t('影响选择的回测（含上游）','Backtests used for selection, including upstream')} ids={basis.selectedBy} index={index} backtests/>
      </Fold>}
      {study.holdoutBasis && <Fold title={t('入选组合的选择依据','Inputs to portfolio selection')+' · '+t('早于 ','Before ')+study.holdoutBasis.end+' UTC'}>
        {study.holdoutBasis.retrospective && <div>{t('选择时已看过终段内或更晚的资料。','Selection used inputs from the holdout or later.')}</div>}
        {study.holdoutBasis.incomplete && <div className="small muted">{t('部分输入的使用范围未知。','Some input dates are unknown.')}</div>}
        <Related title={t('影响选择的回测（含上游）','Backtests used for selection, including upstream')} ids={study.holdoutBasis.selectedBy} index={index} backtests/>
      </Fold>}
      {study.brief && !study.hypothesis && <section className="panel stack">
        <h3 className="row"><Sparkles aria-hidden size={16}/>{t('研究想法', 'Research idea')}</h3>
        <div className="study-text">{study.branchHypothesis??study.brief}</div>
      </section>}
      {study.plan && !planningStopped(study) && <Fold title={t('研究规划','Research plan')}><div className="study-text">{study.plan}</div></Fold>}
      {study.synthesis && <Fold title={t('文献综述','Literature synthesis')}><div className="study-text">{study.synthesis}</div></Fold>}
      {list.error ? <Feedback loading={false} error={list.error} retry={list.reload}/> : null}
      {study.action === 'research' ? null
        : study.action === 'replay' ? <>
          {study.receipt && <Results receipt={study.receipt} execute={study.execute} environment={study.environment}/>}
          {study.status==='completed' && !study.pairedObservation && <Compare key={query.get('compare')} study={study} index={index} initial={query.get('compare')}/>}
          <div className="panel"><Related title={study.pairedObservation?t('信号顺序，基准在前、候选在后','Signals in order, baseline then candidate'):t('所用信号', 'Signals used')} ids={study.factors} index={index}/></div>
        </> : <Signal study={study} index={index}/>}
      {!!study.usage?.length && <UsageRows rows={study.usage}/>}
      <Fold title={study.action === 'replay' ? t('回测设置', 'Backtest settings') : t('研究设置', 'Study settings')}>
        {study.brief && study.hypothesis && <div className="study-text">{study.branchHypothesis??study.brief}</div>}
        <dl className="study-info">
          {study.target && <><dt>{t('回测环境', 'Backtest target')}</dt><dd>{study.target}</dd></>}
          {study.receipt?.nautilus && <><dt>NautilusTrader</dt><dd>{study.receipt.nautilus}</dd></>}
          {study.environment && <><dt>{t('行情与成本','Market & fees')}</dt><dd>{study.environment.inputs.join(' / ')} · {study.environment.fee} · {study.environment.latencyNs/1e6} ms · <code>{study.environment.revision}</code></dd></>}
          {study.execute != null && <><dt>{t('模式', 'Mode')}</dt><dd>{study.pairedObservation?t('配对观察','Paired observation'):study.execute ? t('账户回测', 'Account backtest') : t('仅信号', 'Signals only')}</dd></>}
          {typeof spread==='string' && <><dt>{t('入场价差上限（按下单边）','Entry spread cap (order side)')}</dt><dd>{spread} bp</dd></>}
          {timing?.receiverMs!=null && !study.reusedReplay && <>
            <dt>{t('接收器总耗时','Receiver elapsed')}</dt><dd>{fmt(timing.receiverMs,0)} ms
              {timing.replayMs!=null && <> · {t('其中回放','Replay')} {fmt(timing.replayMs,0)} ms</>}
              {timing.reportMs!=null && <> · {t('报告','Report')} {fmt(timing.reportMs,0)} ms</>}</dd>
          </>}
          <dt>{t('资料早于', 'Sources before')}</dt><dd>{study.researchEnd}</dd>
          {study.query && <><dt>{t('关键词', 'Keywords')}</dt><dd>{study.query}</dd></>}
          {study.followupQuery && <><dt>{t('补充搜索', 'Follow-up search')}</dt><dd>{study.followupQuery}</dd></>}
          <dt>ID</dt><dd>{study.id}</dd>
        </dl>
        <Parameters config={study.config}/>
        <div><a className="btn compact" href={endpoint} download={study.id + '.json'}>
          <Download size={16}/>{t('下载完整记录', 'Download full record')}
        </a></div>
      </Fold>
    </>}
  </div>
}
