import { useEffect, useState, type FormEvent } from 'react'
import type { modelUsage } from '../../src/model-log.ts'
import type { ModelChoice, ResearchProfile, Connection } from '../../src/model-settings.ts'
import type { Target } from '../../src/strategy.ts'
import { useApi, useLang, errorText, link, request, stamp, fmt, Notice, External, Icon, Status, type PageProps } from './shared.tsx'
import { changes, type Preferences, type Section } from './settings.ts'
import './settings.css'

export default function Settings({parts}: PageProps) {
  const {t} = useLang()
  const settings = useApi<Preferences | {writable:false}>('/api/settings')
  const tabs = [
    ['model','layers',t('模型与账号','Models & accounts')],
    ['data','factors',t('数据与访问','Data & access')],
    ['nautilus','backtests','NautilusTrader'],
    ['review','review',t('自动复盘','Daily review')],
    ['runtime','chart',t('运行与用量','Runtime & usage')]
  ] as const
  const active = tabs.find(([id]) => id === parts[1]) ?? tabs[0]
  const config = settings.data?.writable ? settings.data : null
  return <div className="settings split">
    <aside className="rail">
      <h1>{t('设置','Settings')}</h1>
      <nav aria-label={t('设置分区','Settings sections')}>
        {tabs.map(([id,icon,label]) => <a className={'item'+(active[0]===id?' active':'')} key={id}
          href={link('settings',id)} aria-current={active[0]===id?'page':undefined}><Icon name={icon}/>{label}</a>)}
      </nav>
      <select aria-label={t('设置分区','Settings section')} value={active[0]}
        onChange={e=>location.hash=link('settings',e.target.value)}>
        {tabs.map(([id,,label]) => <option key={id} value={id}>{label}</option>)}
      </select>
    </aside>
    <div className="page">
      <h2 className="page-head">{active[2]}</h2>
      {active[0]==='runtime' ? <Runtime usage={!!config}/> :
        settings.error ? <Notice error={settings.error} retry={settings.reload}/> :
        !settings.data ? <Notice loading/> : !config && <div className="stack">
          <p>{t('请在服务所在电脑访问，或通过 Cloudflare Access 登录后管理设置。','Open this page on the host computer or sign in through Cloudflare Access to manage settings.')}</p>
          <a href={link('settings','runtime')}>{t('查看运行状态','View runtime status')} →</a>
        </div>}
      {config && <>
        <div hidden={active[0]!=='model'}><Models initial={config.model}/></div>
        {(['data','nautilus','review'] as const).map(section =>
          <div key={section} hidden={active[0]!==section}><PreferencesForm initial={config} section={section}/></div>)}
      </>}
    </div>
  </div>
}

function Connected({value}:{value:boolean}) {
  const {t}=useLang()
  return <span className={'settings-connection '+(value?'success':'muted')}>
    {value?t('已连接','Connected'):t('未连接','Disconnected')}
  </span>
}

type ModelPrefs = Preferences['model']
type RoleId = 'default' | ResearchProfile
type SaveModel = (payload:object) => Promise<boolean>

function Models({initial}:{initial:ModelPrefs}) {
  const {t,lang}=useLang()
  const [model, setModel]=useState(initial)
  const [busy,setBusy]=useState(false)
  const [error,setError]=useState<unknown>(null)
  const [key,setKey]=useState('')
  const device=model.chatGPT
  const waiting=device.status==='waiting'
  const roles: [RoleId,string][]=[
    ['default',t('默认模型','Default model')],['lead',t('统筹','Lead')],['research',t('研究','Research')],
    ['coder',t('编程','Coder')],['reviewer',t('评审','Reviewer')]
  ]

  useEffect(()=>{
    if (!waiting || busy) return
    let active=true
    let timer:number
    async function refresh() {
      try {
        const current=await request<Preferences|{writable:false}>('/api/settings')
        if (!active) return
        if (!current.writable) {setError(new Error('SETTINGS_ACCESS')); return}
        setModel(current.model)
        setError(null)
        if (current.model.chatGPT.status!=='waiting') return
      } catch (err) {if (active) setError(err)}
      if (active) timer=window.setTimeout(refresh,3000)
    }
    timer=window.setTimeout(refresh,3000)
    return ()=>{active=false;clearTimeout(timer)}
  },[waiting,busy])

  const save: SaveModel=async payload=>{
    setBusy(true)
    setError(null)
    try {
      setModel((await request<Preferences>('/api/settings/model',payload)).model)
      return true
    } catch(err) {setError(err);return false}
    finally {setBusy(false)}
  }
  return <fieldset className="settings-group stack" disabled={busy}>
    {model.error && <Notice error={errorText(model.error,lang)}/>}
    <div className="settings-providers">
      <div className="settings-provider">
        <div className="settings-line"><strong>ChatGPT</strong><Connected value={model.chatGPTConnected}/></div>
        {waiting ? <>
          <div>{t('在登录页面输入设备码','Enter this device code on the sign-in page')}</div>
          <strong className="num settings-code">{device.code}</strong>
          <div className="muted small">{t('到期时间','Expires')} {stamp(device.expiresAt)} UTC+8</div>
          <div className="settings-line"><External href={device.url}>{t('打开登录页面','Open sign-in page')}</External>
            <button onClick={()=>save({action:'cancel-chatgpt-login'})}>{t('取消','Cancel')}</button></div>
        </> : <>
          <p className="muted">{model.chatGPTConnected?t('已通过 ChatGPT 账号授权。','Authorized with your ChatGPT account.'):t('使用设备码登录 ChatGPT。','Sign in to ChatGPT with a device code.')}</p>
          {device.status==='failed' && <p role="alert" className="error">{t('登录未完成，请重试。','Sign-in failed. Please try again.')}</p>}
          <button onClick={()=>save({action:model.chatGPTConnected?'disconnect-chatgpt':'start-chatgpt-login'})}>
            {model.chatGPTConnected?t('断开连接','Disconnect'):t('登录 ChatGPT','Sign in with ChatGPT')}
          </button>
        </>}
      </div>
      <form className="settings-provider" onSubmit={async e=>{
        e.preventDefault()
        if (await save({action:'connect-api-key',key})) setKey('')
      }}>
        <div className="settings-line"><strong>OpenAI API</strong><Connected value={model.connected}/></div>
        <input type="password" aria-label="OpenAI API Key" placeholder={model.connected?t('输入新 API Key','Enter replacement API key'):'API Key'} required
          minLength={16} maxLength={512} autoComplete="new-password" value={key} onChange={e=>setKey(e.target.value)}/>
        <div className="row">
          <button disabled={!key}>{model.connected?t('更换密钥','Replace key'):t('连接','Connect')}</button>
          {model.connected && <button type="button" className="ghost" onClick={()=>save({action:'disconnect-api-key'})}>{t('断开连接','Disconnect')}</button>}
        </div>
      </form>
    </div>
    {error!=null && <p role="alert" className="error">{errorText(error,lang)}</p>}
    <div className="settings-slab">
      <h3>{t('研究角色','Research roles')}</h3>
      <p className="muted">{model.models.length?t('未单独指定的角色沿用默认模型。','Roles without an override use the default model.'):
        model.connected||model.chatGPTConnected?t('暂未获取到可用模型，请稍后刷新。','The model catalog is empty. Refresh to try again.'):
        t('连接账号后可选择模型、推理强度和服务等级。','Connect an account to set models, reasoning effort and service tier.')}</p>
      {roles.map(([role,label])=><Role key={role} role={role} label={label} model={model} save={save}/>)}
    </div>
  </fieldset>
}

const provider=(connection:Connection)=>connection==='chatgpt'?'ChatGPT':'API Key'
function Role({role,label,model,save}:{role:RoleId;label:string;model:ModelPrefs;save:SaveModel}) {
  const {t}=useLang()
  const current=role==='default'?model.defaults:model.profiles[role]
  const [draft,setDraft]=useState<ModelChoice>()
  const effortLabel=(id:string)=>t(({none:'无',minimal:'最低',low:'低',medium:'中',high:'高',xhigh:'极高',max:'最大'} as Record<string,string>)[id]??id,id)
  const selected=model.models.findIndex(m=>m.connection===draft?.connection&&m.id===draft.model)
  const option=model.models[selected]
  function choose(index:number) {
    const m=model.models[index]
    setDraft({model:m.id,connection:m.connection,effort:m.defaultEffort,serviceTier:m.defaultServiceTier})
  }
  const editable=!!model.models.length
  const reset=role!=='default' && current &&
    <button className="ghost" onClick={async()=>{if(await save({action:'clear-profile',profile:role}))setDraft(undefined)}}>
      {t('恢复默认','Use default')}
    </button>
  return <div className="settings-role">
    <div className="settings-line">
      <div><strong>{label}</strong>
        <div className="muted small">{current?[provider(current.connection),current.model,effortLabel(current.effort),current.serviceTier].filter(Boolean).join(' · '):
          role==='default'?t('未设置','Not set'):t('沿用默认','Inherited')}</div></div>
      {!draft && (editable?<button aria-label={t('设置'+label,'Edit '+label)} onClick={()=>{
        const start=current ?? model.defaults
        if(start && model.models.some(m=>m.id===start.model && m.connection===start.connection))setDraft(start)
        else choose(0)
      }}>{t('设置','Edit')}</button>:reset)}
    </div>
    {draft && <div className="settings-slab">
      <div className="settings-role-fields">
        <label>{t('连接与模型','Connection & model')}
          <select value={selected} onChange={e=>choose(Number(e.target.value))}>
            {!option && <option value={-1} disabled>{t('模型不可用','Model unavailable')}</option>}
            {model.models.map((m,i)=><option value={i} key={i}>{provider(m.connection)} · {m.name || m.id}</option>)}
          </select>
        </label>
        <label>{t('推理强度','Reasoning effort')}
          <select value={draft.effort} onChange={e=>setDraft({...draft,effort:e.target.value})}>
            {option?.efforts.map(x=><option key={x} value={x}>{effortLabel(x)}</option>)}
          </select>
        </label>
        <label>{t('服务等级','Service tier')}
          <select value={draft.serviceTier??''} onChange={e=>setDraft({...draft,serviceTier:e.target.value || null})}>
            <option value="">{t('标准','Standard')}</option>
            {option?.serviceTiers.map(x=><option key={x}>{x}</option>)}
          </select>
        </label>
      </div>
      <div className="row">
        <button className="primary" disabled={!option} onClick={async()=>{
          const action=role==='default'?{action:'set-default'}:{action:'set-profile',profile:role}
          const {connection,model,effort,serviceTier}=draft
          if(await save({...action,connection,model,effort,serviceTier})) setDraft(undefined)
        }}>{t('保存','Save')}</button>
        <button onClick={()=>setDraft(undefined)}>{t('取消','Cancel')}</button>{reset}
      </div>
    </div>}
  </div>
}

function PreferencesForm({section,initial}:{section:Section;initial:Preferences}) {
  const {lang,t}=useLang()
  const [saved,setSaved]=useState(initial)
  const [targets,setTargets]=useState(initial.nautilus.targets)
  const [version,setVersion]=useState(0)
  const [busy,setBusy]=useState(false)
  const [error,setError]=useState<unknown>()
  const [done,setDone]=useState(false)
  const review=saved.review
  const data=saved.data

  function reset(next:Preferences) {
    setSaved(next)
    setTargets(next.nautilus.targets)
    setVersion(v=>v+1)
    setError(undefined)
    setDone(false)
  }
  async function submit(event:FormEvent<HTMLFormElement>) {
    event.preventDefault()
    const patch=changes(section,saved,new FormData(event.currentTarget),targets)
    setError(undefined)
    if (section==='nautilus' && targets.some(target=>!target.roles.length)) {
      setError(new Error('STRATEGY_TARGET_CONFIG'))
      return
    }
    setBusy(true)
    try {
      if (Object.keys(patch).length) reset(await request<Preferences>('/api/settings/'+section,patch))
      setDone(true)
    } catch(e) {setError(e)}
    finally {setBusy(false)}
  }
  const conflict=error instanceof Error && error.message==='TARGETS_CHANGED'
  return <form key={version} onSubmit={submit} onChange={()=>{setDone(false);setError(undefined)}}>
    <fieldset className="settings-group stack" disabled={busy}>
      {section==='review' && <>
        <div className="settings-slab">
          <label className="settings-check">
            <input name="enabled" type="checkbox" defaultChecked={review.enabled}/>{t('每天自动复盘','Run a daily review')}
          </label>
          <p className="muted">{t('复盘前一天的交易活动，模拟和实盘分开处理。','Review the previous day’s activity separately for paper and live accounts.')}</p>
        </div>
        <div className="settings-cols">
          <label>{t('执行时间','Time')} (UTC+8)<input type="time" name="time" defaultValue={review.time} required/></label>
          <label>{t('报告语言','Report language')}<select name="language" defaultValue={review.language}>
            <option value="zh-CN">简体中文</option><option value="en">English</option>
          </select></label>
        </div>
        <label>{t('复盘目标','Review objective')}<textarea rows={5} maxLength={2000} name="objective" defaultValue={review.objective}/></label>
      </>}
      {section==='data' && <>
        <label>{t('NautilusTrader 数据目录','NautilusTrader catalog')}<input required name="catalog" defaultValue={data.catalog}/></label>
        <div className="settings-slab">
          <h3>{t('因子来源','Factor sources')}</h3>
          <p className="muted">{t('每行填写一个清单地址，本地和公开来源各最多 16 个。','One manifest per line, up to 16 entries per source type.')}</p>
          <div className="settings-cols">
            <label>{t('本地文件路径','Local file paths')}<textarea name="local" rows={4} defaultValue={data.factorSources?.local?.join('\n')}/></label>
            <label>{t('公开 HTTPS 地址','Public HTTPS URLs')}<textarea name="public" rows={4} defaultValue={data.factorSources?.public?.join('\n')}/></label>
          </div>
        </div>
        <div className="settings-slab">
          <h3>{t('服务进程','Server')}</h3>
          <p className="muted">{t('以下三项重启服务后生效。切换状态目录不会迁移已有数据。','The next three settings apply on restart. Changing state directories leaves existing data in place.')}</p>
          <label>{t('状态目录','State directory')}<input required name="stateDir" defaultValue={data.stateDir}/></label>
          <div className="settings-cols">
            <label>{t('监听地址','Bind address')}<input required name="host" defaultValue={data.host}/></label>
            <label>{t('端口','Port')}<input type="number" min={1} max={65535} required name="port" defaultValue={data.port}/></label>
          </div>
        </div>
        <div className="settings-slab">
          <h3>{t('访问配置','Access')}</h3>
          <Secret name="agentToken" configured={data.agentTokenConfigured} label={t('Agent 令牌','Agent token')}/>
          <div className="settings-cols">
            <label>{t('Cloudflare 团队名','Cloudflare team name')}<input name="accessTeam" defaultValue={data.accessTeam}/></label>
            <label>Cloudflare Access AUD<input name="accessAud" defaultValue={data.accessAud} pattern="[0-9a-f]{64}"/></label>
          </div>
        </div>
      </>}
      {section==='nautilus' && <>
        <label>{t('Python 可执行文件','Python executable')}<input required name="python" defaultValue={saved.nautilus.python}/></label>
        <Secret name="strategyToken" configured={saved.nautilus.strategyTokenConfigured} label={t('策略令牌','Strategy token')}/>
        <Targets targets={targets} update={next=>{setTargets(next);setDone(false);setError(undefined)}}/>
      </>}
      {error!=null && <p className="error" role="alert">{errorText(error,lang)}</p>}
      {conflict && <div className="row">
        <button type="button" onClick={async()=>{
          setBusy(true)
          try {
            const latest=await request<Preferences|{writable:false}>('/api/settings')
            if (!latest.writable) throw Error('SETTINGS_ACCESS')
            const {targets,targetsRevision}=latest.nautilus
            setSaved({...saved,nautilus:{...saved.nautilus,targets,targetsRevision}})
            setTargets(targets)
            setError(undefined)
          } catch(err){setError(err)}
          finally {setBusy(false)}
        }}>{t('丢弃目标编辑并加载最新列表','Discard target edits and reload targets')}</button>
      </div>}
      <div className="row settings-actions">
        <button className="primary" type="submit">{busy?t('保存中…','Saving…'):t('保存设置','Save settings')}</button>
        <button type="button" className="ghost" onClick={()=>reset(saved)}>{t('撤销修改','Discard changes')}</button>
        {done && <span className="success row" role="status"><Icon name="check" size={16}/>{t('已保存','Saved')}</span>}
      </div>
    </fieldset>
  </form>
}

function Secret({name,configured,label}:{name:string;configured:boolean;label:string}) {
  const {t}=useLang()
  const [clear,setClear]=useState(false)
  return <div className="settings-secret">
    <label>{label}<input type="password" name={name} autoComplete="new-password" disabled={clear}
      placeholder={configured?t('已配置，留空保留原值','Configured · leave blank to keep'):t('未配置','Not configured')}/></label>
    {configured && <label className="settings-check">
      <input type="checkbox" name="clearToken" checked={clear} onChange={e=>setClear(e.target.checked)}/>{t('清除令牌','Clear token')}
    </label>}
  </div>
}

function Targets({targets,update}:{targets:Target[];update:(targets:Target[])=>void}) {
  const {t}=useLang()
  const identifier='[A-Za-z0-9][A-Za-z0-9_.\\-]{0,79}'
  return <div className="settings-slab">
    <div className="settings-line">
      <h3>{t('接收目标','Receiver targets')} · {targets.length}</h3>
      <button type="button" onClick={()=>update([...targets,{id:'',kind:'local',label:'',roles:['backtest']}])}>
        <Icon name="plus" size={16}/>{t('添加目标','Add target')}
      </button>
    </div>
    {targets.map((target,index)=>{
      function change(patch:Partial<Target>) {
        update(targets.map((item,i)=>index===i?{...item,...patch}:item))
      }
      return <div className="settings-target settings-slab" key={index}>
        <div className="settings-line">
          <div className="row">
            <select aria-label={t('目标类型','Target type')} value={target.kind} onChange={e=>change({kind:e.target.value as Target['kind']})}>
              <option value="local">{t('本地','Local')}</option><option value="ssh">SSH</option>
            </select>
            {(['backtest','deploy'] as const).map(role=><label key={role} className="settings-check">
              <input type="checkbox" checked={target.roles.includes(role)} onChange={e=>change({
                roles:e.target.checked?[...target.roles,role]:target.roles.filter(x=>x!==role)
              })}/>
              {role==='backtest'?t('回测','Backtest'):t('交付','Deploy')}
            </label>)}
          </div>
          <button type="button" className="ghost" aria-label={t('移除目标','Remove target')}
            onClick={()=>update(targets.filter((_,i)=>index!==i))}><Icon name="trash"/></button>
        </div>
        <div className="settings-cols">
          <label>{t('目标标识','Target ID')}<input required value={target.id} pattern={identifier} onChange={e=>change({id:e.target.value})}/></label>
          <label>{t('名称','Name')}<input required value={target.label} onChange={e=>change({label:e.target.value})}/></label>
          {target.kind==='local'?
            <label>{t('配置文件绝对路径','Absolute profile path')}<input required pattern="/.*" value={target.profile??''} onChange={e=>change({profile:e.target.value})}/></label>:
            <>
              <label>{t('SSH 配置绝对路径','Absolute SSH config path')}<input required pattern="/.*" value={target.sshConfig??''} onChange={e=>change({sshConfig:e.target.value})}/></label>
              <label>{t('SSH 别名','SSH alias')}<input required pattern={identifier} value={target.alias??''} onChange={e=>change({alias:e.target.value})}/></label>
            </>}
        </div>
        {target.roles.includes('backtest') && <>
          <label>{t('市场说明','Market context')}<textarea maxLength={3000} rows={3} value={target.marketContext??''} onChange={e=>change({marketContext:e.target.value})}/></label>
          <div className="row">
            <label className="settings-check"><input type="checkbox" checked={!!target.requireCashAudit} onChange={e=>change({requireCashAudit:e.target.checked})}/>{t('核对资金','Require cash audit')}</label>
            <label className="settings-check"><input type="checkbox" checked={!!target.requireSessionAudit} onChange={e=>change({requireSessionAudit:e.target.checked})}/>{t('核对交易时段','Require session audit')}</label>
          </div>
        </>}
      </div>
    })}
  </div>
}

type RuntimeState={engine:string;version:string;connections:Record<Connection,boolean>;queue:Record<string,number>;error?:string}
function Runtime({usage}:{usage:boolean}) {
  const {t,lang}=useLang()
  const runtime=useApi<RuntimeState>('/api/runtime')
  const calls=useApi<ReturnType<typeof modelUsage>>(usage?'/api/settings/model/usage':null)
  const state=runtime.data
  const models=Object.entries(calls.data?.models??{})
  return <div className="stack">
    {runtime.error?<Notice error={runtime.error} retry={runtime.reload}/>:!state?<Notice loading/>:<>
      {state.error && <Notice error={errorText(state.error,lang)}/>}
      <div className="settings-line">
        <strong>{t('引擎','Engine')} · {state.engine} {state.version}</strong>
        <button onClick={()=>{runtime.reload();calls.reload()}}><Icon name="refresh" size={16}/>{t('刷新','Refresh')}</button>
      </div>
      <div className="settings-cols">
        {(['chatgpt','api-key'] as const).map(conn=><div className="settings-line" key={conn}>
          {provider(conn)}<Connected value={state.connections[conn]}/>
        </div>)}
      </div>
      <div className="settings-slab">
        <h3>{t('任务队列','Job queue')}</h3>
        {Object.entries(state.queue).map(([status,count])=><div key={status} className="settings-line">
          <Status value={status}/><span className="num">{fmt(count)}</span>
        </div>)}
        {!Object.keys(state.queue).length && <p className="muted">{t('没有待处理任务','No pending jobs')}</p>}
      </div>
    </>}
    {usage && <div className="settings-slab">
      <h3>{t('模型用量','Model usage')}</h3>
      {calls.loading?<Notice loading/>:calls.error?<Notice error={calls.error} retry={calls.reload}/>:!models.length?
        <p className="muted">{t('暂无用量记录','No usage recorded')}</p>:
        models.map(([name,m])=><div className="settings-usage" key={name}>
          <div className="settings-line"><strong>{name}</strong>
            {m.incomplete && <span className="muted">{t('记录不完整','Partial usage')}</span>}
          </div>
          <dl>{([
            [t('总计','Total'),m.totalTokens],[t('输入','Input'),m.inputTokens],
            [t('缓存读取','Cache read'),m.cachedInputTokens],[t('缓存写入','Cache write'),m.cacheWriteInputTokens],
            [t('输出','Output'),m.outputTokens],[t('推理','Reasoning'),m.reasoningOutputTokens]
          ] as const).map(([label,count])=><div key={label}><dt>{label}</dt><dd className="num">{fmt(count)}</dd></div>)}</dl>
        </div>)}
    </div>}
  </div>
}
