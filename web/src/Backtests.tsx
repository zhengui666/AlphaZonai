import {useState} from 'react'
import type {BacktestMetrics} from '../../src/strategy.ts'
import type {StrategyRecord} from '../../src/strategy-tasks.ts'
import type {StudySummary} from '../../src/studies.ts'
import {Back, Details, Empty, Fields, Icon, Metrics, Notice, Source, Status, fmt, link, pct, short, stamp,
  useApi, useLang, useMobile, type PageProps} from './shared.tsx'
import {active, candidateId, filterRuns, filterStudies, type List} from './BacktestsData.ts'
import NativeStudy from './NativeStudy.tsx'
import './backtests.css'

type BacktestList = List | {studies: StudySummary[]}

function listInterval(data: BacktestList) {
  const pending = 'studies' in data ? data.studies.some(s => active(s.status)) :
    data.backtests.some(run => run.strategies.some(s => active(s.status)))
  return pending ? 6000 : 0
}

function detailInterval(s: StrategyRecord) {
  return active(s.status) || Object.values(s.deployments).some(d => d.status === 'pushing') ? 4000 : 0
}

export default function Backtests({parts}: PageProps) {
  const {t} = useLang()
  const mobile = useMobile()
  const [search, setSearch] = useState('')
  const [,runId, id] = parts
  const native = runId === 'studies'
  const list = useApi<BacktestList>(mobile && id ? null : native ? '/api/studies' : '/api/backtests', listInterval)
  const groups = list.data && 'backtests' in list.data ? filterRuns(list.data, search) : []
  const studies = list.data && 'studies' in list.data ? filterStudies(list.data.studies, search) : []
  const group = runId ? groups.find(g => g.runId === runId) : groups[0]
  const currentRun = runId || group?.runId
  const selected = id || (!mobile && (native ? studies[0]?.id : group?.strategies[0]?.id))
  const title = t('回测', 'Backtests')
  const studyTitle = t('原生研究','Native studies')
  const studyList = link('backtests','studies')
  const detail = selected && currentRun && (native ? <NativeStudy id={selected} key={selected}/> :
    <Strategy key={selected} run={currentRun} id={selected}/>)
  if (mobile && id) return <div className="page stack bt">
    <Back href={native ? studyList : link('backtests')}>{native ? studyTitle : title}</Back>
    {detail}
  </div>
  const header = <header className="bt-header">
    <div className="page-head"><h1>{title}</h1>
      <button className="ghost" aria-label={t('刷新回测列表', 'Refresh backtests')} onClick={list.reload}>
        <Icon name="refresh" size={16}/>
      </button>
    </div>
    <nav className="tabs" aria-label={title}>
      <a href={link('backtests')} aria-current={native ? undefined : 'page'}>{t('策略','Strategies')}</a>
      <a href={studyList} aria-current={native ? 'page' : undefined}>{studyTitle}</a>
    </nav>
  </header>
  const rows = list.data && ('studies' in list.data ? list.data.studies : list.data.backtests)
  if (!id && !rows?.length) return <div className="page">
    {header}
    {list.error ? <Notice error={list.error} retry={list.reload}/> : list.loading ? <Notice loading/> :
      native ? <Empty title={t('暂无原生研究','No native studies yet')} icon="backtests"/> :
      <Empty title={t('暂无策略回测', 'No strategy backtests yet')} icon="backtests">
        {t('通过代理提交策略回测后，可在这里查看执行统计和来源因子。', 'Submit a backtest through the agent to see its trading activity and source factors here.')}
      </Empty>}
  </div>
  return <div className="split bt">
    <aside className="rail">
      {header}
      <input type="search" className="bt-search" value={search} onChange={e => setSearch(e.target.value)}
        placeholder={native ? t('搜索研究、因子或目标','Search studies, factors or targets') : t('搜索策略、研究或目标','Search strategies, runs or targets')}
        aria-label={t('搜索回测','Search backtests')}/>
      {list.error && <Notice error={list.error} retry={list.reload}/>}
      {list.loading && !list.data && <Notice loading/>}
      {list.data && !groups.length && !studies.length && <Notice>{t('没有匹配的回测','No matching backtests')}</Notice>}
      {studies.map(s => <a key={s.id} href={link('backtests','studies',s.id)}
        className={'item bt-item' + (selected === s.id ? ' active' : '')} aria-current={selected === s.id ? 'page' : undefined}>
        <strong>{s.title || [s.target,short(s.id)].filter(Boolean).join(' · ')}</strong>
        <span className="row small muted"><Status value={s.status}/>
          {s.action === 'replay' ? t('回放','Replay') : t('生成','Generate')} · {stamp(s.createdAt)}
        </span>
      </a>)}
      {groups.map(group => <section key={group.runId}>
        <h2 className="bt-group muted">{group.runDirection || short(group.runId)}</h2>
        {group.strategies.map(s => {
          const chosen = currentRun === group.runId && selected === s.id
          return <a href={link('backtests', group.runId, s.id)} className={'item bt-item' + (chosen ? ' active' : '')}
            key={s.id} aria-current={chosen ? 'page' : undefined}>
            <strong>{s.title || short(s.id)}</strong>
            <span className="row small muted"><Status value={s.status}/>{s.target} · {s.start?.slice(0,10)}</span>
          </a>
        })}
      </section>)}
    </aside>
    {!mobile && <div className="page">{detail ||
      <Notice>{t('选择一条回测查看详情', 'Select a backtest to see details')}</Notice>}
    </div>}
  </div>
}

function Problem({code}: {code: string}) {
  const {t} = useLang()
  const messages: Record<string, string> = {
    STRATEGY_NO_FILLS: t('回测没有成交', 'No orders filled'),
    STRATEGY_RECEIVER_TIMEOUT: t('回测或交付超时', 'Receiver timed out'),
    STRATEGY_BUILD_FAILED: t('策略生成失败', 'Strategy generation failed'),
    STRATEGY_BACKTEST_FAILED: t('回测执行失败', 'Backtest execution failed'),
    STRATEGY_PLAN_INVALID: t('策略定义无效', 'Invalid strategy definition'),
    STRATEGY_TITLE_TOO_LONG: t('策略标题过长', 'Strategy title too long'),
    STRATEGY_SOURCE_TOO_LARGE: t('策略代码过大', 'Strategy source too large'),
    STRATEGY_CONFIG_TOO_LARGE: t('策略配置过大', 'Strategy configuration too large'),
    STRATEGY_BACKTEST_DATES: t('回测日期无效', 'Invalid backtest dates'),
    STRATEGY_TARGET_MISSING: t('找不到执行目标', 'Target not found'),
    STRATEGY_TARGET_CHANGED: t('目标配置已变更', 'Target configuration changed'),
    STRATEGY_CONFIG_MISMATCH: t('策略配置不匹配', 'Strategy configuration mismatch'),
    STRATEGY_RECEIPT_INVALID: t('返回的执行结果无效', 'Invalid execution result'),
    STRATEGY_STAGE_UNKNOWN: t('无法确认暂存结果', 'Staging outcome unknown'),
    STRATEGY_PUSH_FAILED: t('策略交付失败', 'Delivery failed'),
    STRATEGY_CASH_AUDIT_MISSING: t('缺少现金核对结果', 'Missing cash reconciliation'),
    STRATEGY_SESSION_AUDIT_MISSING: t('缺少交易时段核对结果', 'Missing session reconciliation'),
    STRATEGY_SESSION_OUTSIDE: t('成交时间超出交易时段', 'Fill outside trading hours'),
    STRATEGY_SESSION_BLOCKED: t('禁交易时段内有成交', 'Fill during a trading restriction'),
    STRATEGY_SESSION_OPEN: t('时段结束仍有持仓', 'Position open at session end'),
    STRATEGY_SESSION_QUOTES: t('缺少临近收盘的报价', 'Missing quotes near session close'),
    STRATEGY_CASH_CHECKPOINT: t('现金核对失败', 'Cash reconciliation failed')
  }
  return <span className="error">{messages[code] || t('执行异常', 'Execution error')} · {code}</span>
}

function Strategy({run, id}: {run: string; id: string}) {
  const {t} = useLang()
  const Heading = useMobile() ? 'h1' : 'h2'
  const path = '/api/runs/' + encodeURIComponent(run)
  const key = encodeURIComponent(id)
  const {data: s, error, reload} = useApi<StrategyRecord>(path + '?view=strategy&strategy=' + key, detailInterval)
  if (!s) return error ? <Notice error={error} retry={reload}/> : <Notice loading/>
  const metrics = s.bundle?.backtest.metrics as BacktestMetrics | undefined
  const first = metrics?.first ?? s.start, end = metrics?.endExclusive ?? s.end
  const deployments = Object.entries(s.deployments)
  return <article className="stack bt-detail">
    <header>
      <div className="row bt-top">
        <a href={link('research',run)} className="row small"><Icon name="research" size={15}/>{t('来源研究','Research')} {short(run)}</a>
        <span className="muted small num">{short(s.id)}</span>
        <button className="ghost" aria-label={t('刷新回测', 'Refresh backtest')} onClick={reload}><Icon name="refresh" size={16}/></button>
      </div>
      <div className="row bt-title">
        <Heading>{s.plan?.title || short(s.id)}</Heading>
        <Status value={s.status}/>
        {s.bundle && <a className="button" href={path + '/strategies?download=' + key} download>
          <Icon name="download" size={16}/>{t('下载策略包','Download package')}
        </a>}
      </div>
      <div className="row small muted">
        <Icon name="calendar" size={15}/>{first.slice(0,10)} → {end.slice(0,10)} UTC {t('（不含结束日）','(end exclusive)')}
        <span>· {s.target}</span>
        {s.bundle && <span>· NautilusTrader {s.bundle.nautilus}</span>}
      </div>
      {s.brief && <p className="bt-brief">{s.brief}</p>}
    </header>
    {error && <Notice error={error} retry={reload}/>}
    {s.error && <Problem code={s.error}/>}
    {s.blockedCallId && <p>{t('等待处理模型调用','Awaiting model call resolution')} · {s.blockedCallId}</p>}
    {metrics && <Results metrics={metrics}/>}
    {!!deployments.length && <section>
      <h2>{t('策略交付','Strategy delivery')}</h2>
      {deployments.map(([target,d]) => <div key={target} className="row bt-line">
        <b>{target}</b><Status value={d.status}/>
        {d.status === 'staged' && <span>{t('未激活','Not activated')} · {d.receipt?.instance}</span>}
        {d.error && <Problem code={d.error}/>}
        {d.dispatchedAt != null && <span className="muted small">{stamp(d.dispatchedAt,true)} UTC+8</span>}
      </div>)}
    </section>}
    {!!s.bundle?.sourceCandidates.length && <section>
      <h2>{t('生成策略时提供的候选因子','Candidates supplied to the strategy builder')}</h2>
      <p className="small muted">{t('策略可能只采用部分因子。实际交易规则见策略代码和参数。','The strategy may use a subset. See its code and parameters for the trading rules.')}</p>
      {s.bundle.sourceCandidates.map(rev => <div key={rev} className="row bt-line">
        <a href={link('research',run,candidateId(rev))}>{rev}</a>
        <a className="row small" href={link('factors','local:' + run + ':' + rev)}>
          {t('因子版本','Factor revision')}<Icon name="arrow" size={14}/>
        </a>
      </div>)}
    </section>}
    {!!s.skipped.length && <Details title={t('跳过的候选','Skipped candidates') + ' · ' + s.skipped.length}>
      {s.skipped.map(v => <div key={v.id} className="row bt-line">
        <a href={link('research',run,v.id)}>{v.id}</a>
        {v.reason === 'FORMULA_TOO_LONG' ? t('公式过长','Formula too long') : v.reason === 'MISSING_REVISION' ?
          t('版本缺失','Missing revision') : t('研究结果不完整','Incomplete research results')}
      </div>)}
    </Details>}
    <Details title={t('策略配置','Strategy configuration')}>
      <div className="stack">
        <Metrics items={[
          [t('模型','Model'), s.modelSettings.model],
          [t('评估模式','Evaluation mode'), s.evaluationMode === 'time_series' ? t('时序','Time series') :
            s.evaluationMode === 'cross_sectional' ? t('截面','Cross-sectional') : '—'],
          [t('信号','Signal'), s.signalKind === 'binary' ? t('二元','Binary') : s.signalKind ? t('连续','Continuous') : '—'],
          [t('策略类','Strategy class'), s.plan?.strategyClass || '—'],
          [t('配置类','Config class'), s.plan?.configClass || '—']
        ]}/>
        {s.plan && <Fields value={s.plan.config}/>}
      </div>
    </Details>
    {s.plan && <Source code={s.plan.source}/>}
  </article>
}

const utc = (ns: string) => new Date(Number(BigInt(ns) / 1000000n)).toISOString()

function Results({metrics: m}: {metrics: BacktestMetrics}) {
  const {t} = useLang()
  const {statistics: stats, cashAudit: cash, sessionAudit: session, terminalReceipt: terminal} = m
  const attribution = cash?.execution?.pnl
  const costs = cash?.execution?.bySide
  const daily = cash?.daily
  const open = cash?.firstOpenPosition
  return <>
    <section className="bt-summary">
      <Metrics items={[
        [t('订单数','Orders'), fmt(m.orders)],
        [t('有成交的订单','Orders with fills'), fmt(m.filledOrders)],
        [t('持仓总数','Total positions'), fmt(m.positions)],
        [t('迭代次数','Iterations'), fmt(m.iterations)],
        [t('回放用时','Replay time'), m.replayMs == null ? '—' : fmt(m.replayMs,2) + ' ms']
      ]}/>
      {m.filledOrders === 0 && <p className="bt-none">{t('回放完成，无成交。','Replay completed with no fills.')}</p>}
    </section>
    {stats && <section>
      <h2>{t('账户统计','Account statistics')}</h2>
      {stats.status !== 'computed' && <p className="muted">{stats.status === 'not_computed'
        ? t('本次回测未计算账户统计。','Account statistics were not calculated for this run.')
        : t('没有可用的账户统计。','Account statistics are unavailable.')}</p>}
      {stats.accounts.map(a => <div key={a.account} className="bt-account">
        <div className="row"><h3>{a.account}</h3><span className="muted small">{a.venues.join(' · ')}</span></div>
        {a.currencies.map(c => <section key={c.currency} className="bt-currency">
          <h3>{c.currency}</h3>
          <Metrics items={[
            [t('期初余额','Opening balance'), c.openingBalance ?? '—'],
            [t('期末余额','Closing balance'), c.closingBalance ?? '—'],
            [t('余额变动','Balance change'), c.balanceChange ?? '—'],
            [t('已实现盈亏','Realized P&L'), c.realizedPnl ?? '—'],
            [t('未平仓数','Open positions'), fmt(c.openPositions)],
            [t('平仓样本','Closed samples'), fmt(c.returns.samples)],
            [t('平均平仓收益率','Mean closed return'), pct(c.returns.mean,4)]
          ]}/>
          {c.inventory.map((p,i) => <div key={i} className="bt-inventory">
            <div className="row">
              <b>{p.instrument}</b>
              {p.atNs && <span className="small muted" title={p.atNs + ' ns'}>{stamp(p.atNs,true)} UTC+8</span>}
              {p.reason && <span className="muted">{p.reason === 'missing_quote' ? t('缺少报价','Quote missing') :
                p.reason === 'missing_quantity' ? t('缺少数量','Quantity missing') : t('无法估值','Valuation unavailable')}</span>}
            </div>
            <Metrics items={[
              [t('持仓量','Quantity'), p.quantity ?? '—'],
              [p.side === 'bid' ? t('买一价','Bid') : p.side === 'ask' ? t('卖一价','Ask') : t('报价','Quote'), p.price ?? '—'],
              [t('持仓估值','Position value'), p.value ?? '—']
            ]}/>
          </div>)}
        </section>)}
      </div>)}
    </section>}
    {daily && <section>
      <h2>{t('账户每日净收益','Daily net account returns')}</h2>
      <Metrics items={[
        [t('交易日','Sessions'), fmt(daily.samples.length)],
        [t('日均收益','Mean daily return'), pct(daily.mean,4)],
        [t('日收益标准差','Daily standard deviation'), pct(daily.sampleStdDev,4)],
        [t('年化夏普','Annualized Sharpe'), fmt(daily.annualizedSharpe,2)]
      ]}/>
      <p className="muted small">{t('按空仓时的现金余额计算，年化按 252 日，无风险利率为零。','Based on flat cash balances, 252 sessions per year and a zero risk-free rate.')}</p>
      <Details title={t('每日收盘明细','Daily closing balances') + ' · UTC · ' + cash.currency}>
        {daily.samples.map(row => <div className="row bt-line" key={row.atNs}>
          <div>
            <time>{utc(row.atNs).slice(0,10)}</time>
            {row.fills !== undefined && <div className="muted small">{fmt(row.fills)} {t('笔成交','fills')}
              {row.fills > 0 && row.buyDebit && row.saleCredit &&
                <> · {t('买入支出','Buy debit')} {row.buyDebit} · {t('卖出净额','Net sales')} {row.saleCredit}</>}
            </div>}
            {row.fillTimeNs && <div className="muted small">
              {row.fillTimeNs.map(ns => utc(ns).replace('T',' ').slice(0,19)).join(' – ')}
            </div>}
          </div>
          <span>{row.closingCash}</span><strong>{pct(row.netReturn,4)}</strong>
        </div>)}
      </Details>
    </section>}
    {open && <p>{t('首次未平仓，无法计算每日回报','First non-flat checkpoint. Daily returns unavailable')}
      {' · '}{utc(open.atNs)} · {open.instrument} {open.side} {open.quantity}</p>}
    {cash && <Details title={t('现金核对通过','Cash reconciled') + ' · ' + cash.currency}>
      <Metrics items={[
        [t('期初现金','Opening cash'), cash.openingCash], [t('期末现金','Closing cash'), cash.closingCash],
        [t('佣金','Commission'), cash.chargedCommission], [t('成交笔数','Fills'), fmt(cash.fills)],
        [t('核对次数','Checks'), fmt(cash.checkpoints)]
      ]}/>
      {cash.execution && <>
        <p>{t('下单时报价匹配的成交','Fills with a submission quote')} {cash.execution.matchedFills}/{cash.fills}
          {' · '}{t('报价最长间隔','Maximum quote age')} {cash.execution.maxQuoteAgeSeconds}s</p>
        {cash.execution.freshAtFill != null && <p>
          {t('成交时缓存报价有效','Fresh cached quote at fill')} {cash.execution.freshAtFill}/{cash.fills}
          {cash.execution.expiredSubmissionQuotes != null && <>
            {' · '}{t('成交时下单报价已过期','Submission quote expired by fill')} {cash.execution.expiredSubmissionQuotes}/{cash.execution.matchedFills}
          </>}
        </p>}
        {attribution && <Metrics items={[
          [t('按下单时中间价计的盈亏','P&L at submission midpoints'), attribution.midpoint],
          [t('买卖价差成本','Spread cost'), attribution.spreadCost],
          [t('成交相对报价的成本','Fill cost vs quote'), attribution.fillVsQuoteCost],
          [t('金额取整成本','Currency rounding cost'), attribution.roundingCost],
          [t('佣金前盈亏','P&L before commission'), attribution.beforeFees],
          [t('净盈亏','Net P&L'), attribution.net]
        ]}/>}
        {costs && <Metrics items={[
          [t('买入价差成本','Buy spread cost'), costs.buy.spreadCost],
          [t('卖出价差成本','Sell spread cost'), costs.sell.spreadCost],
          [t('买入成交相对卖价的成本','Buy cost vs ask'), costs.buy.fillVsQuoteCost],
          [t('卖出成交相对买价的成本','Sell cost vs bid'), costs.sell.fillVsQuoteCost]
        ]}/>}
      </>}
    </Details>}
    {session && <Details title={t('交易时段核对通过','Sessions reconciled') + ' · ' + session.calendar}>
      <Metrics items={[[t('交易时段数','Sessions'),fmt(session.sessions)], [t('成交笔数','Fills'),fmt(session.fills)]]}/>
    </Details>}
    {terminal && <section>
      <h2>{t('回测结束状态','Final state')}</h2>
      <p>{terminal.flat ? t('无持仓','Flat') : t('仍有持仓','Open positions')} · {terminal.allOrdersTerminal ?
        t('订单均已结束','All orders closed') : t('存在未完成订单','Orders outstanding')}</p>
      <Details title={t('订单与成交','Orders and fills') + ' · ' + terminal.orders.length}>
        <Fields value={terminal.orders}/>
      </Details>
      {!!terminal.openPositions.length && <Details title={t('未平仓头寸','Open positions')}>
        <Fields value={terminal.openPositions}/>
      </Details>}
    </section>}
  </>
}
