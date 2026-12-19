import {useState, type FormEvent} from 'react'
import {ArrowUpRight, BookOpen, ChevronRight, FileText, Plus, Search, SearchX, StickyNote} from 'lucide-react'
import type {PaperEntry} from '../../src/papers'
import type {StudySummary} from '../../src/studies'
import {filterPapers} from './BacktestsData'
import {link, request, short, type PageProps} from './client'
import {Dialog, Empty, Feedback, PageTitle, TokenField, useLang, useResource, useTranslation} from './shared'
import './papers.css'

type Title = Pick<PaperEntry, 'id' | 'kind' | 'title' | 'published' | 'source' | 'notes'>
type Kind = 'all' | PaperEntry['kind']

function PaperRow({paper, onOpen}: {paper: Title; onOpen?: () => void}) {
  const {t} = useLang()
  const report = paper.kind === 'report'
  const Icon = report ? FileText : BookOpen
  return <a href={link('papers', paper.id)} className="paper-row" onClick={onOpen}>
    <span className={report ? 'paper-symbol report' : 'paper-symbol'}><Icon size={20}/></span>
    <span className="paper-row-body">
      <strong>{paper.title}</strong>
      <span className="paper-meta muted small">
        {report ? t('研报', 'Report') : t('论文', 'Paper')}
        {paper.source && <span>{paper.source}</span>}
        <time>{paper.published}</time>
        {paper.notes && <span className="paper-noted"><StickyNote size={13}/>{t('笔记', 'Notes')}</span>}
      </span>
    </span>
    <ChevronRight className="muted" size={17}/>
  </a>
}

type Source = 'all' | 'arxiv' | 'doi'

function AddPapers({onSaved, onClose}: {onSaved: () => void; onClose: () => void}) {
  const {t} = useLang()
  const [source, setSource] = useState<Source>('all')
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<unknown>()
  const [results, setSaved] = useState<Title[]>()
  const [saved,translation] = useTranslation(text => results?.map(p => ({...p,title:text(p.title)})))
  const doi = source === 'doi'

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (saving) return
    const data = new FormData(event.currentTarget)
    const input = String(data.get('term')).trim()
    const term = doi ? input.replace(/^https?:\/\/(?:dx\.)?doi\.org\//i, '') : input
    const before = data.get('before') || undefined
    if (!term || (doi && !/^10\.\d{4,9}\/\S+$/.test(term))) {
      setError(Error('BAD_REQUEST'))
      return
    }
    setSaving(true)
    setError(undefined)
    try {
      const body = doi ? {doi: term, before} : {query: term, before, source: source === 'arxiv' ? source : undefined}
      const {literature} = await request<{literature: Title[]}>('/api/literature', body, undefined, String(data.get('token')).trim())
      if (!literature.length) throw Error('STUDY_PAPER_NOT_FOUND')
      setSaved(literature)
      onSaved()
    } catch (problem) {
      setError(problem)
    } finally {
      setSaving(false)
    }
  }

  return <Dialog title={saved ? t('已保存', 'Saved') : t('添加资料', 'Add sources')} onClose={onClose}>
    {saved ? <div className="stack">
      <div className="paper-list">{saved.map(paper => <PaperRow key={paper.id} paper={paper} onOpen={onClose}/>)}</div>
      <div className="row">{translation}<button className="btn primary" onClick={onClose}>{t('完成', 'Done')}</button></div>
    </div> : <form className="stack" onSubmit={submit}>
      <div className="tabs">
        {(['all', 'arxiv', 'doi'] as const).map(value =>
          <button type="button" key={value} className={value === source ? 'active' : ''}
            aria-pressed={value === source} disabled={saving} onClick={() => { setSource(value); setError(undefined) }}>
            {value === 'all' ? t('综合搜索', 'All sources') : value === 'arxiv' ? 'arXiv' : 'DOI'}
          </button>)}
      </div>
      <label className="field">{doi ? 'DOI' : t('英文关键词', 'Keywords')}
        <input key={String(doi)} name="term" type="text" placeholder={doi ? '10.1234/abcd' : 'stock momentum'}
          autoFocus maxLength={300} disabled={saving} required/>
      </label>
      <label className="field">{t('发表于此日期前（选填）', 'Published before (optional)')}
        <input type="date" name="before" disabled={saving}/>
      </label>
      <TokenField/>
      <Feedback error={error}/>
      {error instanceof Error && error.message === 'STRATEGY_AUTH_REQUIRED' &&
        <a href={link('settings','nautilus')}>{t('密钥设置', 'Token settings')}</a>}
      <button className="btn primary" type="submit" disabled={saving}>
        <Search size={17}/>{saving ? t('正在查找…', 'Searching…') : t('查找并保存', 'Find and save')}
      </button>
    </form>}
  </Dialog>
}

function PaperDetail({paper}: {paper: PaperEntry}) {
  const {t} = useLang()
  const {data} = useResource<{factors: StudySummary[]}>(paper.factors.length ? '/api/factor-library' : null)
  const titles = new Map(data?.factors.map(f => [f.id, f.title]))
  const {notes, url, fullTextUrl, pdf, doi, arxivId} = paper
  const full = fullTextUrl ?? pdf?.url
  const research = link('new', 'research') + '?' + new URLSearchParams({query: paper.title.slice(0, 300)})
  const [view,translation] = useTranslation(text => ({
    title:text(paper.title), mechanism:text(notes?.mechanism), excerpt:text(paper.text),
    fields:[
      [t('市场', 'Market'), text(notes?.market)],
      [t('费用', 'Costs'), text(notes?.costs)],
      [t('计算方法', 'Calculation'), text(notes?.formula)],
      [t('章节', 'Section'), text(notes?.section)],
    ],
    factors:paper.factors.map(id => ({id,title:text(titles.get(id)) || short(id)})),
  }))
  return <div className="stack paper-detail">
    <PageTitle title={paper.kind === 'paper' ? t('论文', 'Paper') : t('研报', 'Report')} back={link('papers')}>
      {translation}
      <a href={research} className="btn primary"><Plus size={17}/>{t('新建研究', 'New research')}</a>
    </PageTitle>
    <article className="panel stack">
      <h2>{view.title}</h2>
      <div className="split">
        <span className="paper-meta muted small">
          {paper.source}<time>{paper.published}</time>
          {paper.updated && paper.updated !== paper.published && <span>{t('更新', 'Updated')} {paper.updated}</span>}
          {pdf && <span>{pdf.pages} {t('页', 'pages')}</span>}
        </span>
        <div className="row">
          {url.startsWith('https://') && <a href={url} rel="noreferrer" target="_blank">{t('来源', 'Source')}<ArrowUpRight size={16}/></a>}
          {full?.startsWith('https://') && full !== url && <a href={full} target="_blank" rel="noreferrer">
            {pdf ? 'PDF' : t('全文', 'Full text')}<ArrowUpRight size={16}/>
          </a>}
        </div>
      </div>
      {notes && <section className="stack">
        <h3>{t('笔记', 'Notes')}</h3>
        <div className="paper-text">{view.mechanism}</div>
        <details>
          <summary>{t('研究细节', 'Study details')}</summary>
          <dl>{view.fields.map(([label, value]) => value && <div key={label}><dt className="muted">{label}</dt><dd>{value}</dd></div>)}</dl>
        </details>
      </section>}
      <details open={!notes}>
        <summary>{paper.format === 'abstract' ? t('摘要', 'Abstract') : t('原文摘录', 'Excerpt')}</summary>
        <div className="paper-text">{view.excerpt}</div>
        {(arxivId || doi) && <div className="paper-meta muted small">
          {arxivId && <span>arXiv {arxivId}</span>}{doi && <span>DOI {doi}</span>}
        </div>}
      </details>
    </article>
    {paper.factors.length > 0 && <section className="panel stack">
      <h3>{t('相关信号', 'Related signals')}</h3>
      <div className="row">{view.factors.map(({id,title}) => <a key={id} className="btn compact" href={link('research', id)}>
        {title}<ChevronRight size={15}/>
      </a>)}</div>
    </section>}
  </div>
}

export function Papers({parts, query}: PageProps) {
  const {t} = useLang()
  const {data, loading, error, reload} = useResource<{papers: PaperEntry[]}>('/api/papers')
  const [adding, setAdding] = useState(false)
  const [kind, setKind] = useState<Kind>('all')
  const [search, setSearch] = useState(query.get('q') ?? '')
  const papers = data?.papers ?? []
  const [matching,translation] = useTranslation((text,cache) => parts[1] ? [] : filterPapers(papers,search,cache)
    .filter(p => kind === 'all' || p.kind === kind).map(p => ({...p,title:text(p.title)})))
  const feedback = <Feedback loading={loading} error={error} retry={reload}/>

  if (parts[1]) {
    const paper = papers.find(p => p.id === parts[1])
    if (paper) return <PaperDetail key={paper.id} paper={paper}/>
    return <div className="stack">
      <PageTitle title={t('资料库', 'Library')} back={link('papers')}/>
      {feedback}
      {data && <Empty icon={SearchX} title={t('未找到资料', 'Source not found')}/>}
    </div>
  }
  const add = <button className="btn primary" onClick={() => setAdding(true)}>
    <Plus size={17}/>{t('添加资料', 'Add sources')}
  </button>
  return <div className="stack">
    <PageTitle title={t('资料库', 'Library')}>{translation}{papers.length > 0 && add}</PageTitle>
    {feedback}
    {data && (!papers.length ? <div className="empty">
      <span className="sprite book" aria-hidden="true"/>{t('暂无资料', 'No saved sources')}{add}
    </div> : <>
      <div className="split">
        <div className="tabs">
          {(['all', 'paper', 'report'] as const).map(type =>
            <button key={type} aria-pressed={type === kind} className={type === kind ? 'active' : ''} onClick={() => setKind(type)}>
              {type === 'all' ? t('全部', 'All') : type === 'paper' ? t('论文', 'Papers') : t('研报', 'Reports')}
            </button>)}
        </div>
        <label className="paper-search">
          <Search size={16} className="muted"/>
          <input type="search" aria-label={t('搜索资料', 'Search library')} placeholder={t('搜索资料', 'Search library')}
            value={search} onChange={e => setSearch(e.target.value)}/>
        </label>
      </div>
      <div className="panel paper-list">
        {matching.length ? matching.map(p => <PaperRow paper={p} key={p.id}/>) :
          <Empty icon={SearchX} title={t('没有匹配的资料', 'No matches')}>
            <button className="btn" onClick={() => { setSearch(''); setKind('all') }}>{t('清除筛选', 'Clear filters')}</button>
          </Empty>}
      </div>
    </>)}
    {adding && <AddPapers onClose={() => setAdding(false)} onSaved={() => { setSearch(''); setKind('all'); reload() }}/>}
  </div>
}
