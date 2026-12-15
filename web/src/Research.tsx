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
  const id = parts[1]
  const creating = id === 'generate' || id === 'replay'
  const list = useApi<{studies:StudySummary[]}>('/api/studies', data =>
    data.studies.some(s=>active(s.status)) ? 4000 : 30000)
  const studies = filterStudies(list.data?.studies ?? [],search)
  const selected = id || (!mobile && studies[0]?.id)
  const detail = creating ? <StudyForm key={id} action={id} studies={list.data?.studies ?? []} reload={list.reload}/> :
    selected ? <NativeStudy key={selected} id={selected}/> : null
  if (mobile && detail) return <div className="page bt"><Back href={link('research')}/>{detail}</div>
  return <div className="bt split">
    <aside className="rail">
      <div className="stack bt-header">
        <div className="row bt-top">
          <h1>{t('研究','Research')}</h1>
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
      {studies.map(s => <a key={s.id} href={link('research',s.id)}
        className={'item bt-item' + (selected === s.id ? ' active' : '')} aria-current={selected === s.id ? 'page' : undefined}>
        <strong>{s.title || [s.target,short(s.id)].filter(Boolean).join(' · ')}</strong>
        <span className="row small muted"><Status value={s.status}/>
          {s.action === 'replay' ? t('回放','Replay') : t('生成','Generate')} · {stamp(s.createdAt)}
        </span>
      </a>)}
    </aside>
    {!mobile && <div className="page">{detail || <Notice>{t('生成因子或选择一项研究','Generate a factor or select a study')}</Notice>}</div>}
  </div>
}

function StudyForm({action,studies,reload}:{action:string;studies:StudySummary[];reload:()=>void}) {
  const {t,lang} = useLang()
  const [id] = useState(()=>crypto.randomUUID())
  const [busy,setBusy] = useState(false)
  const [error,setError] = useState('')
  const replay = action === 'replay'
  const targets = useApi<{targets:{id:string;label:string}[]}>(replay ? '/api/strategy-targets' : null)
  const title = replay ? t('回放因子或组合','Replay a factor or combination') : t('生成因子','Generate factor')
  async function submit(event:FormEvent<HTMLFormElement>) {
    event.preventDefault()
    const data = new FormData(event.currentTarget)
    setBusy(true)
    setError('')
    try {
      const body = replay ? {action,id,target:data.get('target'),factors:data.getAll('factors'),
        start:data.get('start'),end:data.get('end'),execute:data.has('execute'),retrospective:data.has('retrospective')} :
        {action,id,brief:data.get('brief'),researchEnd:data.get('researchEnd'),config:JSON.parse(String(data.get('config')))}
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
          {studies.filter(s=>s.status==='ready').map(s=><option key={s.id} value={s.id}>{s.title} · {short(s.id)}</option>)}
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
      <label>{t('研究要求','Research brief')}<textarea required name="brief" maxLength={8000} rows={6}/></label>
      <label>{t('研究截止日（不含）','Research cutoff (exclusive)')} UTC<input required name="researchEnd" type="date"/></label>
      <label>{t('因子配置（JSON，时间单位为纳秒）','Factor configuration (JSON, nanoseconds)')}
        <textarea required name="config" rows={6} defaultValue={JSON.stringify({offset_ns:300000000000,horizon_ns:60000000000,max_age_ns:1000000000},null,2)}/>
      </label>
    </>}
    <label>{t('策略令牌','Strategy token')}<input required type="password" name="token" autoComplete="off"/></label>
    {error && <Notice error={error}/>}
    <div><button className="primary" disabled={busy}>{busy?t('提交中…','Submitting…'):title}</button></div>
  </form>
}
