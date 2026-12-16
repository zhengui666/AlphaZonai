import {useState} from 'react'
import type {PaperEntry} from '../../src/papers.ts'
import {filterPapers} from './BacktestsData.ts'
import {Back,Fields,Icon,Notice,link,useApi,useLang,useMobile,type PageProps} from './shared.tsx'

export default function Papers({parts}:PageProps) {
  const {t}=useLang()
  const mobile=useMobile()
  const [search,setSearch]=useState('')
  const {data,error,loading,reload}=useApi<{papers:PaperEntry[]}>('/api/papers')
  const all=data?.papers??[]
  const rows=filterPapers(all,search)
  const paper=parts[1]?all.find(p=>p.id===parts[1]):mobile?undefined:rows[0]
  const label=(p:PaperEntry)=>[p.kind==='paper'?t('论文','Paper'):t('研报','Report'),p.source,p.published].filter(Boolean).join(' · ')
  const notes=paper?.notes
  const Heading=mobile?'h1':'h2'
  const detail=paper?<article className="stack bt-detail">
    <header>
      <span className="small muted">{label(paper)}</span>
      <div className="bt-title"><Heading>{paper.title}</Heading></div>
      <div className="row">
        <a href={paper.url} target="_blank" rel="noreferrer">{paper.arxivId||paper.doi||t('原文链接','Source')}</a>
        {paper.fullTextUrl && <a href={paper.fullTextUrl} target="_blank" rel="noreferrer">{paper.format?.toUpperCase()}</a>}
        {paper.updated && <span>{t('版本日期','Version date')} · {paper.updated}</span>}
      </div>
    </header>
    {notes && <section><h2>{t('研究笔记','Research notes')}</h2>
      <Fields value={{
        [t('依据章节','Section')]:notes.section,
        [t('作用机制','Mechanism')]:notes.mechanism,
        [t('因子公式','Factor formula')]:notes.formula,
        [t('适用市场','Market')]:notes.market,
        [t('成本假设','Cost assumptions')]:notes.costs,
      }}/>
    </section>}
    {!!paper.factors.length && <section><h2>{t('关联因子','Linked factors')}</h2>
      {paper.factors.map(id=><a className="row bt-line" key={id} href={link('library',id)}>{id}<Icon name="arrow"/></a>)}
    </section>}
    <section><h2>{paper.format==='abstract'?t('仅摘要','Abstract only'):t('检索节选','Retrieved passages')}</h2>
      <p className="bt-brief">{paper.text}</p>
    </section>
  </article>:parts[1]&&data?<Notice>{t('未找到文献','Paper not found')}</Notice>:null
  const status=error?<Notice error={error} retry={reload}/>:loading?<Notice loading/>:null
  if(mobile&&parts[1])return <div className="page bt"><Back href={link('papers')}/>{status}{detail}</div>
  return <div className="bt split">
    <aside className="rail">
      <div className="stack bt-header">
        <div className="row bt-top"><h1>{t('文献库','Papers')}</h1>
          <button className="ghost" onClick={reload} aria-label={t('刷新','Refresh')}><Icon name="refresh"/></button>
        </div>
        <input type="search" value={search} onChange={e=>setSearch(e.target.value)}
          aria-label={t('搜索文献','Search papers')} placeholder={t('搜索标题、笔记、DOI 或因子','Title, notes, DOI or factor')}/>
      </div>
      {status}
      {data&&!rows.length&&<Notice>{t('暂无匹配的文献','No matching papers')}</Notice>}
      {rows.map(p=><a key={p.id} href={link('papers',p.id)} className={'item bt-item'+(p.id===paper?.id?' active':'')}
        aria-current={p.id===paper?.id?'page':undefined}>
        <strong>{p.title}</strong><span className="small muted">{label(p)}</span>
      </a>)}
    </aside>
    {!mobile&&<div className="page">{detail}</div>}
  </div>
}
