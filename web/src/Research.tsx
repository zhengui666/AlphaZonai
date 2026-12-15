import {useState, type FormEvent} from 'react'
import type {StudySummary} from '../../src/studies.ts'
import {active, filterStudies} from './BacktestsData.ts'
import NativeStudy from './NativeStudy.tsx'
import {Back, Icon, Notice, Status, errorText, link, request, short, stamp, useApi, useLang, useMobile, type PageProps} from './shared.tsx'
import './backtests.css'

export default function Research({parts}: PageProps) {
  const {t} = useLang()
  const mobile = useMobile()
  const [search,setSearch] = useState('')
  const library = parts[0] === 'library'
  const section = library ? 'library' : 'research'
  const id = parts[1]
  const creating = !library && (id === 'generate' || id === 'replay')
  const list = useApi<{studies:StudySummary[]}>('/api/studies', data =>
    data.studies.some(s=>active(s.status)) ? 4000 : 30000)
  const all = list.data?.studies ?? []
  const studies = filterStudies(all,search,library)
  const selected = id || (!mobile && studies[0]?.id)
  const detail = creating ? <StudyForm key={parts.join('/')} action={id} seed={parts[2]} studies={all} reload={list.reload}/> :
    selected ? <NativeStudy key={selected} id={selected} studies={all}/> : null
  if (mobile && detail) return <div className="page bt"><Back href={link(section)}/>{detail}</div>
  return <div className="bt split">
    <aside className="rail">
      <div className="stack bt-header">
        <div className="row bt-top">
          <h1>{library ? t('因子库','Factor library') : t('研究','Research')}</h1>
          <button className="ghost" onClick={list.reload} aria-label={t('刷新','Refresh')}><Icon name="refresh"/></button>
        </div>
        <div className="row">
          <a className="button primary" href={link('research','generate')}>{t('生成因子','Generate factor')}</a>
          <a className="button" href={link('research','replay')}>{t('组合回放','Replay')}</a>
        </div>
        <input type="search" value={search} onChange={e=>setSearch(e.target.value)}
          aria-label={t('搜索研究','Search studies')} placeholder={t('搜索研究、因子或目标','Search studies, factors or targets')}/>
      </div>
      {list.error && <Notice error={list.error} retry={list.reload}/>}
      {list.loading && <Notice loading/>}
      {list.data && !studies.length && <Notice>{t('暂无匹配的研究','No matching studies')}</Notice>}
      {studies.map(s => <a key={s.id} href={link(section,s.id)}
        className={'item bt-item' + (selected === s.id ? ' active' : '')} aria-current={selected === s.id ? 'page' : undefined}>
        <strong>{s.title || [s.target,short(s.id)].filter(Boolean).join(' · ')}</strong>
        <span className="row small muted"><Status value={s.status}/>
          {s.action === 'replay' ? t('回放','Replay') : 'G' + (s.generation ?? 1)} · {stamp(s.createdAt)}
        </span>
      </a>)}
    </aside>
    {!mobile && <div className="page">{detail || <Notice>{t('生成因子或选择一项研究','Generate a factor or select a study')}</Notice>}</div>}
  </div>
}

function StudyForm({action,studies,reload,seed}:{seed?:string;action:string;studies:StudySummary[];reload:()=>void}) {
  const {t,lang} = useLang()
  const [id] = useState(()=>crypto.randomUUID())
  const [busy,setBusy] = useState(false)
  const [error,setError] = useState('')
  const replay = action === 'replay'
  const [parents,setParents] = useState<string[]>(seed ? [seed] : [])
  const ready = studies.filter(s=>s.status==='ready')
  const base = ready.find(s=>s.id===parents[0])
  const feedback = parents.length ? studies.filter(s=>s.status==='completed' && s.factors?.some(f=>parents.includes(f))) : []
  const targets = useApi<{targets:{id:string;label:string}[]}>(replay ? '/api/strategy-targets' : null)
  const title = replay ? t('回放因子或组合','Replay a factor or combination') : t('生成因子','Generate factor')
  async function submit(event:FormEvent<HTMLFormElement>) {
    event.preventDefault()
    const data = new FormData(event.currentTarget)
    setBusy(true)
    setError('')
    try {
      const selected = data.getAll('feedback')
      const body = replay ? {action,id,target:data.get('target'),factors:data.getAll('factors'),
        start:data.get('start'),end:data.get('end'),execute:data.has('execute'),retrospective:data.has('retrospective')} :
        {action,id,...(parents.length ? {parents} : {}),...(selected.length ? {feedback:selected} : {}),brief:data.get('brief'),researchEnd:data.get('researchEnd'),config:JSON.parse(String(data.get('config')))}
      await request('/api/studies',body,undefined,String(data.get('token')).trim())
      reload()
      location.hash = link('research',id)
    } catch(e) {
      setError(e instanceof SyntaxError ? t('请检查配置 JSON','Check the configuration JSON') : errorText(e,lang))
    } finally {setBusy(false)}
  }
  return <form className="stack study-form" onSubmit={submit}>
    <h1>{title}</h1>
    {replay ? <>
      <label>{t('就绪因子（可多选，配置须相同）','Ready factors (multi-select, same configuration)')}
        <select name="factors" multiple required size={8}>
          {ready.map(s=><option key={s.id} value={s.id}>{s.title} · {short(s.id)}</option>)}
        </select>
      </label>
      {targets.error && <Notice error={targets.error} retry={targets.reload}/>}
      <label>{t('本地回测目标','Local backtest target')}<select name="target" required>
        <option value="">{t('选择目标','Select target')}</option>
        {targets.data?.targets.map(x=><option value={x.id} key={x.id}>{x.label} · {x.id}</option>)}
      </select></label>
      <div className="row">
        <label>{t('开始日期','Start')} UTC<input required name="start" type="date"/></label>
        <label>{t('结束日期（不含）','End (exclusive)')} UTC<input required name="end" type="date"/></label>
      </div>
      <label className="row"><input type="checkbox" name="execute" defaultChecked/>{t('回测现金账户','Backtest cash account')}</label>
      <label className="row"><input type="checkbox" name="retrospective"/>{t('允许在研究截止日前回顾性回放','Allow retrospective replay before the research cutoff')}</label>
    </> : <>
      <label>{t('父因子（可多选，配置须相同，留空创建第一代）','Parents (same configuration, leave empty for generation 1)')}
        <select multiple size={5} value={parents} onChange={e=>setParents(Array.from(e.target.selectedOptions,o=>o.value))}>
          {ready.map(s=><option key={s.id} value={s.id}>G{s.generation ?? 1} · {s.title} · {short(s.id)}</option>)}
        </select>
      </label>
      {feedback.length>0 && <label>{t('参考回放（可多选，研究截止日须覆盖所选回放）','Replay feedback (optional, include selected periods in the cutoff)')}
        <select multiple name="feedback" size={4}>
          {feedback.map(s=><option key={s.id} value={s.id}>{s.start} → {s.end} · {s.id}</option>)}
        </select>
      </label>}
      <label>{t('研究要求','Research brief')}<textarea required name="brief" maxLength={8000} rows={6}/></label>
      <label>{t('研究截止日（不含）','Research cutoff (exclusive)')} UTC<input required name="researchEnd" type="date" min={ready.filter(s=>parents.includes(s.id)).map(s=>s.researchEnd).sort().at(-1)}/></label>
      <label>{t('因子配置（JSON，时间单位为纳秒）','Factor configuration (JSON, nanoseconds)')}
        <textarea readOnly={!!base} key={base?.id} required name="config" rows={6} defaultValue={JSON.stringify(base?.config ?? {offset_ns:300000000000,horizon_ns:60000000000,max_age_ns:1000000000},null,2)}/>
      </label>
    </>}
    <label>{t('策略令牌','Strategy token')}<input required type="password" name="token" autoComplete="off"/></label>
    {error && <Notice error={error}/>}
    <div><button className="primary" disabled={busy || (!!seed && !studies.length)}>{busy?t('提交中…','Submitting…'):title}</button></div>
  </form>
}
