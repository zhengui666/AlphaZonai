import {useEffect, useRef, useState, type FormEvent} from 'react'
import {ArrowUpRight, ChevronDown, FileInput, FlaskConical, Play, Plus, SlidersHorizontal, Sparkles} from 'lucide-react'
import type {StudySummary} from '../../src/studies'
import {readyFactor} from '../../src/factor-library'
import type {TargetSummary} from '../../src/strategy'
import {signalsOnly,windowError,holdoutGroups} from '../../src/windows'
import {dayAfter, lastDay, differentSettings, replayLabel, parseSignalSettings, studyRequest, replayWeights, scheduledWindows} from './BacktestsData'
import {errorText, link, newId, request, type PageProps} from './client'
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
  const parents = refine ? signals.sort((a,b)=>selected.indexOf(a.id)-selected.indexOf(b.id)) : []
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
  const {t,lang} = useLang()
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
  const [robust,setRobust] = useState(false)
  const [activeDays,setActiveDays] = useState('1')
  const [combination,setCombination] = useState(source?.pairedObservation ? 'paired' : 'combined')
  const originalWeights = replayWeights(source)
  const [weights,setWeights] = useState(originalWeights)
  const [portfolio,setPortfolio] = useState(false)
  const [validationStart,setValidationStart] = useState('')
  const [holdoutStart,setHoldoutStart] = useState('')
  const [execute,setExecute] = useState(source?.execute ?? false)
  const [retrospective,setRetrospective] = useState(source?.retrospective ?? false)
  const [start,setStart] = useState(source?.start ?? (auto ? query.get('start') || undefined : undefined))
  const [busy,setBusy] = useState(false)
  const [error,setError] = useState<unknown>()
  const submission = useRef<{key:string; ids:string[]} | null>(null)
  const chosen = signals.filter(s=>selected.includes(s.id))
  const cutoff = chosen.map(s=>s.researchEnd).sort().at(-1)
  const baseline = previous + '-01-01'
  const first = start ?? (!retrospective && cutoff && cutoff>baseline ? cutoff : baseline)
  const parentsIds = parents.map(s=>s.id)
  const feedback = studies.filter(s => s.action==='replay' && s.status==='completed' && s.factors?.some(id=>parentsIds.includes(id)))
  const [references,setReferences] = useState(ids(query.get('feedback')))
  const minDate = [...parents.map(s=>s.researchEnd),...feedback.filter(s=>references.includes(s.id))
    .flatMap(s=>[s.researchEnd,s.end || ''])].sort().at(-1)
  const last = today.slice(0,4) + '-01-01'
  const until = end ?? (first >= last ? today : previous+'-12-31')
  const changed = source && [
    source.target!==targetId && t('环境','Target'),
    (source.start!==first || source.end && lastDay(source.end)!==until) && t('日期','Dates'),
    Boolean(source.execute)!==execute && t('模式','Mode'),
    Boolean(source.retrospective)!==retrospective && t('回顾性','Retrospective'),
    source.factors?.join()!==selected.join() && t('信号','Signals'),
    combination!==(source.pairedObservation?'paired':'combined') && t('比较方式','Comparison'),
    selected.some(id=>Number(weights[id]??1)!==Number(originalWeights[id]??1)) && t('排名权重','Rank weights'),
  ].filter(Boolean)
  const options = env.targets.map(target=>{
    const days=backtest ? target.summary.dates.filter(d=>d>=first && d<=until) : []
    return {...target,days}
  })
  const selectedTarget = targetId || !backtest ? options.find(x=>x.id===targetId) :
    options.reduce<typeof options[number]|undefined>((best,x)=>!x.summary.error && (!best || x.days.length>best.days.length) ? x : best,undefined)
  const summary = selectedTarget?.summary
  const accountRules = summary?.exitRule && [
    summary.postOnlyEntry && t('只挂单入场','Post-only entry'),
    summary.exitRule==='deselection' ? t('信号退出，日内平仓','Signal exits and intraday close')
      : summary.exitRule==='close' ? t('仅收盘时段平仓','Close windows only') : t('按观察时长退出','Timed exit at horizon'),
  ].filter(Boolean).join(' · ')
  const days = selectedTarget?.days ?? []
  const endExclusive = until && until<'9999-12-31' ? dayAfter(until) : ''
  let issue = !summary ? 'STRATEGY_TARGET_MISSING' : summary.error ||
    (!first || !endExclusive ? 'INVALID_DATES' : windowError(summary,first,endExclusive,execute,auto?rounds:undefined))
  const restricted = summary && signalsOnly(summary)
  const [submitted,setSubmitted] = useState<string[]>([])
  const differences = differentSettings(replay ? chosen : parents)
  const split = replay && selected.length>1 && (!!differences.length || combination==='separate')
  const paired = replay && selected.length===2 && !split && combination==='paired'
  const quoteTarget = summary?.inputs.includes('QuoteTick') && !summary.observationOnly
  if (!issue && ((portfolio || paired) && !quoteTarget || paired && execute)) issue='STRATEGY_PLAN_INVALID'
  let windows:ReturnType<typeof scheduledWindows>=[]
  if (auto && !issue) {
    try {
      windows = scheduledWindows(first,endExclusive,rounds,days,
        portfolio ? {validationStart:validationStart||undefined,holdoutStart:holdoutStart||undefined,
          stability:execute && robust ? {minActiveDaysPerBlock:Number(activeDays)||1} : undefined} : undefined)
    } catch { issue='STUDY_RESEARCH_DATES' }
  }
  const enough = !issue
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
    const form = event.currentTarget
    const data = new FormData(form)
    setBusy(true)
    setError(undefined)
    try {
      if (backtest) data.set('end',endExclusive)
      if (replay) {
        data.delete('factors')
        for (const id of selected) data.append('factors',id)
      }
      if (data.has('brief') && !String(data.get('brief')).trim()) throw Error('STUDY_BRIEF_REQUIRED')
      const body = studyRequest(action,'',data,parentsIds)
      // Reuse a submission ID after a network error, without retaining the token.
      const requests = split ? selected.map(f=>({...body,factors:[f]})) : [body]
      const key = JSON.stringify(requests)
      if (submission.current?.key !== key) {
        submission.current = {key,ids:requests.map(()=>newId())}
        setSubmitted([])
      }
      const ids = submission.current.ids
      const accepted = new Set(submitted.filter(id=>ids.includes(id)))
      const path = importing ? '/api/studies/import' : '/api/studies'
      for (const [i,payload] of requests.entries()) {
        if (accepted.has(ids[i])) continue
        await request(path, {...payload,id:ids[i]}, undefined, String(data.get('token')).trim())
        accepted.add(ids[i])
        if (split) setSubmitted([...accepted])
      }
      if (!split) location.hash = link(replay ? 'backtests' : 'research',ids[0])
    } catch (problem) {
      setError(problem)
      if (problem instanceof Error && 'field' in problem && typeof problem.field==='string') {
        const field = form.elements.namedItem(problem.field)
        if (field instanceof HTMLElement) {
          const group=field.closest('details')
          if (group) group.open=true
          field.focus()
        }
      }
    }
    finally { setBusy(false) }
  }

  if (submitted.length && submitted.length===submission.current?.ids.length) {
    return <BatchResults ids={submitted} titles={selected.map(id=>signals.find(s=>s.id===id)?.title)}/>
  }
  return <form className="stack panel" onSubmit={submit}>
    {!!submitted.length && <BatchResults ids={submitted}/>}
    {source && <div className="small stack">
      {!!changed?.length && <span className="muted">{t('已更改','Changed')} · {changed.join(' / ')}</span>}
      <input type="hidden" name="fromReplay" value={source.id}/>
      {source.basis && <input type="hidden" name="sourceBasis"/>}
      {source.factors?.length===1 && selected.length===1 && source.factors[0]===selected[0] && source.rankWeights &&
        <input type="hidden" name="rankWeights" value={source.rankWeights[0]}/>}
      <a href={link('backtests',source.id)} title={source.id}>{t('原回测','Original backtest')} · {source.target} · {replayLabel(source,t)} {source.retrospective && t('回顾性','Retrospective')} ↗</a>
      {!source.environment ? t('原环境版本未知','Original environment revision unknown') :
        source.environment.revision!==summary?.revision && t('环境版本已变化','Environment revision changed')}
    </div>}
    {!!differences.length && <div className="badge warn" role="alert">{t('参数不同，无法合成','Incompatible settings')} · {differences.join(', ')}</div>}
    {replay ? <fieldset className="signal-picker stack">
      <legend>{t('选择信号','Choose signals')} · {selected.length}</legend>

      <div className="pick-list">{signals.map(signal=>
        <label className="row" key={signal.id}>
          <input type="checkbox" name="factors" value={signal.id} checked={selected.includes(signal.id)}
            onChange={e => {
              if (paired) setCombination('combined')
              setSelected(e.target.checked ? [...selected,signal.id] : selected.filter(id=>id!==signal.id))
            }}/>
          <span>{signal.title}</span><span className="muted small">{signal.researchEnd}</span>
        </label>)}</div>
      {selected.length>1 && <div className="row segments">
        <label><input type="radio" name="combination" value="separate" checked={split} onChange={()=>setCombination('separate')}/>{t('分开比较','Run separately')}</label>
        <label><input type="radio" name="combination" value="combined" checked={!split && !paired} onChange={()=>setCombination('combined')} disabled={!!differences.length}/>{t('合成组合','Combine ranks')}</label>
        {selected.length===2 && <label title={t('要求相同信号参数、仅信号模式和报价行情','Requires matching settings, signals-only mode and quote data')}><input type="radio" name="combination" value="paired" checked={paired}
          disabled={!!differences.length || execute || !quoteTarget} onChange={()=>setCombination('paired')}/>{t('同刻配对观察','Paired observation')}</label>}
        {split && <span className="small muted">{t('基线','Baseline')} · {signals.find(s=>s.id===selected[0])?.title}</span>}
      </div>}
      {paired ? <div className="stack">
        <input type="hidden" name="pairedObservation"/>
        <div className="split">
          <div>{selected.map((id,i)=><div key={id}>{i?t('候选','Candidate'):t('基准','Baseline')} · {signals.find(s=>s.id===id)?.title}</div>)}</div>
          <button className="btn compact" type="button" onClick={()=>setSelected([...selected].reverse())}>{t('交换顺序','Swap order')}</button>
        </div>
        <small>{t('在同一时钟上分别选股，比较候选与基准的报价回报。','Compare independent picks and quote returns on a shared clock.')}</small>
      </div> : selected.length>1 && !split && <RankWeights ids={selected} values={weights} setValues={setWeights}
        label={id=>signals.find(s=>s.id===id)?.title ?? id}/>}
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
          placeholder={t('想改善哪项决定？现在怎么做，用什么结果判断？','Which decision should improve? Describe the current approach and the outcome to compare.')}/>
      </label>
    </>}

    {backtest ? <>
      <div className="form-pair">
        <label className="field">{t('开始日期 · UTC','Start date · UTC')}
          <input type="date" name="start" required min={retrospective ? undefined : cutoff}
            value={first} onChange={e=>setStart(e.target.value)}/>
        </label>
        <label className="field">{t('结束日期（含）· UTC','End date (inclusive) · UTC')}
          <input type="date" name="end" required min={first} max="9999-12-30"
            value={until} onChange={e=>setEnd(e.target.value)}/>
        </label>
      </div>
      {!needsTarget && <label className="field">{t('回测环境','Backtest environment')}
        <select name="target" required value={selectedTarget?.id ?? ''} onChange={e=>setTarget(e.target.value)}>
          {!selectedTarget && <option value="">{t('请选择可用环境','Select available environment')}</option>}
          {options.map(target=><option value={target.id} key={target.id} disabled={!!target.summary.error}>
            {target.label} · {target.summary.error ? errorText(Error(target.summary.error),lang) : target.days.length+t(' 天',' days')}
          </option>)}
        </select>
      </label>}
      {summary && !summary.error && <div className="small muted">
        {summary.inputs.join(' / ')} · {summary.nameCount} {t('个标的','symbols')} · {summary.fee} · {summary.latencyNs/1e6} ms
        {accountRules && <div>{accountRules}</div>}
        {windows.length>0 && <ol className="schedule">{windows.map((w,i)=>
          <li key={w.start} className={i>=rounds?'comparison-stage':undefined}>
            <b>{i===rounds?t('验证期','Validation'):i>rounds?t('留出期','Holdout'):t('开发第 '+(i+1)+' 轮','Development '+(i+1))}</b>
            <span>{w.start} – {lastDay(w.end)}</span>
            {w.sessions}{t(' 个计划交易日',' scheduled sessions')}</li>)}</ol>}
      </div>}
      {summary && <div className="row segments">
        <label><input type="radio" name="mode" checked={!execute} onChange={()=>setExecute(false)}/>{t('仅信号','Signals only')}</label>
        <label><input type="radio" name="mode" checked={execute} disabled={restricted || paired} onChange={()=>setExecute(true)}/>{t('历史账户','Historical account')}</label>
        {execute && <input type="hidden" name="execute"/>}
        {restricted && <span className="small muted">{t('此环境仅支持信号观察','This target only supports observation')}</span>}
      </div>}
      {!needsTarget && issue && <div className="feedback" role="alert">
        {issue==='STUDY_RESEARCH_DATES' && portfolio ?
          execute && robust ?
            t(`请检查分期日期。每轮开发至少一天，验证期和留出期各需至少 ${3*(Number(activeDays)||1)} 个交易日。`,`Check the split dates. Allow one day per round and at least ${3*(Number(activeDays)||1)} sessions each for validation and holdout.`) :
            t('请检查验证期和留出期首日是否在日程内，并为每轮开发留出至少一个交易日。','Choose scheduled dates for validation and holdout and allow at least one development session per round.') :
          issue==='STRATEGY_PLAN_INVALID' && (portfolio || paired) ?
          t('组合搜索和配对观察需要支持报价的环境。','Portfolio search and paired observation require a quote target.') :
          issue==='STRATEGY_BACKTEST_DATES' && summary?.observationOnly ?
          t('所选范围内每天都需要 UTC 日历记录','Every UTC date must be scheduled') : errorText(Error(issue),lang)}
      </div>}
    </> : <label className="field">{t('资料早于','Sources before')}
      <input type="date" name="researchEnd" required defaultValue={minDate && minDate>today ? minDate : today} min={minDate}/>
    </label>}
    {action==='generate' && <>
      <label className="field">{t('信号运行环境（可选）','Signal environment (optional)')}
        <select name="target" value={targetId ?? ''} onChange={e=>setTarget(e.target.value)}>
          <option value="">{t('仅按研究说明生成','Use brief only')}</option>
          {options.map(({id,label,summary})=><option key={id} value={id} disabled={!!summary.error}>
            {label} · {summary.inputs?.join(' / ')} {summary.barSpecs?.join(', ')}
          </option>)}
        </select>
      </label>
      {accountRules && <div className="small muted">{accountRules}</div>}
      {!restricted && <label className="row"><input type="checkbox" name="execute"/>
        {t('为历史账户设计信号，本次只生成代码','Design for historical account replay. Generate code only.')}</label>}
    </>}

    {!!feedback.length && <fieldset className="signal-picker">
      <legend>{t('参考回测（可选）','Past backtests (optional)')}</legend>
      <div className="pick-list">{feedback.map(run=>
        <label className="row" key={run.id} title={run.id}>
          <input type="checkbox" name="feedback" value={run.id} checked={references.includes(run.id)} onChange={e=>setReferences(e.target.checked?[...references,run.id]:references.filter(id=>id!==run.id))}/>
          <span>{run.target}</span><span className="muted small">{replayLabel(run,t)}</span>
        </label>)}</div>
    </fieldset>}
    <details className="advanced" open={!!source || importing || query.has('contextReplays') || (error instanceof Error && ['STUDY_CONFIG_INVALID','STUDY_RESEARCH_DATES','STUDY_BASIS_INVALID','STUDY_LINEAGE_DATES'].includes(error.message)) || undefined}>
      <summary><SlidersHorizontal size={16}/>{t('高级设置','Advanced settings')}<ChevronDown size={16}/></summary>
      <div className="stack">
        {!importing && <fieldset className="stack">
          <legend>{t('研究依据（可选）','Research inputs (optional)')}</legend>
          {!replay && <label className="field">{t('供模型参考的案例 · 回测 ID','Cases for the model · backtest IDs')}
            <textarea name="contextReplays" rows={2} defaultValue={query.get('contextReplays')??''} placeholder={t('多个 ID 用逗号或换行分隔','Separate IDs with commas or line breaks')}/>
            <small className="muted">{auto?t('案例及其上游资料须早于研究首日。','Cases and their inputs must predate the study start.'):
              t('案例及其上游资料须早于资料截止日。','Cases and their inputs must predate the source cutoff.')}</small>
          </label>}
          <label className="field">{t('影响过选择的全部回测 ID','All backtest IDs used for selection')}
            <textarea name="selectedBy" rows={2} defaultValue={source?.basis?.selectedBy?.join('\n')}
              placeholder={t('包括未选中的结果，仅记录范围','Include rejected alternatives. Only the references are recorded.')}/>
          </label>
          <label className="field">{t('外部结果最晚日期（含）· UTC','Latest date in external results (inclusive) · UTC')}
            <input name="externalEnd" type="date" max="9999-12-30" defaultValue={source?.basis?.externalEnd && lastDay(source.basis.externalEnd)}/>
          </label>
          <label className="row"><input type="checkbox" name="incomplete" defaultChecked={source?.basis?.incomplete}/>
            {t('还有无法追溯的依据','Some inputs cannot be traced')}</label>
        </fieldset>}
        {!replay && !importing && <label className="field">{t('资料关键词（英文）','Search keywords')}
          <input name="query" defaultValue={keywords} maxLength={300} required/>
        </label>}
        {!replay && !importing && <label className="field">{t('主检索论文上限（默认 2）','Primary paper limit (default 2)')}
          <input type="number" name="literatureLimit" min="1" max="12" placeholder="2"/>
        </label>}
        {auto && <fieldset className="stack">
          <legend>{t('多因子组合研究（可选）','Portfolio search (optional)')}</legend>
          <label className="field">{t('填写主指标和方向以启用','Enter metric and direction to enable')}<input name="objective" maxLength={1000} onChange={e=>setPortfolio(!!e.target.value.trim())}/></label>
          <fieldset hidden={!portfolio} disabled={!portfolio}><div className="stack">
          <PortfolioOptions/>
          <label className="field">{t('约束，每行一条','Constraints, one per line')}<textarea name="constraints"/></label>
          {execute && <>
            <label className="row"><input type="checkbox" checked={robust} name="stability" onChange={e=>setRobust(e.target.checked)}/>
              {t('将验证期和留出期各分三段检查','Check three time blocks in both validation and holdout')}</label>
            {robust && <>
              <label className="field">{t('验证期须超过全部单因子','Beat every single in validation')}
                <select name="beatSinglesBy">
                  <option value="">{t('不要求','Optional')}</option>
                  <option value="netPnl">{t('净损益','Net P&L')}</option>
                  <option value="worstBlockNet">{t('最差时段净损益','Worst block net P&L')}</option>
                  <option value="netExBestDay">{t('剔除最佳日的净损益','Net P&L excluding best day')}</option>
                </select>
              </label>
              <label className="field">{t('留出期盈利要求','Holdout profit requirement')}
                <select name="holdoutProfit">
                  <option value="">{t('不要求','Optional')}</option>
                  <option value="positiveNet">{t('净损益为正','Positive net P&L')}</option>
                  <option value="positiveExBestDay">{t('剔除最佳日后仍盈利','Profitable without the best day')}</option>
                </select>
              </label>
              <label className="field">{t('每段最少成交天数','Minimum active days per block')}<input type="number" name="activeDays" min="1" value={activeDays} onChange={e=>setActiveDays(e.target.value)} required/></label>
              <label className="field">{t('三个时段中至少盈利几段','Minimum profitable blocks out of three')}<input type="number" name="positiveBlocks" min="0" max="3" defaultValue="0" required/></label>
            </>}
          </>}
          <label className="field">{t('额外组合，每行一组，分支从 1 开始','Extra groups, one per line, branches start at 1')}
            <textarea name="additionalGroups" placeholder={'1,3\n2,4'}/>
          </label>
          <div className="form-pair">
            <label className="field">{t('验证首日 · UTC','Validation starts · UTC')}
              <input type="date" name="validationStart" value={validationStart} onChange={e=>setValidationStart(e.target.value)}/>
            </label>
            <label className="field">{t('留出首日 · UTC','Holdout starts · UTC')}
              <input type="date" name="holdoutStart" value={holdoutStart} onChange={e=>setHoldoutStart(e.target.value)}/>
            </label>
          </div>
          <small>{t('留空时按交易日分为开发 60%、验证 20%、留出 20%。','Leave blank to split scheduled days into 60% development, 20% validation and 20% holdout.')}</small>
          </div></fieldset>
        </fieldset>}
        {auto && <label className="field">{t('研究轮数','Rounds')}
          <input name="generations" type="number" min="1" value={rounds || ''} onChange={e=>setRounds(Number(e.target.value))} required/>
        </label>}
        {auto && <label className="row"><input type="checkbox" name="fixedGenerations"/>{t('严格执行指定轮数','Run all requested rounds')}</label>}
        {replay && <label className="row">
          <input type="checkbox" name="retrospective" checked={retrospective} onChange={e=>setRetrospective(e.target.checked)}/>
          {t('允许回看信号生成前的数据','Include dates before the signal cutoff')}
        </label>}
        {!replay && (parents.length ? <input type="hidden" name="config" value={JSON.stringify(parents[0].config)}/>
          : <SignalOptions minutes={idea?.minutes} sampled={!!selectedTarget?.summary.quoteSampling}/>)}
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

function RankWeights({ids,values,setValues,label}:{
  ids:string[];values:Record<string,string>;setValues:(next:Record<string,string>)=>void;label:(id:string)=>string
}) {
  const {t}=useLang()
  const explicit=ids.some(id=>values[id]!=null)
  return <div>
    <div className="split">
      <b>{t('排名权重','Rank weights')}</b>
      <button className="btn compact" type="button" onClick={()=>setValues(Object.fromEntries(ids.map(id=>[id,'1'])))}>
        {t('设为等权','Set equal weights')}</button>
    </div>
    <div className="rank-fields">{ids.map(id=><label key={id} className="field">
      <span title={label(id)}>{label(id)}</span>
      <input type="number" min="1" max="10000" required name={explicit?'rankWeights':undefined} value={values[id]??'1'}
        onChange={event=>setValues({...values,[id]:event.target.value})}/>
    </label>)}</div>
      <small className="muted">{t('默认等权。权重只影响排名，资金分配由策略决定。','Equal by default. The strategy controls capital allocation separately.')}</small>
  </div>
}

function PortfolioOptions() {
  const {t}=useLang()
  const [branches,setBranches]=useState(4)
  const [weights,setWeights]=useState<Record<string,string>>({})
  const [controls,setControls]=useState<string[]>([])
  const ids=Number.isInteger(branches) && branches>=2 && branches<=8 ? Array.from({length:branches},(_,i)=>String(i+1)) : []
  const count=holdoutGroups(ids,ids.map(id=>Number(weights[id]??1)),controls).length
  const labels={members:t('各成员','Members'),leaveOneOut:t('逐个去除','Leave one out'),equalWeight:t('等权','Equal weight')}
  return <>
    <label className="field">{t('分支数','Branches')}
      <input type="number" name="branches" min="2" max="8" value={branches||''} required onChange={e=>setBranches(Number(e.target.value))}/>
    </label>
    {!!ids.length && <RankWeights ids={ids} values={weights} setValues={setWeights} label={i=>t('分支 ','Branch ')+i}/>}
    <fieldset>
      <legend>{t('留出期对照','Holdout controls')}</legend>
      <div className="row segments">{Object.entries(labels).map(([key,label])=><label key={key}>
        <input type="checkbox" name="holdoutControls" value={key} checked={controls.includes(key)}
          onChange={e=>setControls(e.target.checked?[...controls,key]:controls.filter(c=>c!==key))}/>{label}
      </label>)}</div>
      {!!ids.length && <small className="muted" aria-live="polite">
        {t('假设全部分支保留并入选，去重后预计新增 '+count+' 次历史回放。','Estimated additional backtests if all branches are retained and selected · '+count)}
      </small>}
    </fieldset>
  </>
}

function SignalOptions({minutes,sampled}: {minutes?:number;sampled:boolean}) {
  const {lang,t} = useLang()
  const [edited,setConfig] = useState<StudySummary['config']>()
  const config:StudySummary['config'] = edited ?? signalSettings(minutes,sampled)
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
      <div className="form-pair" key={String(sampled)}>
        {fields.map(({key,label,scale,min,required,unit})=>{
          const value = config[key]
          return <label key={key} className="field">
            {label}{unit && ' · '+unit}
            <input type="number" required={required} min={(min ?? Number.MIN_SAFE_INTEGER)/scale} max={Number.MAX_SAFE_INTEGER/scale}
              step={scale===1 ? 1 : 'any'} placeholder={required ? '' : value===null ? t('不限','Unlimited') : t('默认值','Default')}
              defaultValue={typeof value==='number' ? value/scale : ''}
              onChange={e=>{
                const next = {...config}
                if (!e.target.value && key==='top') next.top=null
                else if (!e.target.value) delete next[key]
                else next[key] = scale===1 ? e.target.valueAsNumber : Math.round(e.target.valueAsNumber*scale)
                setConfig(next)
              }}/>
          </label>
        })}
      </div>
      <div className="small muted">{t('首次决策从开盘起算，负数表示收盘前。决策间隔为 0 时每天决策一次。观察时长只用于计量，持仓由信号决定。','First decision is relative to the open. Negative values count back from the close. A zero interval schedules one decision per session. The observation horizon measures outcomes independently of exits.')}</div>
      {!!extra.length && <div className="small muted">{t('自定义参数','Custom settings')} · {extra.join(', ')}</div>}
    </>}
  </div>
}

function BatchResults({ids:submitted,titles}:{ids:string[];titles?:(string|undefined)[]}) {
  const {t}=useLang()
  return <section className="batch-results" aria-live="polite">
      <h2>{t('已提交回测','Submitted backtests')}</h2>
      {submitted.map((id,i)=><div key={id} className="split">
        <a href={link('backtests',id)} target="_blank" rel="noopener">{i+1} · {titles?.[i] || id}{titles?.[i] && ' · '+id.slice(0,8)} ↗</a>
        {i ? <a target="_blank" rel="noopener" href={link('backtests',id)+'?compare='+submitted[0]}>{t('对比基线','Compare to baseline')} ↗</a> : t('基线','Baseline')}
      </div>)}
    </section>
}
