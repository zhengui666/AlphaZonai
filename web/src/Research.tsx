import {useState} from 'react'
import {
  ArrowUpRight, ChevronRight, CircleCheck, Clock3, FileInput, FlaskConical,
  GitFork, Layers3, ListFilter, Play, Plus, RefreshCw, Search, Sparkles, Timer, Waves,
} from 'lucide-react'
import type {StudySummary} from '../../src/studies'
import {readyFactor, type factorLibrary} from '../../src/factor-library'
import {running, hasRunning, dates, filterStudies, inWorkspace} from './BacktestsData'
import {link, stamp, type PageProps} from './client'
import {Feedback, PageTitle, StudyStatus, useLang, useResource, useTranslation} from './shared'
import {templates} from './ideas'
import {Composer} from './Composer'
import {Lineage} from './Lineage'
import {lineage} from './lineageLayout'
import './research.css'

export function Research(props: PageProps) {
  if (props.parts[0] === 'new') return <Composer {...props}/>
  if (props.parts[0] === 'signals' || props.parts[0] === 'factors') return <Signals id={props.parts[1]}/>
  return <Workspace backtests={props.parts[0] === 'backtests'}/>
}

function Workspace({backtests}: {backtests:boolean}) {
  const {t} = useLang()
  const list = useResource<{studies:StudySummary[]}>('/api/studies?compact=1', 12000, hasRunning)
  const studies = list.data?.studies ?? []
  const roots = studies.filter(s => inWorkspace(s,backtests))
  const total = (n:number) => list.data ? n : '—'
  return <div className="workspace">
    <section className="observatory">
      <h1>{backtests ? t('回测工作台','Backtests') : t('研究工作台','Research desk')}</h1>
      <div className="totals">
        <span><Clock3/>{t('进行中','Running')} <b>{total(roots.filter(running).length)}</b></span>
        <span><CircleCheck/>{t('已完成','Completed')} <b>{total(roots.filter(s => ['ready','completed'].includes(s.status)).length)}</b></span>
        <a href={link('signals')}><Layers3/>{t('信号','Signals')} <b>{total(studies.filter(readyFactor).length)}</b></a>
      </div>
      <div className="row">
        {backtests ? <a className="btn primary" href={link('new','replay')}><Play/>{t('新建回测','New backtest')}</a>
          : <a className="btn primary" href={link('new','research')}><Plus/>{t('新建研究','New research')}</a>}
      </div>
    </section>
    {!backtests && <Ideas/>}
    <Records backtests={backtests} studies={roots} titles={new Map(studies.map(s => [s.id,s.title]))} feedback={<Feedback {...list} retry={list.reload}/>} loaded={!!list.data}/>
  </div>
}

function Ideas() {
  const {lang,t} = useLang()
  const [offset, setOffset] = useState(0)
  const items = templates(lang)
  return <section>
    <div className="split section-title">
      <h2>{t('快速开始','Quick start')}</h2>
      <button className="shuffle" onClick={() => setOffset((offset+3) % items.length)}><RefreshCw size={15}/>{t('换一组','Shuffle')}</button>
    </div>
    <div className="ideas">
      {items.slice(offset,offset+3).map(item =>
        <a key={item.id} href={link('new','research')+'?idea='+item.id} className={'idea '+item.id}>
          <span className="sprite" aria-hidden="true"/>
          <div>
            <h3>{item.title}</h3>
            <span className="idea-meta"><Timer size={14}/>{item.minutes} {t('分钟','min')}</span>
          </div>
          <ArrowUpRight size={20}/>
        </a>
      )}
    </div>
  </section>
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
    const related = s.factors?.map(id=>titles.get(id)).filter(Boolean).join(' + ')
    const latest = s.rounds?.at(-1)?.factor
    const topic = ideas.find(i => s.query === i.query)?.title
    const title = s.title || related || topic || (latest && titles.get(latest)) ||
      (s.query === 'intraday stock returns' ? t('自定义研究','Custom research') : s.query) || types[s.action]
    return {...s,title}
  })
  const [results,translation] = useTranslation((text,cache) => filterStudies(items,search,cache).filter(s => {
    if (filter === 'all') return true
    if (filter === 'completed') return s.status === 'ready' || s.status === 'completed'
    if (filter === 'active') return running(s)
    return s.status === filter
  }).map(s => ({...s,title:text(s.title)})))
  const filtered = search || filter!=='all'
  return <section>
    <div className="split section-title">
      <div className="row">
        <h2>{backtests ? t('回测记录','Backtest history') : t('研究记录','Research history')}</h2>
        {translation}
      </div>
      <div className="record-tools">
        <SearchBox title={backtests ? t('搜索回测','Search backtests') : t('搜索研究','Search')} value={search} onChange={setSearch}/>
        <label className="record-filter"><ListFilter size={16}/>
          <select value={filter} onChange={e=>setFilter(e.target.value)} aria-label={t('筛选状态','Filter status')}>
            <option value="all">{t('全部状态','All statuses')}</option>
            <option value="active">{t('进行中','Running')}</option>
            <option value="completed">{t('已完成','Completed')}</option>
            <option value="blocked">{t('待处理','Needs attention')}</option>
            <option value="failed">{t('失败','Failed')}</option>
          </select>
        </label>
      </div>
    </div>
    {loaded ? feedback : <div className="empty">{feedback}</div>}
    {loaded && <div className="record-list panel">
      {results.length ? results.map(item => {
        const Icon = {research:FlaskConical,generate:Sparkles,import:FileInput,replay:Play}[item.action]
        return <a className="record" key={item.id} href={link(backtests ? 'backtests' : 'research',item.id)}>
          <span className="record-symbol"><Icon size={18}/></span>
          <span className="record-name">{item.title}
            {backtests && <small className="muted">{item.retrospective && <span className="badge warn">{t('回顾性','Retrospective')}</span>} {dates(item)} · {item.execute ? t('账户','Account') : t('信号','Signals')}</small>}
          </span>
          <span className="record-type small muted">{backtests ? item.target : types[item.action]}</span>
          <span className="record-time small muted">{stamp(item.createdAt)}</span>
          <span><StudyStatus status={item.status}/></span>
          <ChevronRight size={17}/>
        </a>
      }) : <div className="empty record-empty">
        <span className={'sprite '+(filtered ? 'folder':'scope')} aria-hidden="true"/>
        <span>{filtered ? t('没有匹配的记录','No matches') : backtests ? t('暂无回测记录','No backtests yet') : t('暂无研究记录','No research yet')}</span>
        {filtered && <button className="btn compact" onClick={()=>{setSearch('');setFilter('all')}}>{t('清除筛选','Clear filters')}</button>}
      </div>}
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
  const focus = items.find(f => f.id === id) ?? items.find(f => f.parents.length) ?? items[0]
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
      {!!items.length && create}
    </PageTitle>
    <Feedback {...list} retry={list.reload}/>
    {list.data && (!items.length ? <div className="empty">
      <span className="sprite folder" aria-hidden="true"/>{t('暂无信号','No saved signals')}{create}
    </div> : <>
      <Lineage graph={graph} focus={focus} titles={titles}/>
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
