import { memo, useEffect, useEffectEvent, useMemo, useState } from 'react'
import type { GenerationRecord, RunSummary } from '../../src/run-state.ts'
import { Back, Details, External, Fields, Icon, Metrics, Notice, Status, fmt, link, short, stamp, useApi, useLang, useMobile, type PageProps } from './shared.tsx'
import CandidateDetail from './CandidateDetail.tsx'
import { reportChanged, reportLabels, candidates, filterCandidates, finished, initialFilters, rankIC, reasonText, type Entry, type Filters, type Live, type Run } from './research.ts'
import type { FactorSummary } from '../../src/factor-library.ts'
import { Mode } from './Factors.tsx'
import './research.css'

function FirstRun() {
  const {t}=useLang()
  const library=useApi<{entries:FactorSummary[]}>('/api/factor-library?limit=4')
  return <div className="rs-first">
    <section>
      <div>
        <h2>{t('还没有研究任务','No research runs yet')}</h2>
        <p>{t('用 Agent 发起研究后，在这里跟踪候选因子的评分和独立确认结果。','Start a run with your agent to track candidate generation, scoring and independent confirmation here.')}</p>
        <a href={link('settings','runtime')}>{t('查看运行状态','View runtime status')} <Icon name="arrow" size={15}/></a>
      </div>
      <svg viewBox="0 0 320 148" aria-hidden="true" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round">
        <g stroke="#b6cbee" strokeDasharray="3 5"><path d="M12 39H300M12 73H300M12 107H300M72 18V130M156 18V130M240 18V130"/></g>
        <g stroke="#7c9fcf" strokeWidth="2"><path d="m15 68 31 18 26-12 25 7 35-27 24 5 28-22 33 8 23-18 28 14 34-19"/></g>
        <g strokeWidth="2.5"><path d="m15 107 31-12 26 12 25-33 35 15 24-20 28 7 33-19 23 15 28-30 34 12"/>
          <g fill="white"><circle cx="72" cy="107" r="4"/><circle cx="156" cy="69" r="4"/><circle cx="240" cy="72" r="4"/></g>
        </g>
        <g transform="translate(124 17)"><rect width="66" height="108" rx="9" fill="white" stroke="#b4c9e7"/>
          <path d="M23 21h20m-16 0v23L12 74q-5 12 7 12h28q12 0 7-12L39 44V21" strokeWidth="2.5"/>
          <path d="M20 61q7-5 14 0t12 0l8 13q5 12-7 12H19q-12 0-7-12z" fill="#dceafe" strokeWidth="2"/>
          <circle cx="35" cy="47" r="2" fill="#719fdf" stroke="none"/><circle cx="27" cy="72" r="2"/><circle cx="40" cy="77" r="1.5"/>
        </g>
      </svg>
    </section>
    <header className="rs-between">
      <h2>{t('因子库','Factor library')}</h2>
      <a href={link('factors')}>{t('浏览因子库','Browse factor library')} <Icon name="arrow" size={15}/></a>
    </header>
    {library.error && <Notice error={library.error} retry={library.reload}/>}
    {library.data?.entries.map(f=><a className="rs-reference" key={f.id} href={link('factors',f.id)}>
      <strong>{f.name}</strong><Mode mode={f.evaluationMode}/><code>{f.formula}</code><Icon name="chevron" size={16}/>
    </a>)}
  </div>
}

export default function Research({ parts }: PageProps) {
  const { t } = useLang()
  const mobile = useMobile()
  const [search, setSearch] = useState('')
  const [state, setState] = useState('')
  const { data: runs, loading, error, reload } = useApi<RunSummary[]>('/api/runs', 15000)
  const [pinned, setPinned] = useState('')
  const preferred = runs?.find(run => run.status === 'running')?.id ?? runs?.[0]?.id
  const id = parts[1] || (!mobile && (pinned || preferred))
  useEffect(() => {
    if (!mobile && !parts[1] && !pinned && preferred) setPinned(preferred)
  }, [mobile, parts[1], pinned, preferred])
  const title = t('研究任务', 'Research runs')
  const term = search.trim().toLowerCase()
  const items = runs?.filter(run => {
    return (!state || (state === 'active' ? !finished(run.status) : run.status === state)) &&
      [run.direction, run.id, run.preset].some(s => s.toLowerCase().includes(term))
  })
  if (items) items.sort((a, b) => Number(b.status === 'running') - Number(a.status === 'running'))
  if (!parts[1] && !runs?.length) return <div className="page rs-home">
    <h1>{title}</h1>
    {error ? <Notice error={error} retry={reload}/> : loading || !runs ? <Notice loading/> :
      <FirstRun/>}
  </div>
  return <div className="split">
    {(!mobile || !id) && <aside className="rail rs-list" aria-label={title}>
      <div className="rs-list-head">
        <div className="rs-between">
          {mobile ? <h1>{title}</h1> : <h2>{title}</h2>}
          <button type="button" className="ghost" onClick={reload} aria-label={t('刷新研究列表', 'Refresh runs')}><Icon name="refresh" size={16}/></button>
        </div>
        <input type="search" placeholder={t('搜索方向或编号', 'Search direction or ID')} aria-label={t('搜索研究任务', 'Search runs')} value={search} onChange={e => setSearch(e.target.value)}/>
        <div className="rs-between">
          <select aria-label={t('任务状态', 'Run status')} value={state} onChange={e => setState(e.target.value)}>
            <option value="">{t('全部状态', 'All statuses')}</option>
            <option value="active">{t('未结束', 'Active')}</option>
            <option value="completed">{t('已完成', 'Completed')}</option>
            <option value="failed">{t('失败', 'Failed')}</option>
            <option value="stopped">{t('已停止', 'Stopped')}</option>
          </select>
          <span className="small muted">{items?.length ?? '—'} {t('项', 'runs')}</span>
        </div>
      </div>
      {error && <Notice error={error} retry={reload}/>}
      {loading && !runs && <Notice loading/>}
      {items?.map(run => <a key={run.id} href={link('research', run.id)} className={'item rs-run' + (mobile && run.status === 'running' ? ' rs-active' : '') + (run.id === id ? ' active' : '')} aria-current={run.id === id ? 'page' : undefined}>
        <span className="rs-between"><Status value={run.status}/><span className="small muted">{stamp(run.created)}</span></span>
        <strong>{run.direction || t('未指定研究方向', 'Open research')}</strong>
        <span className="rs-between small muted"><span className="num">{short(run.id)}</span>{run.preset} · G{run.current}</span>
      </a>)}
      {!items?.length && runs && <Notice>{t('没有匹配的研究任务', 'No matching runs')}</Notice>}
    </aside>}
    {id && <RunPage key={id} id={id} candidate={parts[2]} refreshList={reload} pinned={pinned}/>}
  </div>
}

function RunPage({ id, candidate, refreshList, pinned }: { id: string; candidate?: string; refreshList: () => void; pinned: string }) {
  const { t } = useLang()
  const mobile = useMobile()
  const path = '/api/runs/' + encodeURIComponent(id)
  const { data: run, error, reload } = useApi<Run>(path)
  const [live, setLive] = useState<Live>()
  const [offline, setOffline] = useState(false)
  const [reconnect, setReconnect] = useState(0)
  const [filters, setFilters] = useState(initialFilters)
  const [section, setSection] = useState('candidates')
  const entries = useMemo(() => run ? candidates(run) : [], [run])
  const onSnapshot = useEffectEvent((next: Live) => {
    const prev = live ?? run
    if (!prev) return
    if (prev.status !== next.status || prev.current !== next.current) refreshList()
    if (reportChanged(prev, next)) reload()
    setLive(next)
  })
  // The stream carries progress only. Keep the report and the user's selection intact.
  const ready = !!run
  useEffect(() => {
    if (!ready) return
    const events = new EventSource(path + '/events')
    events.onmessage = event => {
      setOffline(false)
      onSnapshot(JSON.parse(event.data))
    }
    events.onerror = () => setOffline(true)
    return () => events.close()
  }, [path, ready, reconnect])
  const returnToList = !mobile && id === pinned && history.state?.previous === link('research')
  const back = candidate ? <Back href={returnToList ? link('research') : link('research', id)}>{t('返回研究', 'Back to run')}</Back>
    : mobile && <Back href={link('research')}>{t('研究任务', 'Research runs')}</Back>
  const status = live ?? run
  const match = candidate && entries.find(item => item.row.id === candidate)
  const children = useMemo(() => candidate ? entries.filter(item => item.row.parents.includes(candidate)) : [], [entries, candidate])
  const warnings = <>
    {offline && <Notice retry={() => setReconnect(n => n + 1)}>{t('实时更新已断开', 'Live updates disconnected')}</Notice>}
    {error && <Notice error={error} retry={reload}/>}
  </>
  if (!run || !status) return <div className="page stack">{back}{warnings}{!error && <Notice loading/>}</div>
  if (candidate) return <div className="page stack rs-report">
    {back}{warnings}
    {match ? <>
      <header className="rs-heading">
        <div className="row small muted"><span className="num">G{match.generation} · {match.row.id}</span>
          {match.elite && <strong className="success">{t('精英', 'Elite')}</strong>}
          {match.row.confirmation && <Status value={match.row.confirmation.status}/>}
        </div>
        <h1>{match.revision?.name || match.row.role || candidate}</h1>
      </header>
      {!!children.length && <Details title={t('衍生候选', 'Derived candidates') + ' · ' + children.length}>
        <div className="rs-heading">{children.map(item => <a key={item.row.id} href={link('research', run.id, item.row.id)}>
          <span className="num">{item.row.id}</span> · {item.revision?.name ?? item.row.role}
        </a>)}</div>
      </Details>}
      <CandidateDetail key={candidate} run={run} row={match.row}/>
    </> : <Notice>{t('当前报告中没有该候选。', 'This candidate is unavailable in the current report.')}</Notice>}
  </div>
  return <div className="page stack rs-report">
    {back}{warnings}
    <header className="rs-heading">
      <div className="rs-between">
        <div className="row small muted"><Status value={status.status}/><span className="num">{short(id)}</span> {stamp(run.created)}</div>
        <a className="button" href={path + '/export'} download><Icon name="download" size={16}/>{t('导出因子', 'Export factors')}</a>
      </div>
      <h1 className="rs-direction">{run.input.direction || t('未指定研究方向', 'Open research')}</h1>
      {run.input.direction.length > 130 && <Details title={t('完整研究方向', 'Full research direction')}>
        <p className="rs-long">{run.input.direction}</p>
      </Details>}
      <div className="row muted small">
        <span>{run.model}</span> · <span>{run.preset}</span> · <span>{t('预测', 'Horizon')} {run.input.horizon} min</span>
        <span>· {t('模型调用', 'Model calls')} {fmt(status.modelSubmissions)} / {fmt(run.input.rules.maxModelCalls)}</span>
        {status.stopReason && <span>{reasonText(status.stopReason, t)}</span>}
      </div>
    </header>
    {status.cleanupPending && <Notice>{t('正在释放研究资源…', 'Releasing research resources…')}</Notice>}
    {status.error && <Notice error={reasonText(status.error, t)}/>}
    {status.blockedReason && <Notice>{status.blockedReason} {status.blockedCallId}</Notice>}
    {!finished(status.status) && <Progress status={status}/>}
    <div className="tabs">
      {[['candidates', t('候选因子', 'Candidates')], ['report', t('研究报告', 'Run report')], ['sources', t('研究来源', 'Sources')]].map(([key, name]) =>
        <button key={key} type="button" className={section === key ? 'active' : ''} aria-pressed={section === key} onClick={() => setSection(key)}>{name}</button>)}
    </div>
    {section === 'report' ? <Report run={run} status={status}/> : section === 'sources' ? <Sources run={run}/> :
      <CandidateTable run={run} entries={entries} filters={filters} setFilters={setFilters}/>}
  </div>
}

function Progress({ status }: { status: Run | Live }) {
  const { t } = useLang()
  const { progress, current, limit } = status
  const stages = {
    generation: t('生成', 'Generating'), preflightWait: t('等待检查', 'Waiting'), preflight: t('检查', 'Checking'),
    review: t('评审', 'Review'), repair: t('修订', 'Repair'), reviewRepair: t('复审', 'Re-review'), factorScoring: t('评分', 'Scoring'),
  }
  const active = Object.entries(progress?.active ?? {})
  const counts = new Map<keyof typeof stages, number>()
  for (const [, { stage }] of active) counts.set(stage, (counts.get(stage) ?? 0) + 1)
  return <section className="panel rs-heading">
    <div className="rs-between"><strong>{t('代次', 'Generation')} {current + 1} / {limit} · G{current}</strong>
      {progress && <span className="num">{progress.completed} / {progress.total}</span>}
    </div>
    {progress && <>
      <progress value={progress.completed} max={progress.total || 1} aria-label={t('本代候选进度', 'Generation progress')}/>
      <div className="row small muted">
        {progress.promotion && <span>{t('晋级评审', 'Promotion review')} {progress.promotion.completed} / {progress.promotion.total}</span>}
        {Array.from(counts, ([stage, count]) => <span key={stage}>{stages[stage]} · {count}</span>)}
      </div>
      {!!active.length && <Details title={t('正在处理的候选', 'Active candidates')}>
        <div className="row small">{active.map(([id, { stage }]) => <span key={id}>{id} · {stages[stage]}</span>)}</div>
      </Details>}
    </>}
  </section>
}

function Generations({ generations, selected, select }: {
  generations: GenerationRecord[]; selected: string; select: (id: string) => void
}) {
  const { t } = useLang()
  const [hover, setHover] = useState<number>()
  const groups = generations.map(({ index, rows }) => ({
    index, total: rows.length, scored: rows.filter(row => Number.isFinite(rankIC(row))).length,
  }))
  const max = Math.max(1, ...groups.map(g => g.total))
  const focus = groups.find(g => g.index === hover) ?? groups.find(g => String(g.index) === selected) ?? groups.at(-1)!
  const caption = ({ index, total, scored }: typeof focus) => `G${index} · ${scored} / ${total} ${t('有 Rank IC', 'with Rank IC')}`
  if (groups.length === 1) return <div className="rs-single">
    <span className="small muted">{caption(focus)}</span>
    <progress aria-label={caption(focus)} value={focus.scored} max={focus.total || 1}/>
  </div>
  return <section className="rs-chart" aria-label={t('按代筛选', 'Filter by generation')}>
    <div className="rs-between">
      <h3>{t('每代新增候选', 'New candidates by generation')}</h3>
      <span className="small muted">{caption(focus)}</span>
    </div>
    <div className="rs-bars" onMouseLeave={() => setHover(undefined)}>
      {groups.map(group => {
        const key = String(group.index)
        return <button type="button" key={key} aria-label={caption(group)} aria-pressed={key === selected}
          onClick={() => select(key === selected ? '' : key)} onFocus={() => setHover(group.index)}
          onBlur={() => setHover(undefined)} onMouseEnter={() => setHover(group.index)}>
          <span className="rs-bar"><span style={{ '--ratio': 100 * group.total / max + '%' } as React.CSSProperties}>
            <span style={{ '--ratio': 100 * group.scored / (group.total || 1) + '%' } as React.CSSProperties}/>
          </span></span>
          <span className="small num">G{key}</span>
          <span className="rs-amount num">{group.scored}/{group.total}</span>
        </button>
      })}
    </div>
  </section>
}

const pageSize = 25
const CandidateTable = memo(function CandidateTable({ run, entries, filters, setFilters }: {
  run: Run; entries: Entry[]; filters: Filters; setFilters: (value: Filters) => void
}) {
  const { t } = useLang()
  const update = (changes: Partial<Filters>) => setFilters({ ...filters, page: 0, ...changes })
  const rows = useMemo(() => filterCandidates(entries, filters), [entries, filters])
  const totals = [
    ['', t('候选总数', 'Candidates'), entries.length],
    ['shortlist', t('入围确认', 'Shortlisted'), run.confirmationShortlist?.length],
    ['passed', t('确认通过', 'Passed'), run.measurements?.passed],
    ['elite', t('精英因子', 'Elites'), entries.filter(e => e.elite).length],
  ] as const
  const pages = Math.ceil(rows.length / pageSize)
  const page = Math.min(filters.page, Math.max(0, pages - 1))
  function goToPage(page: number) {
    update({ page })
    document.getElementById('research-results')?.scrollIntoView({ block: 'start' })
  }
  if (!entries.length) return <Notice>{finished(run.status) ? t('本次研究没有生成候选。', 'This run produced no candidates.') :
    t('第一代完成后，候选和得分会自动出现。', 'Candidates and scores appear when the first generation finishes.')}</Notice>
  return <>
    <div className="rs-counters">
      {totals.map(([key, label, value]) => <button key={key} type="button" aria-pressed={filters.status === key}
        onClick={() => setFilters({ ...initialFilters, status: key })}>
        <span>{label}</span><strong>{fmt(value, 0)}</strong>
      </button>)}
    </div>
    <div className="rs-analysis">
    <Generations generations={run.generations} selected={filters.generation} select={generation => update({ generation })}/>
    <section className="rs-results" id="research-results">
      <div className="rs-filters">
        <input type="search" value={filters.search} onChange={e => update({ search: e.target.value })}
          placeholder={t('搜索名称、公式或编号', 'Search name, formula or ID')} aria-label={t('搜索候选', 'Search candidates')}/>
        <select aria-label={t('代次', 'Generation')} value={filters.generation} onChange={e => update({ generation: e.target.value })}>
          <option value="">{t('所有代次', 'All generations')}</option>
          {run.generations.map(g => <option key={g.index} value={g.index}>G{g.index}</option>)}
        </select>
        <select aria-label={t('评估模式', 'Evaluation mode')} value={filters.mode} onChange={e => update({ mode: e.target.value })}>
          <option value="">{t('所有模式', 'All modes')}</option>
          <option value="time_series">{t('时间序列', 'Time series')}</option>
          <option value="cross_sectional">{t('横截面', 'Cross-sectional')}</option>
        </select>
        <select aria-label={t('筛选条件', 'Candidate filter')} value={filters.status} onChange={e => update({ status: e.target.value })}>
          <option value="">{t('全部候选', 'All candidates')}</option>
          {totals.slice(1).map(([key, label]) => <option key={key} value={key}>{label}</option>)}
          <option value="parent">{t('亲本', 'Parents')}</option>
          <option value="scored">{t('有 Rank IC', 'With Rank IC')}</option>
          <option value="failed">{t('失败', 'Failed')}</option>
        </select>
        <select aria-label={t('候选排序', 'Sort candidates')} value={filters.sort} onChange={e => update({ sort: e.target.value })}>
          <option value="order">{t('入围优先', 'Shortlist first')}</option>
          <option value="rank">{t('筛选 Rank IC ↓', 'Selection Rank IC ↓')}</option>
          <option value="ic">IC ↓</option>
          <option value="confirmation">{t('确认 Rank IC ↓', 'Holdout Rank IC ↓')}</option>
        </select>
      </div>
      <div className="rs-between">
        <span className="small muted">{rows.length} / {entries.length} {t('个候选', 'candidates')}</span>
        {filters !== initialFilters && <button className="ghost small" type="button" onClick={() => setFilters(initialFilters)}>{t('重置筛选', 'Reset filters')}</button>}
      </div>
      {rows.length ? <table className="rs-table">
        <thead><tr>
          <th>{t('候选因子', 'Candidate')}</th><th>{t('筛选', 'Selection')} Rank IC</th>
          <th>IC</th><th>{t('确认', 'Holdout')} Rank IC</th><th>{t('结果', 'Outcome')}</th>
        </tr></thead>
        <tbody>{rows.slice(page * pageSize, (page + 1) * pageSize).map(entry => {
          const { row, revision, order, elite, parent, reason } = entry
          const mode = revision?.evaluationMode
          const outcome = row.failure || reason
          return <tr key={row.id}>
            <td><a href={link('research', run.id, row.id)}>{revision?.name || row.role || row.id}</a>
              <div className="small muted"><span className="num">{row.id}</span>
                {mode && ' · ' + (mode === 'time_series' ? t('时序', 'Time series') : t('横截面', 'Cross-sectional'))}
                {order && <span className="rs-order"> · {t('入围', 'Shortlist')} #{order}</span>}
              </div>
            </td>
            <td className="num" data-label={t('筛选 Rank IC', 'Selection Rank IC')}>{fmt(rankIC(row))}</td>
            <td className="num" data-label="IC">{fmt(row.scores?.ic)}</td>
            <td className="num" data-label={t('确认 Rank IC', 'Holdout Rank IC')}>{fmt(row.confirmation?.scores?.rank_ic)}</td>
            <td className="small">
              {elite ? <strong className="success">{t('精英', 'Elite')}</strong>
                : outcome ? <span className={row.failure ? 'error' : 'muted'} title={outcome}>{reasonText(outcome, t)}</span>
                : order && row.confirmation ? <Status value={row.confirmation.status}/>
                : parent ? t('亲本', 'Parent') : '—'}
            </td>
          </tr>
        })}</tbody>
      </table> : <Notice>{t('没有匹配的候选', 'No matching candidates')}</Notice>}
      {pages > 1 && <div className="rs-between">
        <button type="button" disabled={!page} onClick={() => goToPage(page - 1)}>{t('上一页', 'Previous')}</button>
        <span className="num muted">{page + 1} / {pages}</span>
        <button type="button" disabled={page + 1 >= pages} onClick={() => goToPage(page + 1)}>{t('下一页', 'Next')}</button>
      </div>}
    </section>
    </div>
  </>
})

function Report({ run, status }: { run: Run; status: Live | Run }) {
  const { t } = useLang()
  const { input, benchmarkWindows, strategies, measurements, generations } = run
  const coverage = run.discoveryCoverage ?? run.coverage
  return <div className="stack">
    <section className="panel rs-heading">
      <h2>{t('研究范围', 'Research scope')}</h2>
      <Metrics items={[
        [t('起始时间', 'Start'), stamp(input.start, true)], [t('结束时间', 'End'), stamp(input.end, true)],
        [t('预测时长', 'Horizon'), input.horizon + ' min'],
        [t('评估模式', 'Evaluation mode'), input.evaluationMode ? <Status value={input.evaluationMode}/> : t('按候选决定', 'Per candidate')],
      ]}/>
      {benchmarkWindows && <div className="rs-windows">
        {(['discovery', 'confirmation'] as const).map(key => {
          const window = benchmarkWindows[key]
          return <div className="rs-between" key={key}>
            <strong>{key === 'discovery' ? t('发现期', 'Discovery') : t('确认期', 'Holdout')}</strong>
            <span className="num small">{window ? stamp(window.startNs, true) + ' – ' + stamp(window.endExclusiveNs, true) :
              benchmarkWindows.confirmationFailure || '—'}</span>
          </div>
        })}
      </div>}
      {coverage && <Metrics items={[
        [t('发现期品种数', 'Discovery instruments'), fmt(coverage.instruments)],
        [t('观测行数', 'Observations'), fmt(coverage.rows)],
        [t('决策行数', 'Decision rows'), fmt(coverage.decisionRows)],
        ...reportLabels(coverage, input.evaluationMode).map(({ panel, rows, target }) => [
          panel ? t('决策标签行数', 'Decision label rows') : t('行情标签行数', 'Native label rows'),
          <>{fmt(rows)}{target && <div className="small muted">{target}</div>}</>,
        ] as const),
      ]}/>}
    </section>
    <h2>{t('执行概况', 'Execution')}</h2>
    <Metrics items={[
      [t('已完成代数', 'Generations'), generations.length + ' / ' + run.limit],
      [t('候选提交', 'Candidate submissions'), status.candidateSubmissions + ' / ' + input.rules.maxCandidates],
      [t('模型调用', 'Model submissions'), status.modelSubmissions + ' / ' + input.rules.maxModelCalls],
      [t('独立实现', 'Distinct implementations'), fmt(measurements?.distinctImplementations)],
      [t('模型尝试', 'Model attempts'), fmt(status.modelAttempts)],
      [t('可能重复计费', 'Possible duplicate charges'), fmt(status.possibleDuplicateCharges)],
      [t('用量完整', 'Usage complete'), <Fields value={status.usageComplete}/>],
      [t('候选并发', 'Parallelism'), status.parallelOverride === null ? t('自动', 'Automatic') : status.parallelOverride ?? input.rules.parallel ?? t('自动', 'Automatic')],
    ]}/>
    {strategies && Object.keys(strategies).length > 0 && <section className="rs-heading">
      <h2>{t('关联回测', 'Related backtests')}</h2>
      {Object.values(strategies).map(s => <a className="rs-between" key={s.id} href={link('backtests', run.id, s.id)}>
        {s.plan?.title || short(s.id)}<Status value={s.status}/>
      </a>)}
    </section>}
    {generations.length > 0 && <section>
      <h2>{t('逐代记录', 'Generations')}</h2>
      {generations.map(g => <Generation key={g.index} runId={run.id} generation={g}/>)}
    </section>}
    <section>
      <Details title={t('研究参数', 'Run parameters')}><Fields value={{ id: run.id, ...input }}/></Details>
      <Details title={t('角色与模型', 'Roles and models')}>
        {Object.entries(run.profiles).map(([role, model]) => <div className="rs-between" key={role}>
          <strong>{role}</strong><span>{[model.model, model.effort, model.serviceTier].filter(Boolean).join(' · ')}</span>
        </div>)}
      </Details>
      {coverage && <Details title={t('数据覆盖', 'Data coverage')}><Fields value={coverage}/></Details>}
      {run.confirmationCoverage && <Details title={t('确认期覆盖', 'Holdout coverage')}><Fields value={run.confirmationCoverage}/></Details>}
      {(run.discoveryExposure || run.exposure) && <Details title={t('与历史区间的重叠', 'Historical window overlap')}>
        <Fields value={{ discovery: run.discoveryExposure, confirmation: run.exposure }}/>
      </Details>}
    </section>
  </div>
}

function Generation({ runId, generation: g }: { runId: string; generation: GenerationRecord }) {
  const { t } = useLang()
  return <Details title={<>G{g.index} · {g.exploratory ? t('探索', 'Discovery') : t('最终筛选', 'Final selection')} · {g.rows.length} {t('新增候选', 'new candidates')}</>}>
    <div className="stack">
      <Metrics items={[[t('开始', 'Started'), stamp(g.startedAt)], [t('用时', 'Duration'), g.timingsMs.wall == null ? '—' : fmt(g.timingsMs.wall / 1000, 1) + ' s'],
        [t('亲本', 'Parents'), g.parents.length], [t('精英', 'Elites'), g.elites.length]]}/>
      {Object.entries(g.failures).map(([code, count]) => <p className="error" key={code}>{reasonText(code, t)} × {count}</p>)}
      {g.selection.groups.map(group => <div key={group.mode + group.signalKind} className="rs-heading">
        <div className="row">
          <Status value={group.mode}/>{group.signalKind === 'binary' ? t('二元信号', 'Binary') : t('连续信号', 'Continuous')}
          {group.rankingMetric === 'pairedGain' && <span className="muted">{t('按配对增益排名', 'Ranked by paired gain')}</span>}
        </div>
        <div className="row">{group.ordered.map(id => <a className="num" key={id} href={link('research', runId, id)}>{id}</a>)}</div>
      </div>)}
      <div>
        <Details title={t('研究分工', 'Research briefs')}><Fields value={g.lead.briefs}/></Details>
        <Details title={t('组内筛选', 'Group selection')}><Fields value={g.selection}/></Details>
        <Details title={t('反馈样本', 'Feedback sample')}><Fields value={g.feedback.sample}/></Details>
        {g.modelCalls && <Details title={t('模型调用', 'Model calls')}><Fields value={g.modelCalls}/></Details>}
      </div>
    </div>
  </Details>
}

function Sources({ run }: { run: Run }) {
  const { t } = useLang()
  const { factorLibrary, parentSelection } = run
  const searches = [...(run.webSearches ?? []), ...(run.researchSearches ?? [])]
  if (!searches.length && !factorLibrary?.selected.length && !factorLibrary?.skipped.length && !parentSelection)
    return <Notice>{t('本次研究没有记录外部来源或亲本。', 'No external sources or parents recorded for this run.')}</Notice>
  return <div className="stack">
    {parentSelection && <Details title={t('指定亲本', 'Requested parents')}><Fields value={parentSelection}/></Details>}
    {!!factorLibrary?.selected.length && <>
      <h2>{t('基准因子', 'Baseline factors')}</h2>
      {factorLibrary.selected.map(factor => <section className="rs-heading" key={factor.id}>
        <h3>{factor.libraryId ? <a href={link('factors', factor.libraryId)}>{factor.name}</a> : factor.name}</h3>
        <p className="num small">{factor.formula}</p>
        <p className="muted">{factor.reason}</p>
        {factor.provenance.map((source, i) => <div key={i} className="small">
          <External href={source.reference || source.location}>{source.citation || source.reference || source.location}</External>
        </div>)}
      </section>)}
    </>}
    {!!factorLibrary?.skipped.length && <Details title={t('未选用的来源', 'Skipped sources') + ' · ' + factorLibrary.skipped.length}><Fields value={factorLibrary.skipped}/></Details>}
    {!!searches.length && <section>
      <h2>{t('公开检索', 'Public searches')}</h2>
      {searches.map((search, i) => <Details key={i} title={<>G{search.generation} · {search.provider} · {search.query}</>}>
        <div className="rs-heading">
          <div className="rs-between">
            <strong>{search.found} {t('条结果', 'results')}</strong>
            {'candidateId' in search && typeof search.candidateId === 'string' && <a href={link('research', run.id, search.candidateId)}>{search.candidateId}</a>}
          </div>
          {search.error && <p className="error">{search.error}</p>}
          {search.urls.map(url => <External key={url} href={url}>{url}</External>)}
        </div>
      </Details>)}
    </section>}
  </div>
}
