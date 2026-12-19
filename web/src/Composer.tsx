import {useEffect, useRef, useState, type FormEvent} from 'react'
import {ArrowUpRight, ChevronDown, FileInput, FlaskConical, Play, Plus, SlidersHorizontal, Sparkles} from 'lucide-react'
import type {StudySummary} from '../../src/studies'
import {readyFactor} from '../../src/factor-library'
import type {TargetSummary} from '../../src/strategy'
import {researchWindow} from '../../src/windows'
import {dayAfter, lastDay, differentSettings, replayLabel, parseSignalSettings, studyRequest} from './BacktestsData'
import {link, newId, request, type PageProps} from './client'
import {Feedback, PageTitle, TokenField, useLang, useResource, useTranslation} from './shared'
import {jsonOnlyField, signalFields, signalSettings, templates} from './ideas'

type Action = StudySummary['action']
type Environments = {enabled:boolean; canImport:boolean; targets:{id:string; label:string; summary:TargetSummary}[]}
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
  const [signals,translation] = useTranslation(text => (list.data?.studies ?? [])
    .filter(s => readyFactor(s) && (!refine || selected.includes(s.id)))
    .map(s => ({...s,title:text(s.title) || s.id})))
  const parents = refine ? signals : []
  const back = action === 'import' || action === 'generate' ? link('signals') : link(action === 'replay' ? 'backtests' : 'research')
  const replaySourceMissing = action==='replay' && query.has('fromReplay') &&
    !list.data?.studies.some(s=>s.action==='replay' && s.id===query.get('fromReplay'))
  const waiting = env.loading || list.loading
  return <div className="composer stack">
    <PageTitle title={title} back={back}>
      {translation}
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
      replaySourceMissing ?
      <Feedback error={Error('NOT_FOUND')} retry={list.reload}/> :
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
  const source = replay ? studies.find(s=>s.action==='replay' && s.id===query.get('fromReplay')) : undefined
  const [selected,setSelected] = useState(source?.factors ?? ids(query.get('factors')).filter(id => signals.some(s=>s.id===id)))
  const [targetId,setTarget] = useState(source?.target)
  const [end,setEnd] = useState(source?.end ? lastDay(source.end) : undefined)
  const [rounds,setRounds] = useState(auto ? 3 : 1)
  const [separate,setSeparate] = useState(false)
  const [execute,setExecute] = useState(source?.execute ?? false)
  const [retrospective,setRetrospective] = useState(source?.retrospective ?? false)
  const [start,setStart] = useState(source?.start)
  const [busy,setBusy] = useState(false)
  const [error,setError] = useState<unknown>()
  const submission = useRef<{key:string; ids:string[]} | null>(null)
  const chosen = signals.filter(s=>selected.includes(s.id))
  const cutoff = chosen.map(s=>s.researchEnd).sort().at(-1)
  const baseline = previous + '-01-01'
  const first = start ?? (!retrospective && cutoff && cutoff>baseline ? cutoff : baseline)
  const parentsIds = parents.map(s=>s.id)
  const feedback = studies.filter(s => s.action==='replay' && s.status==='completed' && s.factors?.some(id=>parentsIds.includes(id)))
  const minDate = parents.map(s=>s.researchEnd).sort().at(-1)
  const last = today.slice(0,4) + '-01-01'
  const until = end ?? (first >= last ? today : previous+'-12-31')
  const changed = source && [
    source.target!==targetId && t('环境','Target'),
    (source.start!==first || source.end && lastDay(source.end)!==until) && t('日期','Dates'),
    Boolean(source.execute)!==execute && t('模式','Mode'),
    Boolean(source.retrospective)!==retrospective && t('回顾性','Retrospective'),
    source.factors?.join()!==selected.join() && t('信号','Signals'),
  ].filter(Boolean)
  const options = backtest ? env.targets.map(target=>{
    const days=target.summary.dates.filter(d=>d>=first && d<=until)
    return {...target,days}
  }) : []
  const selectedTarget = targetId ? options.find(x=>x.id===targetId) :
    options.reduce<typeof options[number]|undefined>((best,x)=>!x.summary.error && (!best || x.days.length>best.days.length) ? x : best,undefined)
  const summary = selectedTarget?.summary
  const days = selectedTarget?.days ?? []
  const enough = !!first && !!until && !summary?.error && days.length>=rounds && rounds>0
  const windows = auto && enough && Number.isInteger(rounds) && until<'9999-12-31' ?
    Array.from({length:rounds},(_,i)=>researchWindow(first,dayAfter(until),rounds,i,days)) : []
  const differences = differentSettings(replay ? chosen : parents)
  const split = replay && selected.length>1 && (!!differences.length || separate)
  const incompatible = differences.length>0 && !split
  const needsTarget = backtest && !env.targets.length
  const setup = needsTarget || !env.enabled
  const SubmitIcon = {research:FlaskConical, replay:Play, import:FileInput, generate:Sparkles}[action]
  const submitText = {
    research:t('开始研究','Start research'), replay:t('开始回测','Start backtest'),
    generate:t('生成信号','Generate signal'), import:t('导入信号','Import signal'),
  }[action]
  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (busy || setup || incompatible || (backtest && !enough)) return
    const data = new FormData(event.currentTarget)
    setBusy(true)
    setError(undefined)
    try {
      if (backtest) data.set('end',dayAfter(String(data.get('end'))))
      if (replay) {
        data.delete('factors')
        for (const id of selected) data.append('factors',id)
      }
      const body = studyRequest(action,'',data,parentsIds)
      // Reuse a submission ID after a network error, without retaining the token.
      const requests = split ? selected.map(f=>({...body,factors:[f]})) : [body]
      const key = JSON.stringify(requests)
      if (submission.current?.key !== key) submission.current = {key,ids:requests.map(()=>newId())}
      const ids = submission.current.ids
      const path = importing ? '/api/studies/import' : '/api/studies'
      for (const [i,payload] of requests.entries()) {
        await request(path, {...payload,id:ids[i]}, undefined, String(data.get('token')).trim())
      }
      location.hash = split ? link('backtests',ids[1])+'?compare='+ids[0] : link(replay ? 'backtests' : 'research',ids[0])
    } catch (problem) { setError(problem) }
    finally { setBusy(false) }
  }

  return <form className="stack panel" onSubmit={submit}>
    {source && <div className="small stack">
      {!!changed?.length && <span className="muted">{t('已更改','Changed')} · {changed.join(' / ')}</span>}
      <input type="hidden" name="fromReplay" value={source.id}/>
      <a href={link('backtests',source.id)} title={source.id}>{t('原回测','Original backtest')} · {source.target} · {replayLabel(source,t)} {source.retrospective && t('回顾性','Retrospective')} ↗</a>
      {!source.environment ? t('原环境版本未知','Original environment revision unknown') :
        source.environment.revision!==summary?.revision && t('环境版本已变化','Environment revision changed')}
    </div>}
    {!!differences.length && <div className="badge warn" role="alert">{t('参数不同，无法合成','Incompatible settings')} · {differences.join(', ')}</div>}
    {replay ? <fieldset className="signal-picker">
      <legend>{t('选择信号','Choose signals')} · {selected.length}</legend>

      <div className="pick-list">{signals.map(signal=>
        <label className="row" key={signal.id}>
          <input type="checkbox" name="factors" value={signal.id} checked={selected.includes(signal.id)}
            onChange={e => setSelected(e.target.checked ? [...selected,signal.id] : selected.filter(id=>id!==signal.id))}/>
          <span>{signal.title}</span><span className="muted small">{signal.researchEnd}</span>
        </label>)}</div>
      {selected.length>1 && <div className="row">
        <label><input type="radio" checked={split} onChange={()=>setSeparate(true)}/>{t('分开比较','Run separately')}</label>
        <label><input type="radio" checked={!split} onChange={()=>setSeparate(false)} disabled={!!differences.length}/>{t('合成组合','Combine ranks')}</label>
        {split && <span className="small muted">{t('基线','Baseline')} · {signals.find(s=>s.id===selected[0])?.title}</span>}
      </div>}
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
            value={until} onChange={e=>setEnd(e.target.value)}/>
        </label>
      </div>
      {!needsTarget && <label className="field">{t('回测环境','Backtest environment')}
        <select name="target" required value={selectedTarget?.id ?? ''} onChange={e=>setTarget(e.target.value)}>
          {!selectedTarget && <option value="">{t('请选择可用环境','Select available environment')}</option>}
          {options.map(target=><option value={target.id} key={target.id} disabled={!!target.summary.error}>
            {target.label} · {target.days.length} {t('天','days')}
          </option>)}
        </select>
      </label>}
      {summary && !summary.error && <div className="small muted">
        {summary.inputs.join(' / ')} · {summary.nameCount} {t('个标的','symbols')} · {summary.fee} · {summary.latencyNs/1e6} ms
        {windows.length>0 && <div>{t('每轮计划交易日','Scheduled days per round')} · {windows.map(w=>days.filter(d=>d>=w.start && d<w.end).length).join(' / ')}</div>}
      </div>}
      {!needsTarget && !enough && <div role="alert">{t('所选期间交易日不足，请调整环境、日期或轮数','Insufficient scheduled sessions. Adjust target, dates or rounds.')}</div>}
    </> : <label className="field">{t('资料早于','Sources before')}
      <input type="date" name="researchEnd" required defaultValue={minDate && minDate>today ? minDate : today} min={minDate}/>
    </label>}

    {!!feedback.length && <fieldset className="signal-picker">
      <legend>{t('参考回测（可选）','Past backtests (optional)')}</legend>
      <div className="pick-list">{feedback.map(run=>
        <label className="row" key={run.id} title={run.id}>
          <input type="checkbox" name="feedback" value={run.id} defaultChecked={ids(query.get('feedback')).includes(run.id)}/>
          <span>{run.target}</span><span className="muted small">{replayLabel(run,t)}</span>
        </label>)}</div>
    </fieldset>}
    <details className="advanced" open={!!source || importing || (error instanceof Error && ['STUDY_CONFIG_INVALID','STUDY_RESEARCH_DATES'].includes(error.message)) || undefined}>
      <summary><SlidersHorizontal size={16}/>{t('高级设置','Advanced settings')}<ChevronDown size={16}/></summary>
      <div className="stack">
        {!replay && !importing && <label className="field">{t('资料关键词（英文）','Search keywords')}
          <input name="query" defaultValue={keywords} maxLength={300} required/>
        </label>}
        {auto && <label className="field">{t('研究轮数','Rounds')}
          <input name="generations" type="number" min="1" value={rounds || ''} onChange={e=>setRounds(Number(e.target.value))} required/>
        </label>}
        {auto && <label className="row"><input type="checkbox" name="fixedGenerations"/>{t('严格执行指定轮数','Run all requested rounds')}</label>}
        {backtest && <label className="row">
          <input type="checkbox" name="execute" checked={execute} onChange={e=>setExecute(e.target.checked)}/>{t('计算历史账户收益','Include historical account returns')}
        </label>}
        {replay && <label className="row">
          <input type="checkbox" name="retrospective" checked={retrospective} onChange={e=>setRetrospective(e.target.checked)}/>
          {t('允许回看信号生成前的数据','Include dates before the signal cutoff')}
        </label>}
        {!replay && (parents.length ? <input type="hidden" name="config" value={JSON.stringify(parents[0].config)}/>
          : <SignalOptions minutes={idea?.minutes}/>)}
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
      </a> : <button type="submit" disabled={busy || incompatible || (backtest && !enough) || (replay && !selected.length)} className="btn primary">
        <SubmitIcon/>{busy ? t('提交中…','Submitting…') : submitText}
      </button>}
    </div>
  </form>
}

function SignalOptions({minutes}: {minutes?:number}) {
  const {lang,t} = useLang()
  const [config,setConfig] = useState<StudySummary['config']>(()=>signalSettings(minutes))
  const [json,setJson] = useState<string>()
  const [error,setError] = useState<unknown>()
  const fields = signalFields(lang)
  const extra = Object.keys(config).filter(key=>!fields.some(f=>f.key===key))
  const title = t('信号参数','Signal settings')
  function toggle() {
    if (json===undefined) return setJson(JSON.stringify(config,null,2))
    try {
      const next = parseSignalSettings(json)
      const field = jsonOnlyField(next, fields)
      if (field) return setError(field)
      setConfig(next)
      setJson(undefined)
    } catch (e) { setError(e) }
  }
  return <div className="stack">
    <div className="split">
      <h3>{title}</h3>
      <button className="btn compact" type="button" onClick={toggle}>
        {json===undefined ? t('编辑 JSON','Edit JSON') : t('返回表单','Use form')}
      </button>
    </div>
    {json!==undefined ? <>
      <textarea name="config" aria-label={title+' · JSON'} required className="code-input" spellCheck={false} rows={7}
        value={json} onChange={e=>{ setJson(e.target.value); setError(undefined) }}/>
      {typeof error==='string'
        ? <div className="small muted" role="status">{t('请在 JSON 中编辑此参数','Edit this setting in JSON')} · {error}</div>
        : <Feedback error={error}/>}
    </> : <>
      <input type="hidden" name="config" value={JSON.stringify(config)}/>
      <div className="form-pair">
        {fields.map(({key,label,scale,min,required,unit})=>{
          const value = config[key]
          return <label key={key} className="field">
            {label}{unit && ' · '+unit}
            <input type="number" required={required} min={(min ?? Number.MIN_SAFE_INTEGER)/scale} max={Number.MAX_SAFE_INTEGER/scale}
              step={scale===1 ? 1 : 'any'} placeholder={required ? '' : value===null ? t('不限','Unlimited') : t('默认值','Default')}
              defaultValue={typeof value==='number' ? value/scale : ''}
              onChange={e=>{
                const next = {...config}
                if (!e.target.value) delete next[key]
                else next[key] = scale===1 ? e.target.valueAsNumber : Math.round(e.target.valueAsNumber*scale)
                setConfig(next)
              }}/>
          </label>
        })}
      </div>
      <div className="small muted">{t('首次决策从开盘起算，负数表示收盘前。决策间隔为 0 时每天决策一次。','The first decision is relative to the open. Negative values count back from the close. A zero interval schedules one decision per session.')}</div>
      {!!extra.length && <div className="small muted">{t('自定义参数','Custom settings')} · {extra.join(', ')}</div>}
    </>}
  </div>
}
