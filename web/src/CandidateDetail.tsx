import { useState } from 'react'
import type { Candidate, Revision } from '../../src/method.ts'
import type { BenchmarkResult } from '../../src/factor-benchmark.ts'
import { Details, External, Fields, Icon, Metrics, Source, Status, fmt, link, pct, stamp, useLang } from './shared.tsx'
import { reasonText, type Run } from './research.ts'
import { comparisons, scoreSeries, type ScoreKey } from './candidate.ts'
import { leaderMarks } from '../../src/leader-marks.ts'
import './candidate.css'

type Props = { run: Run, row: Candidate }
const phases = ['discovery', 'confirmation'] as const
const metrics = [['ic', 'IC'], ['rank_ic', 'Rank IC']] as const

function ScoreChart({ row, run }: Props) {
  const { t } = useLang()
  const [key, setKey] = useState<ScoreKey>('scores')
  const [focus, setFocus] = useState('')
  const series = scoreSeries(row)
  const item = series.find(s => s.key === key) ?? series[0]
  if (!item) return null
  const titles = {
    scores: t('方向调整', 'Oriented'), rawScores: t('原始', 'Raw'),
    selectionScores: t('筛选 · 方向调整', 'Selection · oriented'),
    rawSelectionScores: t('筛选 · 原始', 'Selection · raw'),
  }
  const labels = { discovery: t('发现期', 'Discovery'), confirmation: t('确认期', 'Confirmation') }
  const limit = Math.max(...metrics.flatMap(([k]) => phases.map(p => Math.abs(item[p]?.[k] ?? 0)))) || 1
  return <section className="cd-scores">
    <div className="row">
      <h2>{t('两期评分', 'Phase scores')}</h2>
      <select aria-label={t('评分口径', 'Score set')} value={item.key} onChange={e => setKey(e.target.value as ScoreKey)}>
        {series.map(s => <option key={s.key} value={s.key}>{titles[s.key]}</option>)}
      </select>
    </div>
    {metrics.map(([metric, name]) => <div key={metric} className="cd-plot">
      <h3>{name}</h3>
      {phases.map(p => {
        const value = item[p]?.[metric], id = metric + p
        const width = Math.abs(value ?? 0) / limit * 50
        const label = name + ' · ' + labels[p] + ' ' + (value ?? '—')
        return <button type="button" key={p} className={'cd-bar cd-' + p} disabled={value == null}
          aria-label={label} onFocus={() => setFocus(id)} onBlur={() => setFocus('')}
          onMouseEnter={() => setFocus(id)} onMouseLeave={() => setFocus('')} onClick={() => setFocus(id)}>
          <span>{labels[p]}</span>
          <svg role="presentation" width="100%" height="22" viewBox="0 0 100 22" preserveAspectRatio="none">
            <path d="M0 11H100 M50 0V22" stroke="var(--line)" vectorEffect="non-scaling-stroke"/>
            {value != null && <rect x={value < 0 ? 50 - width : 50} y="6" height="10" width={width} fill="currentColor"/>}
          </svg>
          <span className="num">{fmt(value, 5)}</span>
          {focus === id && value != null && <span aria-hidden="true" className="cd-precise num">{value}</span>}
        </button>
      })}
    </div>)}
    <div className="cd-extra">
      <span></span><span>ICIR</span><span>Rank ICIR</span><span>MI</span>
      {phases.map(p => <div key={p}>
        <span>{labels[p]}</span>
        {['icir', 'rank_icir', 'mi'].map(k => <span key={k} className="num">{fmt(item[p]?.[k])}</span>)}
      </div>)}
    </div>
    {run.benchmarkWindows && <div className="small muted">
      {phases.map(p => {
        const range = run.benchmarkWindows?.[p]
        return range && <p key={p}>{labels[p]} · {stamp(range.startNs)} – {stamp(range.endExclusiveNs)} (UTC+8)</p>
      })}
    </div>}
  </section>
}

function Selection({ run, row }: Props) {
  const { t } = useLang()
  const last = run.generations.findLast(g => g.rows.some(r => r.id === row.id)
    || g.reasons[row.id] || g.selection.groups.some(group => group.ordered.includes(row.id)))
  const group = last?.selection.groups.find(g => g.ordered.includes(row.id))
  const reason = row.failure ?? last?.reasons[row.id]
  const revision = row.revisions.at(-1)
  const assessments = [
    [t('发现期对照', 'Discovery comparison'), row.discoveryBenchmark],
    [t('独立确认', 'Independent confirmation'), row.confirmation],
    [t('跨期对照', 'Two-phase comparison'), row.benchmark],
    [t('晋级评审', 'Promotion review'), row.promotion],
  ] as const
  return <section className="cd-selection">
    <h2>{t('筛选结果', 'Selection')}</h2>
    <div className="row">
      {revision && <Status value={revision.evaluationMode}/>}
      {row.direction && <span>{row.direction === 1 ? t('正向', 'Positive') : t('反向', 'Negative')}</span>}
      {group && <span>{t('组内排名', 'Group rank')} {group.ordered.indexOf(row.id) + 1} / {group.ordered.length}</span>}
      {group && <span>{group.signalKind === 'binary' ? t('二元信号', 'Binary signal') : t('连续信号', 'Continuous signal')}</span>}
    </div>
    {reason && <strong className={row.failure ? 'error' : ''}>{reasonText(reason, t)}</strong>}
    {row.detail && <p>{row.detail}</p>}
    {row.duplicateOf && <a href={link('research', run.id, row.duplicateOf)}>{t('重复候选', 'Duplicate of')} {row.duplicateOf}</a>}
    {assessments.map(([title, result]) => result && <div className="cd-verdict" key={title}>
      <div className="row"><span>{title}</span><Status value={result.status}/></div>
      {result.detail && <p className="small muted">{reasonText(result.detail, t)}</p>}
    </div>)}
  </section>
}

function PhasePair({ pair }: { pair: BenchmarkResult['comparisons'][number] }) {
  const { t } = useLang()
  return <div className="cd-pair">
    <Status value={pair.status}/>
    {pair.diagnostic && <span>{t('仅诊断', 'Diagnostic only')}</span>}
    {pair.reason && <p>{reasonText(pair.reason, t)}</p>}
    {pair.referenceFormula && <code>{pair.referenceFormula}</code>}
    <Metrics items={[
      [t('候选 Rank IC', 'Candidate Rank IC'), fmt(pair.candidate?.scores?.rank_ic, 6)],
      [t('对照 Rank IC', 'Reference Rank IC'), fmt(pair.reference?.scores?.rank_ic, 6)],
      ['Δ IC', fmt(pair.delta?.ic, 6)],
      [t('配对行数', 'Paired rows'), fmt(pair.coverage?.pairedRows)],
    ]}/>
    {pair.stability && <Details title={t('稳定性', 'Stability')}><Fields value={pair.stability}/></Details>}
  </div>
}

function LeaderReturns({ marks }: { marks: ReturnType<typeof leaderMarks> }) {
  const { t } = useLang()
  if (!phases.some(p => marks[p]?.topLongQuote || marks[p]?.topLongBar)) return null
  return <section className="cd-benchmarks">
    <h2>{t('排名第一组的平均收益', 'Mean return of top-ranked names')}</h2>
    <p className="small muted">{t(
      '每个有完整价格的决策时点等权，并列第一的股票平分权重。按报价或行情价格估算，未计佣金、实际成交和资金限制。',
      'Each fully priced decision has equal weight. Ties share the weight. These price comparisons omit commissions, actual fills and cash limits.'
    )}</p>
    <div className="cd-columns">{phases.map(phase => {
      const item = marks[phase]
      const top = item?.topLongQuote ?? item?.topLongBar
      if (!item || !top) return null
      return <div className="cd-pair" key={phase}>
        <h3>{phase === 'discovery' ? t('发现期', 'Discovery') : t('确认期', 'Confirmation')}</h3>
        <Metrics items={[
          [t('定向 Rank IC', 'Oriented Rank IC'), fmt(item.scores?.rank_ic, 6)],
          [t('价格完整 / 已选时点', 'Priced / selected'), fmt(top.measured) + ' / ' + fmt(top.decisions)],
        ]}/>
        {'meanAskToBid' in top ? <Metrics items={[
          [t('中间价', 'Midpoint'), pct(top.meanMidpoint, 4)],
          [t('卖价买入，买价卖出', 'Buy at ask, sell at bid'), pct(top.meanAskToBid, 4)],
        ]}/> : <Metrics items={[
          [t('收盘至收盘', 'Close to close'), pct(top.meanCloseToClose, 4)],
          ...('meanOpenToClose' in top ? [
            [t('收盘至次期开盘', 'Close to next open'), pct(top.meanGap, 4)],
            [t('开盘至收盘', 'Open to close'), pct(top.meanOpenToClose, 4)],
          ] as const : []),
        ]}/>}
      </div>
    })}</div>
  </section>
}

function Benchmarks({ run, row }: Props) {
  const { t } = useLang()
  const quality = row.discoveryBenchmark?.quality
  const pairs = comparisons(run.generations.flatMap(g => g.benchmarks ?? []), row.id)
  if (!pairs.size && !quality) return null
  return <section className="cd-benchmarks">
    <h2>{t('基准增益', 'Benchmark gains')}</h2>
    {quality && <Metrics items={[
      [t('最低增益', 'Minimum gain'), fmt(quality.minGain, 6)],
      [t('调整后增益', 'Adjusted gain'), fmt(quality.adjustedGain, 6)],
      [t('尝试次数', 'Trials'), fmt(quality.trials)],
    ]}/>}
    {!!pairs.size && <>
      <div className="cd-gains small muted">
        <span>{t('对照', 'Reference')}</span>
        <span>{t('发现期', 'Discovery')} Δ Rank IC</span>
        <span>{t('确认期', 'Confirmation')} Δ Rank IC</span>
      </div>
      {[...pairs].map(([id, pair]) => {
        const factor = run.factorLibrary?.selected.find(f => f.id === id)
        const title = id === 'control:price-level' ? t('价格水平', 'Price level') :
          id === 'control:one-step-return' ? t('单步收益率', 'One-step return') : factor?.name ?? id
        return <details key={id}>
          <summary className="cd-gains">
            <span><Icon name="chevron" size={14}/>{title}</span>
            {phases.map(p => <span key={p} className="num">{fmt(pair[p]?.delta?.rank_ic, 6)}</span>)}
          </summary>
          {factor?.libraryId && <a href={link('factors', factor.libraryId)}>{t('查看对照因子', 'View reference factor')}</a>}
          <div className="cd-columns">{phases.map(p => <div key={p}>
            <h3>{p === 'discovery' ? t('发现期', 'Discovery') : t('确认期', 'Confirmation')}</h3>
            {pair[p] ? <PhasePair pair={pair[p]}/> : '—'}
          </div>)}</div>
        </details>
      })}
    </>}
  </section>
}

function Definition({ revision }: { revision: Revision }) {
  const { t } = useLang()
  return <div className="cd-definition">
    <div className="row">
      <h2>{t('研究假设', 'Hypothesis')}</h2>
      {revision.libraryId && <a href={link('factors', revision.libraryId)}>{t('查看因子版本', 'View factor revision')} <Icon name="arrow" size={15}/></a>}
    </div>
    <p>{revision.hypothesis}</p>
    <pre>{revision.formula}</pre>
    {revision.rationale && <p>{revision.rationale}</p>}
    {revision.change && <p><strong>{t('本次修改', 'Change')} </strong>{revision.change}</p>}
    {!!revision.sources?.length && <div>
      <h3>{t('参考来源', 'Sources')}</h3>
      {revision.sources.map(s => <p key={s.id}><External href={s.url}>{s.title}</External></p>)}
    </div>}
    <Source code={revision.code}/>
    <Details title={t('输入与评估方案', 'Inputs and evaluation plan')}>
      <Fields value={revision.inputs}/>{revision.evaluationPlan && <Fields value={revision.evaluationPlan}/>}
    </Details>
  </div>
}

function Coverage({ row }: { row: Candidate }) {
  const { t } = useLang()
  const values = [row.coverage, row.confirmation?.coverage]
  if (!values.some(Boolean)) return null
  return <Details title={t('数据覆盖', 'Data coverage')}>
    <div className="cd-columns">{values.map((v, index) => v && <div key={index}>
      <h3>{index === 0 ? t('发现期', 'Discovery') : t('确认期', 'Confirmation')}</h3>
      <Metrics items={[
        [t('总行数', 'Scoring rows'), fmt(v.scoringRows)],
        [t('输入可用', 'Eligible rows'), fmt(v.eligibleRows)],
        [t('有效评分', 'Scored rows'), fmt(v.scoredRows)],
        [t('主动弃权率', 'Abstention rate'), pct(v.abstentionRate)],
        [t('输出缺失率', 'Missing output rate'), pct(v.outputMissingRate)],
        [t('独立区间', 'Independent blocks'), fmt(v.independentBlocks)],
      ]}/>
      <Details title={t('全部字段', 'All fields')}><Fields value={v}/></Details>
    </div>)}</div>
  </Details>
}

export default function CandidateDetail({ run, row }: Props) {
  const { t } = useLang()
  const current = row.revisions.at(-1)
  const rows = row.parents.length ? run.generations.flatMap(g => g.rows) : []
  const strategies = Object.values(run.strategies ?? {}).filter(s =>
    row.revisions.some(r => r.revisionId && s.bundle?.sourceCandidates.includes(r.revisionId)))
  return <article className="cd">
    <div className="cd-columns">
      <ScoreChart row={row} run={run}/>
      <Selection run={run} row={row}/>
    </div>
    <LeaderReturns marks={leaderMarks(run.generations.flatMap(g => g.benchmarks ?? []), row)}/>
    {current && <Definition revision={current}/>}
    {!!row.parents.length && <div className="row">
      <h3>{t('父因子', 'Parent factors')}</h3>
      {row.parents.map((id, i) => {
        const lib = row.revisions[0]?.parentLibraryIds?.[i]
        const parent = rows.find(r => r.id === id)
        const label = parent?.revisions.at(-1)?.name ?? id
        if (parent) return <a key={id} href={link('research', run.id, id)}>{label}</a>
        if (lib || /^(local|public):/.test(id)) return <a key={id} href={link('factors', lib ?? id)}>{label}</a>
        return <span key={id}>{label}</span>
      })}
    </div>}
    {!!strategies.length && <div className="row">
      <h3>{t('生成时参考该因子的回测', 'Backtests given this factor during generation')}</h3>
      {strategies.map(s => <a key={s.id} href={link('backtests', run.id, s.id)}>{s.plan?.title ?? s.id}</a>)}
    </div>}
    <Benchmarks run={run} row={row}/>
    <div>
      {!!row.reviews.length && <Details title={t('评审记录', 'Reviews') + ' · ' + row.reviews.length}>
        {row.reviews.map((r, i) => <div key={i} className="cd-review">
          <div className="row"><Status value={r.pass ? 'passed' : 'failed'}/><strong>{r.stage}</strong><span className="muted">{r.revisionId}</span></div>
          <p>{r.reason}</p>
        </div>)}
      </Details>}
      {row.revisions.length > 1 && <Details title={t('版本历史', 'Revision history') + ' · ' + row.revisions.length}>
        {row.revisions.slice().reverse().map((rev, i) => <Details key={rev.revisionId ?? i}
          title={[rev.revisionId, rev.name, rev.stage, !i && t('当前', 'Current')].filter(Boolean).join(' · ')}>
          <Definition revision={rev}/>
        </Details>)}
      </Details>}
      <Coverage row={row}/>
      <Details title={t('生成过程', 'Generation details')}>
        <p>{row.brief}</p>
        <Fields value={{ role: row.role, mode: row.mode, operation: row.operation, timingsMs: row.timingsMs, parentFallback: row.parentFallback }}/>
      </Details>
    </div>
  </article>
}
