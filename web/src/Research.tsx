import {useState} from 'react'
import {
  ArrowUpRight, ChevronRight, FileInput, FlaskConical,
  GitFork, Play, Plus, Search, Sparkles, Waves,
} from 'lucide-react'
import type {StudySummary, portfolioLibrary} from '../../src/studies'
import {readyFactor, type factorLibrary} from '../../src/factor-library'
import {validAccount, running, hasRunning, dates, filterStudies, inWorkspace, planningStopped} from './BacktestsData'
import {fmt, pct, short, link, stamp, type PageProps} from './client'
import {Feedback, PageTitle, StudyStatus, useLang, useResource, useTranslation} from './shared'
import {templates} from './ideas'
import {Composer} from './Composer'
import {Lineage} from './Lineage'
import {lineage} from './lineageLayout'
import './research.css'

export function Research(props: PageProps) {
  if (props.parts[0] === 'portfolios') return <Portfolios/>
  if (props.parts[0] === 'new') return <Composer {...props}/>
  if (props.parts[0] === 'signals' || props.parts[0] === 'factors') return <Signals id={props.parts[1]}/>
  return <Workspace backtests={props.parts[0] === 'backtests'}/>
}

function Workspace({backtests}: {backtests:boolean}) {
  const {t} = useLang()
  const list = useResource<{studies:StudySummary[]}>('/api/studies?compact=1', 12000, hasRunning)
  const studies = list.data?.studies ?? []
  const roots = studies.filter(s => inWorkspace(s,backtests))
  const priority = (s:StudySummary) => s.status==='blocked' ? 0 : running(s) ? 1 : 2
  roots.sort((a,b)=>priority(a)-priority(b))
  return <div className="workspace">
    <PageTitle title={backtests ? t('回测','Backtests') : t('研究台','Research desk')}>
      <div className="row">
        {backtests ? <a className="btn primary" href={link('new','replay')}><Play/>{t('新建回测','New backtest')}</a>
          : <a className="btn primary" href={link('new','research')}><Plus/>{t('新建研究','New research')}</a>}
      </div>
    </PageTitle>
    <Records backtests={backtests} studies={roots} titles={new Map(studies.map(s => [s.id,s.title]))} feedback={<Feedback {...list} retry={list.reload}/>} loaded={!!list.data}/>
    {!backtests && list.data && <Ideas expanded={!roots.length}/>}
  </div>
}

function Ideas({expanded}:{expanded:boolean}) {
  const {lang,t} = useLang()
  return <details className="examples" open={expanded || undefined}>
    <summary>{t('从研究示例开始','Start from an example')}</summary>
    <div className="ideas">{templates(lang).map(item=>
      <a key={item.id} href={link('new','research')+'?idea='+item.id} className="idea">
        <strong>{item.title}</strong>
        <span>{item.minutes} {t('分钟','min')} <ArrowUpRight size={15}/></span>
      </a>)}</div>
  </details>
}

function SearchBox({value, onChange, title}: {value:string; onChange:(q:string)=>void; title:string}) {
  return <label className="research-search"><Search size={16}/>
    <input type="search" value={value} onChange={e => onChange(e.target.value)} placeholder={title} aria-label={title}/>
  </label>
}

function Records({studies,feedback,loaded,backtests,titles}: {backtests:boolean; titles:Map<string,string|undefined>; studies: StudySummary[]; feedback:React.ReactNode; loaded:boolean}) {
  const {lang,t} = useLang()
  const [search,setSearch] = useState('')
  const [filter,setFilter] = useState('all')
  const ideas = templates(lang)
  const types = {
    generate: t('生成信号','New signal'), import: t('导入信号','Import'),
    research: t('自动研究','Research'), replay: t('回测','Backtest'),
  }
  const items = studies.map(s => {
    const related = s.factors?.map(id=>titles.get(id)).filter(Boolean).join(s.pairedObservation?' → ':' + ')
    const latest = s.rounds?.at(-1)?.factor
    const topic = ideas.find(i => s.query === i.query)?.title
    const title = s.title || s.search?.objective || related || topic || (latest && titles.get(latest)) ||
      (s.query === 'intraday stock returns' ? t('自定义研究','Custom research') : s.query) || types[s.action]
    return {...s,title}
  })
  const groups = {
    all:t('全部','All'), blocked:t('待处理','Blocked'), active:t('进行中','Running'),
    completed:t('已完成','Completed'), failed:t('失败','Failed'),
  }
  const matches = (s:StudySummary,key:string) => {
    if (key==='completed') return s.status==='ready' || s.status==='completed'
    if (key==='active') return running(s)
    return key==='all' || s.status===key
  }
  const [results,translation] = useTranslation((text,cache) => filterStudies(items,search,cache)
    .filter(s=>matches(s,filter)).map(s=>({...s,title:text(s.title)})))
  const [visible,setVisible]=useState(80)
  const filtered = search || filter!=='all'
  return <section>
    {!!studies.length && <div className="split section-title">
      <div className="tabs">
        {Object.entries(groups).map(([key,label])=>
          <button key={key} aria-pressed={filter===key} className={filter===key?'active':''} onClick={()=>setFilter(key)}>
            {label} <span>{studies.filter(s=>matches(s,key)).length}</span>
          </button>)}
      </div>
      <div className="record-tools">
        <SearchBox title={backtests ? t('搜索回测','Search backtests') : t('搜索研究','Search studies')} value={search} onChange={setSearch}/>
        {translation}
      </div>
    </div>}
    {loaded ? feedback : <div className="empty">{feedback}</div>}
    {loaded && <div className="record-list panel">
      {results.length ? results.slice(0,visible).map(item => {
        const Icon = {research:FlaskConical,generate:Sparkles,import:FileInput,replay:Play}[item.action]
        return <a className="record" key={item.id} href={link(backtests ? 'backtests' : 'research',item.id)}>
          <span className="record-symbol"><Icon size={18}/></span>
          <span className="record-name">{item.title}
            {item.search&&<small className="muted">{t('多因子组合','Portfolio')} · {item.search.branches} {t('分支','branches')} · {item.target}</small>}
            {!item.search && item.rounds && <small className="muted">
              {planningStopped(item) ? t('规划结束，未生成信号','Planning concluded without a signal') :
                t('轮次','Round')+' '+item.rounds.length+' / '+item.generations} · {item.target}</small>}
            {backtests && <small className="muted">{item.retrospective && <span className="badge warn">{t('回顾性','Retrospective')}</span>} {dates(item)} · {item.pairedObservation ? t('配对观察','Paired observation') : item.execute ? t('账户','Account') : t('信号','Signals')}</small>}
          </span>
          <span className="record-type small muted">{backtests ? item.target : types[item.action]}</span>
          <span className="record-time small muted">{stamp(item.createdAt)}</span>
          <span><StudyStatus status={item.status}/></span>
          <ChevronRight size={17}/>
        </a>
      }) : <div className="empty record-empty">

        <span>{filtered ? t('没有匹配的记录','No matches') : backtests ? t('暂无回测记录','No backtests yet') : t('写下研究想法，或从下方示例开始','Start with your own idea or pick an example below')}</span>
        {filtered && <button className="btn compact" onClick={()=>{setSearch('');setFilter('all')}}>{t('清除筛选','Clear filters')}</button>}
      </div>}
      {results.length>visible&&<button className="btn" onClick={()=>setVisible(v=>v+80)}>{t('加载更多','Load more')}</button>}
    </div>}
  </section>
}

function Signals({id}: {id?: string}) {
  const {t} = useLang()
  const list = useResource<{factors:ReturnType<typeof factorLibrary>}>('/api/factor-library')
  const access = useResource<{canImport:boolean}>('/api/strategy-targets')
  const [search,setSearch] = useState('')
  const [selection,select] = useState<string[]>([])
  const create = <a className="btn primary" href={link('new','generate')}><Plus/>{t('生成信号','New signal')}</a>
  const items = list.data?.factors ?? []
  const focus = id ? items.find(f => f.id === id) : undefined
  const graph = focus && lineage(items,focus.id)
  const [{matches,titles},translation] = useTranslation((text,cache) => {
    const matches = filterStudies(items,search,cache).map(item => ({...item,title:text(item.title) || item.id}))
    const titles = new Map<string,string>()
    for (const {factor} of graph?.nodes.values() ?? []) titles.set(factor.id,text(factor.title) || factor.id)
    return {matches,titles}
  })
  const ids = selection.join(',')
  return <div className="stack">
    <PageTitle title={t('信号库','Signals')}>
      {translation}
      {access.data?.canImport && <a className="btn" href={link('new','import')}><FileInput/>{t('导入','Import')}</a>}
      {!!items.length && !selection.length && create}
    </PageTitle>
    <Feedback {...list} retry={list.reload}/>
    {list.data && (!items.length ? <div className="empty">
      <span className="sprite folder" aria-hidden="true"/>{t('暂无信号','No saved signals')}{create}
    </div> : <>
      {focus && graph && <Lineage graph={graph} focus={focus} titles={titles}/>}
      <div className="split">
        <SearchBox value={search} onChange={setSearch} title={t('搜索信号','Search signals')}/>
        {!!selection.length && <div className="row">
          <button className="btn ghost" onClick={()=>select([])}>{t('取消选择','Clear')} ({selection.length})</button>
          <a className="btn" href={link('new','generate')+'?parents='+ids}><Sparkles/>{t('改进信号','Refine')}</a>
          <a className="btn primary" href={link('new','replay')+'?factors='+ids}><Play/>{t('回测','Backtest')}</a>
        </div>}
      </div>
      <div className="record-list panel">
        {!matches.length && <div className="empty">{t('没有匹配的信号','No matches')}</div>}
        {matches.map(item => <div className="signal-row" key={item.id}>
          <input type="checkbox" aria-label={item.title} checked={selection.includes(item.id)}
            onChange={e=>select(e.target.checked ? [...selection,item.id] : selection.filter(id => id !== item.id))}/>
          <a className="icon-btn" href={link('signals',item.id)} title={t('查看血缘','View lineage')}
            aria-label={t('查看血缘','View lineage')+' · '+(item.title || item.id)}><GitFork size={17}/></a>
          <a className="record" href={link('research',item.id)+'?from=signals'}>
            <span className="record-symbol"><Waves size={18}/></span>
            <span className="record-name">{item.title}</span>
            <span className="record-type muted">{t('版本','Version')} {item.generation}</span>
            <span className="record-time small muted">{stamp(item.createdAt)}</span>
            <span className="small">{t('回测','Backtests')} · {item.replays.length}</span>
            <ChevronRight size={17}/>
          </a>
        </div>)}
      </div>
    </>)}
  </div>
}

function Portfolios() {
  const {t}=useLang()
  const [search,setSearch]=useState('')
  const list=useResource<ReturnType<typeof portfolioLibrary>>('/api/portfolio-library',12000,
    groups=>groups.some(g=>g.runs.some(running)))
  const q=search.trim().toLowerCase()
  const groups=list.data?.filter(({signals,runs})=>
    signals.some(s=>[s.id,s.title].some(v=>v?.toLowerCase().includes(q))) ||
    runs.some(r=>[r.id,r.target,r.researchId].some(v=>v?.toLowerCase().includes(q))))
  return <div className="stack">
    <PageTitle title={t('组合库','Portfolios')}>
      <a className="btn primary" href={link('new','replay')}><Plus/>{t('新建组合回测','New portfolio backtest')}</a>
    </PageTitle>
    <Feedback {...list} retry={list.reload}/>
    {groups && <div className="split">
      <SearchBox value={search} onChange={setSearch} title={t('搜索信号、标的或编号','Search signals, targets or IDs')}/>
      <span className="muted">{groups.length} {t('个组合','portfolios')} · {groups.reduce((n,g)=>n+g.runs.length,0)} {t('次回测','backtests')}</span>
    </div>}
    {groups?.length===0 && <div className="empty">{q?t('没有匹配的组合','No matches'):t('选择两个或更多信号发起回测，组合将自动收录。','Backtest two or more signals to add a portfolio.')}</div>}
    {groups?.map(({signals,runs})=><section className="panel stack" key={runs[0].id}>
      <div className="split">
        <h2>{signals.length} {t('个信号','signals')} · {runs.length} {t('次回测','backtests')}</h2>
        <span className="small muted">{t('排名权重','Rank weights')} · {signals.map(s=>s.weight).join(' : ')}</span>
      </div>
      {signals.map(s=><a key={s.id} href={link('signals',s.id)}><span className="badge">{short(s.id)}</span> {s.title}</a>)}
      <div className="table-wrap"><table>
        <thead><tr><th>{t('回测区间','Period')}</th><th>{t('来源','Source')}</th><th>{t('标的','Target')}</th><th>{t('状态','Status')}</th>
          <th>{t('净损益','Net P&L')} · USD</th><th>{t('超额收益','Excess return')}</th><th>{t('年化夏普','Ann. Sharpe')}</th><th>{t('最大回撤','Max drawdown')}</th></tr></thead>
        <tbody>{runs.map(r=>{
          const a=validAccount(r.account)?r.account:undefined
          return <tr key={r.id}>
            <td><a href={link('backtests',r.id)}>{dates(r)} ↗</a><div className="muted small">{short(r.id)} · {r.execute?t('账户','Account'):t('仅信号','Signals only')}{r.retrospective && t(' · 回顾性',' · Retrospective')}</div></td>
            <td>{r.researchId ? <a href={link('research',r.researchId)} title={r.researchId}>
              {r.role==='holdout'?t('留出主组','Holdout selection'):r.role==='control'?t('留出对照','Holdout control'):
                r.role==='validation'?t('验证组','Validation'):t('自动研究','Research')} ↗
            </a> : t('手工回测','Manual')}</td>
            <td>{r.target}</td><td><StudyStatus status={r.status}/>{r.account&&!a&&t(' 账户无效',' Invalid account')}</td>
            <td>{fmt(a?.netPnl,2)}</td><td>{pct(a?.benchmark?.excessReturn,2)}<div className="muted small">{a?.benchmark?.name}</div></td>
            <td>{fmt(a?.annualizedSharpe,2)}</td><td>{pct(a?.maxDrawdown,2)}</td>
          </tr>
        })}</tbody>
      </table></div>
    </section>)}
  </div>
}
