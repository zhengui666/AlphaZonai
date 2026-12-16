import {useEffect, useRef, useState, type FormEvent} from 'react'
import {ArrowUpRight, ChevronDown, FileInput, FlaskConical, Play, Plus, SlidersHorizontal, Sparkles} from 'lucide-react'
import type {StudySummary} from '../../src/studies'
import {readyFactor} from '../../src/factor-library'
import {dayAfter, studyRequest} from './BacktestsData'
import {link, newId, request, type PageProps} from './client'
import {Feedback, PageTitle, TokenField, useLang, useResource} from './shared'
import {signalSettings, templates} from './ideas'

type Action = StudySummary['action']
type Environments = {enabled:boolean; canImport:boolean; targets:{id:string; label:string}[]}
type Idea = ReturnType<typeof templates>[number]

function ids(raw: string | null) {
  return raw ? [...new Set(raw.split(',').filter(Boolean))] : []
}

export function Composer({parts,query}:PageProps) {
  const {lang,t} = useLang()
  const action: Action = parts[1]==='replay' || parts[1]==='generate' || parts[1]==='import' ? parts[1] : 'research'
  const idea = templates(lang).find(i => i.id === query.get('idea'))
  const selected = ids(query.get(action === 'replay' ? 'factors' : 'parents'))
  const refine = action==='generate' && selected.length>0
  const env = useResource<Environments>('/api/strategy-targets')
  const list = useResource<{studies:StudySummary[]}>(action==='replay' || refine ? '/api/studies' : null)
  // Refresh after a settings tab closes without discarding the unfinished form.
  useEffect(() => {
    window.addEventListener('focus', env.reload)
    return () => window.removeEventListener('focus', env.reload)
  }, [env.reload])

  const title = {
    research:t('新建研究','New research'), replay:t('回测信号','Backtest signals'),
    generate:refine?t('改进信号','Refine signals'):t('生成信号','New signal'),
    import:t('导入信号','Import signal'),
  }[action]
  const signals = list.data?.studies.filter(readyFactor) ?? []
  const parents = refine ? signals.filter(s => selected.includes(s.id)) : []
  const back = action === 'import' || action === 'generate' ? link('signals') : link(action === 'replay' ? 'backtests' : 'research')
  const waiting = env.loading || list.loading
  return <div className="composer stack">
    <PageTitle title={title} back={back}>
      {idea && <div className={'idea-label row '+idea.id}><span className="sprite"/>{idea.title}</div>}
    </PageTitle>
    <Feedback {...env} retry={env.reload}/>
    <Feedback {...list} retry={list.reload}/>
    {!waiting && env.data && !list.error && (action==='import' && !env.data.canImport ?
      <Feedback error={Error('STUDY_IMPORT_DISABLED')}/> : action==='replay' && !signals.length ?
      <div className="empty">
        <span className="sprite folder"/>{t('暂无可用信号','No signals available')}
        <div className="row">
          {env.data.canImport && <a className="btn" href={link('new','import')}><FileInput/>{t('导入','Import')}</a>}
          <a className="btn primary" href={link('new','generate')}><Plus/>{t('生成信号','New signal')}</a>
        </div>
      </div> : refine && parents.length !== selected.length ?
      <Feedback error={Error('STUDY_FACTOR_NOT_READY')} retry={list.reload}/> :
      <StudyForm action={action} idea={idea} env={env.data} signals={signals} parents={parents}
        studies={list.data?.studies ?? []} query={query} key={query.toString()}/>)}
  </div>
}

type FormProps = {
  action:Action; idea?:Idea; env:Environments; signals:StudySummary[]
  parents:StudySummary[]; studies:StudySummary[]; query:URLSearchParams
}

function StudyForm({action,idea,env,signals,parents,studies,query}:FormProps) {
  const {t} = useLang()
  const today = new Date().toISOString().slice(0,10)
  const previous = String(Number(today.slice(0,4))-1)
  const replay = action==='replay', auto = action==='research', importing = action==='import'
  const backtest = auto || replay
  const preset = query.get('query')?.slice(0,300)
  const keywords = preset || idea?.query || parents[0]?.query || 'intraday stock returns'
  const [brief, setBrief] = useState<string>()
  const [selected,setSelected] = useState(ids(query.get('factors')).filter(id => signals.some(s=>s.id===id)))
  const [retrospective,setRetrospective] = useState(false)
  const [start,setStart] = useState<string>()
  const [busy,setBusy] = useState(false)
  const [error,setError] = useState<unknown>()
  const submission = useRef<{key:string; id:string} | null>(null)
  const chosen = signals.filter(s=>selected.includes(s.id))
  const cutoff = chosen.map(s=>s.researchEnd).sort().at(-1)
  const baseline = previous + '-01-01'
  const first = start ?? (!retrospective && cutoff && cutoff>baseline ? cutoff : baseline)
  const parentsIds = parents.map(s=>s.id)
  const feedback = studies.filter(s => s.action==='replay' && s.status==='completed' && s.factors?.some(id=>parentsIds.includes(id)))
  const minDate = parents.map(s=>s.researchEnd).sort().at(-1)
  const last = today.slice(0,4) + '-01-01'
  const needsTarget = backtest && !env.targets.length
  const setup = needsTarget || !env.enabled
  const SubmitIcon = {research:FlaskConical, replay:Play, import:FileInput, generate:Sparkles}[action]
  const submitText = {
    research:t('开始研究','Start research'), replay:t('开始回测','Start backtest'),
    generate:t('生成信号','Generate signal'), import:t('导入信号','Import signal'),
  }[action]
  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (busy || setup) return
    const data = new FormData(event.currentTarget)
    setBusy(true)
    setError(undefined)
    try {
      if (backtest) data.set('end',dayAfter(String(data.get('end'))))
      const body = studyRequest(action,'',data,parentsIds)
      // Reuse a submission ID after a network error, without retaining the token.
      const key = JSON.stringify(body)
      if (submission.current?.key !== key) submission.current = {key,id:newId()}
      const id = submission.current.id
      const path = importing ? '/api/studies/import' : '/api/studies'
      await request(path, {...body,id}, undefined, String(data.get('token')).trim())
      location.hash = link(replay ? 'backtests' : 'research',id)
    } catch (problem) { setError(problem) }
    finally { setBusy(false) }
  }

  return <form className="stack panel" onSubmit={submit}>
    {replay ? <fieldset className="signal-picker">
      <legend>{t('选择信号','Choose signals')} · {selected.length}</legend>
      <div className="pick-list">{signals.map(signal=>
        <label className="row" key={signal.id}>
          <input type="checkbox" name="factors" value={signal.id} checked={selected.includes(signal.id)}
            onChange={e => setSelected(e.target.checked ? [...selected,signal.id] : selected.filter(id=>id!==signal.id))}/>
          <span>{signal.title}</span><span className="muted small">{signal.researchEnd}</span>
        </label>)}</div>
    </fieldset> : importing ? <>
      <label className="field">{t('信号名称','Signal name')}<input name="title" maxLength={96} required/></label>
      <label className="field">{t('本地源代码','Local source code')} · Python
        <textarea className="code-input" name="source" required spellCheck={false} rows={6}/>
      </label>
    </> : <>
      {!!parents.length && <div className="row">{parents.map(parent=>
        <span className="badge" key={parent.id}>{parent.title}</span>)}</div>}
      <label className="field">{t('研究想法','Research idea')}
        <textarea name="brief" required maxLength={8000} rows={3} value={brief ?? idea?.brief ?? preset ?? ''}
          onChange={e=>setBrief(e.target.value)}
          placeholder={t('想验证什么？','What would you like to test?')}/>
      </label>
    </>}

    {backtest ? <>
      <div className="form-pair">
        <label className="field">{t('开始日期','Start date')}
          <input type="date" name="start" required min={retrospective ? undefined : cutoff}
            value={first} onChange={e=>setStart(e.target.value)}/>
        </label>
        <label className="field">{t('结束日期','End date')}
          <input type="date" name="end" required min={first} max="9999-12-30"
            defaultValue={first >= last ? today : previous+'-12-31'}/>
        </label>
      </div>
      {!needsTarget && <label className="field">{t('回测环境','Backtest environment')}
        <select name="target" required>{env.targets.map(target=>
          <option value={target.id} key={target.id}>{target.label}</option>)}</select>
      </label>}
    </> : <label className="field">{t('资料早于','Sources before')}
      <input type="date" name="researchEnd" required defaultValue={minDate && minDate>today ? minDate : today} min={minDate}/>
    </label>}

    {!!feedback.length && <fieldset className="signal-picker">
      <legend>{t('参考回测（可选）','Past backtests (optional)')}</legend>
      <div className="pick-list">{feedback.map(run=>
        <label className="row" key={run.id}>
          <input type="checkbox" name="feedback" value={run.id} defaultChecked={ids(query.get('feedback')).includes(run.id)}/>
          <span>{run.target}</span><span className="muted small">{stampRange(run)}</span>
        </label>)}</div>
    </fieldset>}
    <details className="advanced" open={importing || (error instanceof Error && ['STUDY_CONFIG_INVALID','STUDY_RESEARCH_DATES'].includes(error.message)) || undefined}>
      <summary><SlidersHorizontal size={16}/>{t('高级设置','Advanced settings')}<ChevronDown size={16}/></summary>
      <div className="stack">
        {!replay && !importing && <label className="field">{t('资料关键词（英文）','Search keywords')}
          <input name="query" defaultValue={keywords} maxLength={300} required/>
        </label>}
        {auto && <label className="field">{t('研究轮数','Rounds')}
          <input name="generations" type="number" min="1" defaultValue="3" required/>
        </label>}
        {backtest && <label className="row">
          <input type="checkbox" name="execute"/>{t('计算历史账户收益','Include historical account returns')}
        </label>}
        {replay && <label className="row">
          <input type="checkbox" name="retrospective" checked={retrospective} onChange={e=>setRetrospective(e.target.checked)}/>
          {t('允许回看信号生成前的数据','Include dates before the signal cutoff')}
        </label>}
        {!replay && <SignalOptions parent={parents[0]} idea={idea} importing={importing}/>}
      </div>
    </details>
    {env.enabled && <TokenField/>}
    <Feedback error={error}/>
    <div className="split submit-row">
      {!replay && !importing ? <a href={link('settings','model')} target="_blank" rel="noopener">
        {t('模型设置','Model settings')} <ArrowUpRight size={15}/>
      </a> : <span/>}
      {setup ? <a className="btn primary" href={link('settings','nautilus')} target="_blank" rel="noopener">
        {needsTarget ? t('设置回测环境','Set up backtests') : t('设置策略密钥','Set strategy token')}<ArrowUpRight/>
      </a> : <button type="submit" disabled={busy || (replay && !selected.length)} className="btn primary">
        <SubmitIcon/>{busy ? t('提交中…','Submitting…') : submitText}
      </button>}
    </div>
  </form>
}

function SignalOptions({parent,idea,importing}: {parent?:StudySummary; idea?:Idea; importing:boolean}) {
  const {t} = useLang()
  const [minutes, setMinutes] = useState(idea?.minutes ?? 30)
  const [custom, setCustom] = useState(importing)
  const settings = JSON.stringify(parent?.config ?? signalSettings(minutes),null,2)
  if (parent) return <input type="hidden" name="config" value={settings}/>
  return <>
    {!importing && <div className="split">
      <div className="row">
        {t('观察时长','Time window')}
        {custom || idea ? null :
          <select className="duration" aria-label={t('观察时长','Time window')} value={minutes} onChange={e=>setMinutes(Number(e.target.value))}>
            {[5,15,30,60,120].map(value=>
              <option key={value} value={value}>{value} {t('分钟','min')}</option>)}
          </select>}
        {!custom && idea && <strong>{minutes} {t('分钟','min')}</strong>}
      </div>
      <button className="btn compact" type="button" onClick={()=>setCustom(!custom)}>
        {custom ? t('使用预设','Use preset') : t('自定义 JSON','Custom JSON')}
      </button>
    </div>}
    {custom ? <label className="field">{t('信号参数','Signal settings')} · JSON
      <textarea name="config" required className="code-input" spellCheck={false} rows={5} defaultValue={settings}/>
    </label> : <input type="hidden" name="config" value={settings}/>}
  </>
}

function stampRange(run:StudySummary) {
  return run.start && run.end ? run.start+' – '+new Date(Date.parse(run.end)-86400000).toISOString().slice(0,10) : ''
}
