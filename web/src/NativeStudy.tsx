import {useEffect, useState, type ReactNode} from 'react'
import {ArrowUpRight, ChartNoAxesCombined, ChevronDown, Download, GitBranch, Sparkles} from 'lucide-react'
import type {StudyRecord, StudySummary} from '../../src/studies'
import type {StudyReceipt} from '../../src/strategy'
import {ProfitChart} from './Performance'
import {accountCurve, active, dates, validAccount} from './BacktestsData'
import {errorText, fmt, link, pct, short, stamp, type PageProps} from './client'
import {BlockedCall, Feedback, PageTitle, StudyStatus, useLang, useResource} from './shared'
import './backtests.css'

type Index = Map<string, StudySummary>
type Sessions = NonNullable<StudyReceipt['metrics']['study']['sessions']>
type Stat = [string, string, string?]

function signed(value: number | null, unit: 'amount' | 'percent') {
  if (value == null || !Number.isFinite(value)) return '—'
  return (value > 0 ? '+' : '') + (unit === 'percent' ? pct(value, 3) : fmt(value, 2))
}

function tone(value: number | null) {
  return !value ? '' : value > 0 ? 'study-positive' : 'study-negative'
}

// Study windows exclude the end date. Show the last included day.

function Fold({title, children}: {title: string; children: ReactNode}) {
  return <details className="panel study-fold">
    <summary>{title}<ChevronDown aria-hidden size={17}/></summary>
    <div className="stack">{children}</div>
  </details>
}

function Stats({items}: {items: Stat[]}) {
  return <dl className="study-stats">
    {items.map(([label, value, accent]) => <div key={label}>
      <dt className="small muted">{label}</dt>
      <dd className={accent}>{value}</dd>
    </div>)}
  </dl>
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
  const curve = accountCurve(daily,Number(sessions.openingBalance),metric)
  if (!curve.length) return null
  const unit = metric === 'balance' ? 'USD' : '%'
  return <section className="panel stack">
    <div className="split">
      <h2>{t('账户走势','Account history')} · {unit}</h2>
      <div className="row">{(['balance','return','drawdown'] as const).map(key =>
        <button key={key} className={'btn compact'+(metric===key?' primary':'')} aria-pressed={metric===key}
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

function Results({receipt, execute}: {receipt: StudyReceipt; execute?: boolean}) {
  const {t} = useLang()
  const {metrics} = receipt
  const {factor, rank, costs, sessions} = metrics.study
  const valid = validAccount(sessions)
  const opening = Number(sessions?.openingBalance)
  const gain = Number(sessions?.latestBalance) - opening
  const average = rank.askToBid.selectedMean
  const quotes: Stat[] = [
    [t('平均报价涨跌', 'Avg. quote change'), signed(average, 'percent'), tone(average)],
    [t('发出信号', 'Signals'), fmt(factor.selected)],
    [t('报价完整的信号', 'Priced signals'), fmt(rank.selectedMeasured)],
  ]
  const stats: Stat[] = [
    [t('检查次数', 'Checks'), fmt(factor.decisions)],
    [t('并列跳过', 'Skipped ties'), fmt(factor.ties)],
    [t('样本不足', 'Too few stocks'), fmt(factor.insufficient)],
  ]
  return <>
    {sessions && valid ? <>
      <section className="panel stack">
        <h2>{t('账户回测', 'Account backtest')}</h2>
        <Stats items={[
          [t('总收益率', 'Total return'), signed(opening > 0 ? gain / opening : null, 'percent'), tone(gain)],
          [t('净收益', 'Net gain') + ' · USD', signed(gain, 'amount'), tone(gain)],
          [t('期末余额', 'Final balance') + ' · USD', fmt(sessions.latestBalance, 2)],
        ]}/>
      </section>
      <AccountChart sessions={sessions}/>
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
      : <section className="panel stack"><h2>{t('信号表现', 'Signal results')}</h2><Stats items={quotes}/><Stats items={stats}/></section>}
  </>
}

function Rounds({study, index}: {study: StudyRecord; index: Index}) {
  const {t} = useLang()
  const rows = study.rounds ?? []
  return <section className="panel">
    <div className="split">
      <h2>{t('研究进度', 'Progress')}</h2>
      <span className="muted">{t('轮次', 'Round')} {rows.length} / {study.generations}</span>
    </div>
    <ol className="study-rounds">
      {rows.map(({factor, replay}, i) => {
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
            {replay && <a className="btn compact" href={link('backtests', replay)}>{t('查看回测', 'View backtest')}</a>}
          </div>
        </li>
      })}
    </ol>
  </section>
}

function Related({title, ids, index}: {title: string; ids?: string[]; index: Index}) {
  const {t} = useLang()
  if (!ids?.length) return null
  return <section className="study-related">
    <h3>{title}</h3>
    {ids.map(id => {
      const record = index.get(id)
      const name = record?.title || (record?.action === 'replay' ? dates(record) : record?.query) || short(id)
      return <a className="study-link split" key={id} href={link(record?.action === 'replay' ? 'backtests' : 'research', id)}>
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
    {study.source && <Fold title={t('源代码', 'Source code')}><pre>{study.source}</pre></Fold>}
  </>
}

function Actions({study}: {study: StudyRecord}) {
  const {t} = useLang()
  const latest = study.rounds?.at(-1)
  if (latest?.replay) return <a className="btn primary" href={link('backtests', latest.replay)}>
    <ChartNoAxesCombined size={17}/>{t('最新回测', 'Latest backtest')}
  </a>
  const ids = study.action === 'replay' ? study.factors : study.status === 'ready' ? [study.id] : undefined
  if (!ids?.length) return null
  const refine = new URLSearchParams({parents: ids.join(',')})
  if (study.action === 'replay' && study.status === 'completed') refine.set('feedback', study.id)
  const replay = new URLSearchParams({factors: ids.join(',')})
  return <>
    {study.status === 'ready' && <a className="btn" href={link('signals', study.id)}>{t('血缘图谱','Lineage')}</a>}
    <a className="btn" href={link('new', 'generate') + '?' + refine}><GitBranch size={16}/>{t('改进信号', 'Refine signal')}</a>
    <a className="btn primary" href={link('new', 'replay') + '?' + replay}>
      <ChartNoAxesCombined size={17}/>{study.action === 'replay' ? t('重新回测', 'Backtest again') : t('回测', 'Backtest')}
    </a>
  </>
}

export function NativeStudy({parts, query}: PageProps) {
  const {t, lang} = useLang()
  const [poll, setPoll] = useState(false)
  const endpoint = '/api/studies/' + encodeURIComponent(parts[1])
  const {data: study, error, loading, reload} = useResource<StudyRecord>(endpoint, poll ? 4000 : undefined)
  const list = useResource<{studies: StudySummary[]}>('/api/studies', poll ? 4000 : undefined)
  useEffect(() => {
    if (study) setPoll(active(study.status))
  }, [study])
  const index = new Map(list.data?.studies.map(s => [s.id, s]))
  const title = study?.title || (!study || study.action === 'research' ? t('研究详情', 'Research details')
    : study?.action === 'replay' ? t('回测详情', 'Backtest details') : t('信号详情', 'Signal details'))
  const back = query.get('from') === 'signals' ? link('signals')
    : study?.action === 'replay' ? link('backtests')
    : study?.researchId ? link('research', study.researchId) : link('research')
  return <div className="stack study-view">
    <PageTitle title={title} back={back}>{study && <Actions study={study}/>}</PageTitle>
    <Feedback loading={loading && !study} error={error} retry={reload}/>
    {study && <>
      <div className="row muted small" role="status">
        <StudyStatus status={study.status}/>
        {study.retrospective && <span className="badge warn">{t('回顾性', 'Retrospective')}</span>}
        {(study.action === 'generate' || study.action === 'import') &&
          <span>{t('版本', 'Version')} {study.generation ?? 1}</span>}
        {study.start && <span>{dates(study)}</span>}
        <span>{t('创建于', 'Created')} {stamp(study.createdAt)}</span>
      </div>
      {study.error && <div className="study-negative" role="alert">{errorText(Error(study.error), lang)}</div>}
      {study.blockedCallId && <BlockedCall id={study.blockedCallId} onResolved={reload}/>}
      {study.brief && !study.hypothesis && <section className="panel stack">
        <h3 className="row"><Sparkles aria-hidden size={16}/>{t('研究想法', 'Research idea')}</h3>
        <div className="study-text">{study.brief}</div>
      </section>}
      {study.plan && <Fold title={t('研究规划','Research plan')}><div className="study-text">{study.plan}</div></Fold>}
      {study.synthesis && <Fold title={t('文献综述','Literature synthesis')}><div className="study-text">{study.synthesis}</div></Fold>}
      {list.error ? <Feedback loading={false} error={list.error} retry={list.reload}/> : null}
      {study.action === 'research' ? <Rounds study={study} index={index}/>
        : study.action === 'replay' ? <>
          {study.receipt && <Results receipt={study.receipt} execute={study.execute}/>}
          <div className="panel"><Related title={t('所用信号', 'Signals used')} ids={study.factors} index={index}/></div>
        </> : <Signal study={study} index={index}/>}
      <Fold title={study.action === 'replay' ? t('回测设置', 'Backtest settings') : t('研究设置', 'Study settings')}>
        {study.brief && study.hypothesis && <div className="study-text">{study.brief}</div>}
        <dl className="study-info">
          {study.target && <><dt>{t('回测环境', 'Backtest target')}</dt><dd>{study.target}</dd></>}
          {study.execute != null && <><dt>{t('模式', 'Mode')}</dt><dd>{study.execute ? t('账户回测', 'Account backtest') : t('仅信号', 'Signals only')}</dd></>}
          <dt>{t('资料早于', 'Sources before')}</dt><dd>{study.researchEnd}</dd>
          {study.query && <><dt>{t('关键词', 'Keywords')}</dt><dd>{study.query}</dd></>}
          {study.followupQuery && <><dt>{t('补充搜索', 'Follow-up search')}</dt><dd>{study.followupQuery}</dd></>}
          <dt>ID</dt><dd>{study.id}</dd>
        </dl>
        <pre>{JSON.stringify(study.config, null, 2)}</pre>
        <div><a className="btn compact" href={endpoint} download={study.id + '.json'}>
          <Download size={16}/>{t('下载完整记录', 'Download full record')}
        </a></div>
      </Fold>
    </>}
  </div>
}
