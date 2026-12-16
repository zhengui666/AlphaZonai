import {factorLibrary} from '../../src/factor-library.ts'
import {useState, type FormEvent} from 'react'
import type {StudyRecord, StudySummary} from '../../src/studies.ts'
import type {StudyReceipt} from '../../src/strategy.ts'
import {active, validAccount} from './BacktestsData.ts'
import {Details, Fields, Icon, Metrics, Notice, Source, Status, fmt, link, pct, stamp,
  request, errorText, useApi, useLang, useMobile} from './shared.tsx'

export default function NativeStudy({id,studies}: {id: string;studies:StudySummary[]}) {
  const {t,lang} = useLang()
  const Heading = useMobile() ? 'h1' : 'h2'
  const {data: s, error, reload} = useApi<StudyRecord>('/api/studies/' + encodeURIComponent(id),
    study => active(study.status) ? 4000 : 0)
  if (!s) return error ? <Notice error={error} retry={reload}/> : <Notice loading/>
  const entry = (s.action==='generate'||s.action==='import') ? factorLibrary(studies).find(f=>f.id===id) : undefined
  function related(label:string, ids:string[] = [], section='library') {
    return ids.length ? <section><h2>{label}</h2>
      {ids.map(key=><a className="row bt-line" key={key} href={link(section,key)}>
        {studies.find(item=>item.id===key)?.title || key}<Icon name="arrow" size={14}/>
      </a>)}
    </section> : null
  }
  return <article className="stack bt-detail">
    <header>
      <div className="row bt-top small muted">
        <span>{stamp(s.createdAt)} UTC+8</span><span>{s.id}</span>
        <button className="ghost" aria-label={t('刷新研究','Refresh study')} onClick={reload}><Icon name="refresh" size={16}/></button>
      </div>
      <div className="row bt-title">
        <Heading>{s.title || (s.action === 'research' ? t('自动研究','Auto research') : s.action === 'generate' ? t('生成因子','Factor generation') :
          s.execute === false ? t('仅预测回放','Forecast-only replay') : t('原生回放','Native replay'))}</Heading>
        <Status value={s.status}/>
      </div>
      <div className="row small muted">
        {(s.action==='generate'||s.action==='import') && <strong>G{s.generation ?? 1}</strong>}
        {s.retrospective && <strong>{t('回顾性回放','Retrospective replay')}</strong>}
        <span>{t('研究截止日','Research cutoff')} · {s.researchEnd}</span>
        {s.start && <span>{s.start} → {s.end} UTC {t('（不含结束日）','(end exclusive)')}</span>}
        {s.target && <span>{s.target}</span>}
        {s.receipt && <span>NautilusTrader {s.receipt.nautilus}</span>}
      </div>
      {s.brief && <p className="bt-brief">{s.brief}</p>}
    </header>
    {error && <Notice error={error} retry={reload}/>}
    {s.error && <Notice error={errorText(s.error,lang)}/>}
    {s.blockedCallId && <ResolveCall id={s.blockedCallId} reload={reload}/>}
    {s.researchId && <a href={link('research',s.researchId)}>{t('查看自动研究','View auto research')}</a>}
    {s.action==='research' && <section>
      <h2>{t('代际进度','Generations')} · {s.rounds?.length ?? 0}/{s.generations}</h2>
      {s.rounds?.map(({factor,replay},index)=>{
        const signal=studies.find(item=>item.id===factor)
        const run=studies.find(item=>item.id===replay)
        const status=run?.status ?? signal?.status
        return <div key={factor} className="row bt-line">
          <strong>G{index+1}</strong>
          <a href={link('research',factor)}>{signal?.title || t('因子','Factor')}</a>
          {replay && <a href={link('research',replay)}>{run ? run.start+' → '+run.end : t('回放','Replay')}</a>}
          {status && <Status value={status}/>}
        </div>
      })}
    </section>}
    {s.hypothesis && <section><h2>{t('研究假设','Research hypothesis')}</h2>{s.hypothesis}</section>}
    {s.diagnosis && <section><h2>{t('回放诊断','Replay diagnosis')}</h2>{s.diagnosis}</section>}
    {s.followupQuery && <p>{t('补充检索词','Follow-up search')} · {s.followupQuery}</p>}
    {!!s.followupPaperIds?.length && <div className="row">
      {s.followupPaperIds.map((key,i)=><a key={key} href={link('papers',key)}>{t('补充文献','Follow-up source')} {i+1}</a>)}
    </div>}
    {s.followupError && <Notice>{t('补充检索未取得完整结果，本代使用基础文献。','Follow-up search incomplete. This generation used the initial sources.')}</Notice>}
    {!!s.references?.length && <section><h2>{t('文献应用','Use of sources')}</h2>
      {s.references.map(({paperId,section,application},i)=><div className="bt-line" key={i}>
        <a href={link('papers',paperId)}>{t('查看文献','View paper')} · {section}</a>
        <p>{application}</p>
      </div>)}
    </section>}
    {s.query && <p className="small muted">{t('检索词','Search terms')} · {s.query}</p>}
    {!!s.literature?.length && <section>
      <h2>{t('论文和研报','Papers and reports')}</h2>
      {s.literature.filter((doc,i,docs)=>docs.findIndex(d=>d.url===doc.url)===i).map(({kind,title,url,text,published,pdf,source,format,fullTextUrl,arxivId,updated})=><div key={url} className="bt-line">
        <span className="small muted">{kind==='paper' ? t('论文','Paper') : t('研报','Report')} · {published && published+" · "}{source && source+' · '}{arxivId && arxivId+' · '+t('版本日期','Version date')+' '+updated+' · '}</span>
        <a href={url} target="_blank" rel="noreferrer">{title}</a>
        {pdf && <a href={pdf.url} target="_blank" rel="noreferrer"> · PDF ({pdf.pages} {t('页','pages')})</a>}
        {!pdf && fullTextUrl && <a href={fullTextUrl} target="_blank" rel="noreferrer"> · {format?.toUpperCase()}</a>}
        <Details title={pdf ? t('PDF 正文节选','PDF passages') : format==='abstract' ? t('仅摘要','Abstract only') :
          format ? t('正文节选','Article passages') : t('检索摘要','Retrieved excerpt')}><p className="bt-brief">{text}</p></Details>
      </div>)}
    </section>}
    {s.receipt && <StudyResults metrics={s.receipt.metrics}/>}
    {related(t('来源因子','Source factors'),s.factors)}
    {(s.action==='generate'||s.action==='import') && <>
      {s.status==='ready' && <div><a className="button primary" href={link('research','generate',s.id)}>{t('生成下一代','Generate next generation')}</a></div>}
      {related(t('父因子','Parents'),s.parents)}
      {related(t('参考回放','Replay feedback'),s.feedback,'research')}
      {related(t('子因子','Children'),entry?.children)}
      {related(t('关联回放','Related replays'),entry?.replays,'research')}
    </>}
    <Details title={t('研究配置','Study configuration')}><Fields value={s.config}/></Details>
    {s.source && <Source code={s.source}/>}
  </article>
}

function StudyResults({metrics: m}: {metrics: StudyReceipt['metrics']}) {
  const {t} = useLang()
  const {factor, rank, sessions: cash, execution, costs} = m.study
  return <>
    <section className="bt-summary">
      <h2>{t('原生现金账户','Native cash account')}</h2>
      {cash && validAccount(cash) ? <Metrics items={[
        [t('期初余额（美元）','Opening USD'), fmt(cash.openingBalance)],
        [t('最新余额（美元）','Latest USD'), fmt(cash.latestBalance)],
        [t('交易日','Sessions'), fmt(cash.sessions)],
        [t('无成交日','Zero-trade days'), fmt(cash.zeroTradeDays)],
        [t('平均日收益','Mean daily return'), pct(cash.mean,4)],
        [t('日收益标准差','Daily std. dev.'), pct(cash.stdDev,4)],
        [t('年化夏普','Annualized Sharpe'), fmt(cash.annualizedSharpe)]
      ]}/> : <Status value="unavailable"/>}
      {cash && validAccount(cash) && !!cash.monthly?.length && <Details title={t('按月表现','Monthly performance')}>
        <div className="scroll bt-account"><table>
          <thead><tr><th>{t('月份','Month')}</th><th>{t('交易日','Sessions')}</th><th>{t('无成交日','Zero-trade days')}</th><th>{t('净损益（美元）','Net P&L (USD)')}</th><th>{t('收益率','Return')}</th></tr></thead>
          <tbody>{cash.monthly.map(row => <tr key={row.month}>
            <td>{row.month}</td><td>{fmt(row.sessions)}</td><td>{fmt(row.zeroTradeDays)}</td>
            <td>{fmt(row.netPnl)}</td><td>{pct(row.returnPct,4)}</td>
          </tr>)}</tbody>
        </table></div>
      </Details>}
      {!!cash?.invalidSessions.length && <Details title={t('无效交易日','Invalid sessions') + ' · ' + cash.invalidSessions.length}>
        {cash.invalidSessions.map(({date,reasons}) => <div className="row bt-line" key={date}>{date || '—'}<span>{reasons.join(', ')}</span></div>)}
      </Details>}
    </section>
    <section>
      <h2>{t('预测诊断（报价，未扣佣金）','Forecast diagnostics (quotes before fees)')}</h2>
      <Metrics items={[
        [t('决策次数','Decisions'), fmt(factor.decisions)], [t('有选股的决策','With selections'), fmt(factor.selected)],
        [t('入选边界并列','Cutoff ties'), fmt(factor.ties)], [t('样本不足','Insufficient names'), fmt(factor.insufficient)],
        [t('报价完整的选股决策','Fully priced selections'), fmt(rank.selectedMeasured)]
      ]}/>
      <div className="scroll bt-account"><table>
        <thead><tr><th>{t('报价口径','Quote basis')}</th><th>Rank IC</th><th>{t('入选平均收益','Selected mean return')}</th></tr></thead>
        <tbody>
          <tr><td>{t('卖价买入 → 买价卖出','Ask → bid')}</td><td>{fmt(rank.askToBid.rankIC)}</td><td>{pct(rank.askToBid.selectedMean,4)}</td></tr>
          <tr><td>{t('中间价 → 中间价','Midpoint → midpoint')}</td><td>{fmt(rank.midpoint.rankIC)}</td><td>{pct(rank.midpoint.selectedMean,4)}</td></tr>
        </tbody>
      </table></div>
    </section>
    <section>
      <h2>{t('回放统计','Replay activity')}</h2>
      <Metrics items={[
        [t('订单数','Orders'), fmt(m.orders)], [t('有成交的订单','Orders with fills'), fmt(m.filledOrders)],
        [t('持仓总数','Total positions'), fmt(m.positions)], [t('迭代次数','Iterations'), fmt(m.iterations)]
      ]}/>
    </section>
    {costs?.pnl && <section>
      <h2>{t('按实际回放成交量归因（美元）','Attribution on replayed fills (USD)')}</h2>
      <Metrics items={[
        [t('提交时中间价损益','Midpoint P&L at submission'), costs.pnl.midpoint],
        [t('买卖价差成本','Spread cost'), costs.pnl.spreadCost],
        [t('成交偏差成本','Fill deviation cost'), costs.pnl.fillVsQuoteCost],
        [t('取整成本','Rounding cost'), costs.pnl.roundingCost],
        [t('佣金前损益','Pre-commission P&L'), costs.pnl.beforeFees],
        [t('佣金','Commission'), costs.pnl.commission],
        [t('净损益','Net P&L'), costs.pnl.net]
      ]}/>
    </section>}
    {costs && <Details title={t('报价和成交记录','Quotes and fill examples')}><Fields value={costs}/></Details>}
    {execution && <Details title={t('执行明细','Execution details')}><Fields value={execution}/></Details>}
  </>
}

function ResolveCall({id,reload}:{id:string;reload:()=>void}) {
  const {t,lang} = useLang()
  const [busy,setBusy] = useState(false)
  const [error,setError] = useState('')
  async function submit(event:FormEvent<HTMLFormElement>) {
    event.preventDefault()
    const data = new FormData(event.currentTarget)
    setBusy(true)
    try {
      await request('/api/model-calls/'+encodeURIComponent(id)+'/resolve',{action:data.get('action')},undefined,String(data.get('token')).trim())
      reload()
    } catch(e) {
      setError(errorText(e,lang))
    } finally {setBusy(false)}
  }
  return <form className="stack" onSubmit={submit}>
    <strong>{t('等待处理模型调用','Awaiting model call resolution')} · {id}</strong>
    <div className="row">
      <select required name="action" aria-label={t('处理方式','Resolution')}>
        <option value="">{t('请先选择操作','Choose an action')}</option>
        <option value="retry">{t('重试，可能重复计费','Retry, possible duplicate charge')}</option>
        <option value="fail">{t('标记失败','Mark failed')}</option>
      </select>
      <label>{t('策略令牌','Strategy token')} <input type="password" required autoComplete="off" name="token"/></label>
      <button disabled={busy}>{t('确认','Confirm')}</button>
    </div>
    {error && <Notice error={error}/>}
  </form>
}
