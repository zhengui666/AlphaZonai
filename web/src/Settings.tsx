import { useEffect, useState } from 'react'
import {
  ArrowDown, ArrowUp, Bot, Check, Clock3, Database, ExternalLink, KeyRound, LockKeyhole, Pencil, Plus, Trash2,
  Unplug, Waypoints,
} from 'lucide-react'
import { defaultDirectBaseUrl, directModelView, validDirectModelId, profileEffort, researchProfileNames, type ModelChoice, type ResearchProfile } from '../../src/model-settings'
import type { modelRoutes } from '../../src/model-routes'
import type { modelUsage } from '../../src/model-log'
import type { Target } from '../../src/strategy'
import { fmt, link, pct, request, type PageProps } from './client'
import { changes, hasModelSettings, type Preferences, type Section } from './settings'
import { Dialog, Empty, Feedback, PageTitle, useLang, useResource } from './shared'
import './settings.css'

type Tab = Section | 'model' | 'usage'
type Snapshot = Preferences | { writable: false }
type Save = (patch: object) => Promise<boolean>
type Protocol = 'responses' | 'chat-completions'
type StructuredOutput = 'json-schema' | 'json-object' | 'prompt'
type FallbackEffort = 'none' | 'low' | 'medium' | 'high' | 'xhigh' | 'max' | 'ultra' | 'persistent'
type Provider = { id: string; name: string; baseUrl: string; protocol: Protocol; models?: string[]; structuredOutput?: StructuredOutput; fallbackModel?: string; fallbackEffort?: FallbackEffort }
type Routing = { enabled: boolean; order: string[]; fiveHourThreshold: number; weeklyThreshold: number }
type Model = Preferences['model'] & { providers?: Provider[]; routing?: Routing }
const accounts = { chatgpt: 'ChatGPT', 'api-key': 'OpenAI API (Codex)' }

function accountName(connection: string, providers: Provider[] = []) {
  if (connection === 'chatgpt' || connection === 'api-key') return accounts[connection]
  return providers.find(p => 'provider:' + p.id === connection)?.name ?? connection
}

export function Settings({ parts }: PageProps) {
  const { t } = useLang()
  const tabs: Record<Tab, string> = {
    model: t('模型', 'Models'),
    nautilus: t('回测', 'Backtests'),
    review: t('每日复盘', 'Daily review'),
    data: t('数据', 'Data'),
    usage: t('用量', 'Usage'),
  }
  const tab = Object.hasOwn(tabs, parts[1]) ? parts[1] as Tab : 'model'
  const { data, error, loading, reload } = useResource<Snapshot>('/api/settings')
  return <div className="stack preferences">
    <PageTitle title={t('设置', 'Settings')} />
    {!data ? <Feedback error={error} loading={loading} retry={reload} /> :
      !data.writable ? <Empty icon={LockKeyhole} title={t('无权访问设置', 'Settings access denied')} /> :
        <>
          <nav className="tabs" aria-label={t('设置', 'Settings')}>
            {Object.entries(tabs).map(([id, name]) => <a key={id}
              href={link('settings', id)} aria-current={tab === id ? 'page' : undefined}>{name}</a>)}
          </nav>
          <Editor initial={data} tab={tab} />
        </>}
  </div>
}

function Editor({ initial, tab }: { initial: Preferences; tab: Tab }) {
  const { t } = useLang()
  const [prefs, setPrefs] = useState(initial)
  const [busy, setBusy] = useState(false)
  const [problem, setProblem] = useState<unknown>()
  const [saved, setSaved] = useState(false)
  const [revision, setRevision] = useState(0)
  const waiting = tab === 'model' && prefs.model.chatGPT.status === 'waiting'
  const login = useResource<Snapshot>(waiting && !busy ? '/api/settings' : null, 2500)

  useEffect(() => {
    setSaved(false)
    setProblem(undefined)
  }, [tab])

  // Refresh account data only. Target edits belong to their original revision.
  useEffect(() => {
    const data = login.data
    if (data?.writable) setPrefs(prev => ({ ...prev, model: data.model }))
  }, [login.data])

  async function save(body: object) {
    if (busy) return false
    setBusy(true)
    setSaved(false)
    setProblem(undefined)
    try {
      if (Object.keys(body).length) {
        const next = await request<Preferences>('/api/settings/' + tab, body)
        setPrefs(next)
        // Reset password fields even when replacing one existing token with another.
        setRevision(n => n + 1)
      }
      setSaved(tab !== 'model' || 'action' in body && /^(set-|clear-|save-|delete-)/.test(String(body.action)))
      return true
    } catch (error) {
      setProblem(error)
      return false
    } finally {
      setBusy(false)
    }
  }

  if (tab === 'usage') return <Usage connected={prefs.model.chatGPTConnected} providers={(prefs.model as Model).providers} />
  const error = problem || login.error || (login.data?.writable === false && Error('SETTINGS_ACCESS'))
  return <fieldset className="stack" disabled={busy} aria-busy={busy} onClick={() => setSaved(false)}
    onChange={() => { setSaved(false); setProblem(undefined) }}>
    {tab === 'model'
      ? <ModelSettings model={prefs.model} save={save} />
      : <Options key={tab + revision} section={tab} prefs={prefs} save={save} />}
    {error ? <Feedback error={error} /> :
      saved && <span role="status" className="row prefs-saved"><Check size={16} />{t('已保存', 'Saved')}</span>}
  </fieldset>
}

function ModelSettings({ model, save }: { model: Model; save: Save }) {
  const { t } = useLang()
  const [disconnect, setDisconnect] = useState<keyof typeof accounts>()
  const [enterKey, setEnterKey] = useState(false)
  const providers = model.providers ?? []
  const device = model.chatGPT
  const waiting = device.status === 'waiting'
  const connected = <span className="badge good">{t('已连接', 'Connected')}</span>
  const controls = (account: keyof typeof accounts) =>
    <button type="button" className="btn compact" onClick={() => setDisconnect(account)}>
      <Unplug size={15} />{t('断开连接', 'Disconnect')}
    </button>
  return <>
    <section className="panel stack">
      <h2>{t('账户', 'Accounts')}</h2>
      <div className="split">
        <div className="row"><Bot size={20} /><strong>ChatGPT</strong>{model.chatGPTConnected && connected}</div>
        {waiting ? <div className="row" role="status">
          <code className="prefs-code">{device.code}</code>
          <a className="btn primary compact" href={device.url} target="_blank" rel="noreferrer">
            {t('验证', 'Verify')}<ExternalLink size={15} />
          </a>
          <button type="button" className="btn compact" onClick={() => save({ action: 'cancel-chatgpt-login' })}>
            {t('取消', 'Cancel')}
          </button>
        </div> : model.chatGPTConnected ? controls('chatgpt') :
          <button type="button" className="btn primary compact" onClick={() => save({ action: 'start-chatgpt-login' })}>
            {device.status === 'failed' ? t('重新登录', 'Try again') : t('登录', 'Sign in')}
          </button>}
      </div>
      <div className="split prefs-separator">
        <div className="row"><KeyRound size={20} /><strong>{accounts['api-key']}</strong>{model.connected && connected}</div>
        {model.connected ? controls('api-key') :
          <button type="button" className="btn compact" aria-expanded={enterKey} onClick={() => setEnterKey(!enterKey)}>
            {enterKey ? t('取消', 'Cancel') : t('添加密钥', 'Add key')}
          </button>}
      </div>
      {!model.connected && enterKey && <form className="row prefs-key" onSubmit={event => {
        event.preventDefault()
        save({ action: 'connect-api-key', key: new FormData(event.currentTarget).get('apiKey') })
      }}>
        <input type="password" name="apiKey" autoComplete="off" placeholder="sk-…" required minLength={16}
          maxLength={512} aria-label={t('API 密钥', 'API key')} />
        <button className="btn primary">{t('连接', 'Connect')}</button>
      </form>}
      {model.error && <Feedback error={model.error} />}
    </section>
    <ProviderSettings providers={providers} save={save} />
    <RoutingSettings key={JSON.stringify([model.routing, providers.map(p => p.id)])} model={model} save={save} />
    {hasModelSettings(model) &&
      <section className="panel stack">
        <h2>{t('默认模型', 'Default model')}</h2>
        {!model.models.length && !providers.length && <span className="muted">{t('暂无可用模型', 'No models available')}</span>}
        <Profile model={model} save={save} />
        <details className="prefs-separator">
          <summary>{t('按任务设置', 'Choose by task')}</summary>
          <div className="stack">
            <p className="small muted">{t('未单独设置的任务使用默认模型。点击翻译时，仅翻译与界面语言不同的内容。', 'Tasks inherit the default model. Click Translate to read content in the interface language.')}</p>
            {researchProfileNames.map(role => <Profile key={role} model={model} role={role} save={save} />)}
          </div>
        </details>
      </section>}
    {disconnect && <Dialog title={t('断开连接', 'Disconnect') + ' · ' + accounts[disconnect]} onClose={() => setDisconnect(undefined)}>
      <div className="row prefs-actions">
        <button type="button" className="btn" onClick={() => setDisconnect(undefined)}>{t('取消', 'Cancel')}</button>
        <button type="button" className="btn danger" onClick={async () => {
          if (await save({ action: 'disconnect-' + disconnect })) {
            setDisconnect(undefined)
            setEnterKey(false)
          } else setDisconnect(undefined)
        }}>{t('断开连接', 'Disconnect')}</button>
      </div>
    </Dialog>}
  </>
}

function ProviderSettings({ providers, save }: { providers: Provider[]; save: Save }) {
  const { t } = useLang()
  const [editing, setEditing] = useState<{ id: string; provider?: Provider }>()
  const [deleting, setDeleting] = useState<Provider>()
  return <section className="panel stack">
    <div className="split">
      <h2>{t('自定义 API 服务商', 'Custom API providers')}</h2>
      <button type="button" className="btn compact" onClick={() => {
        // getRandomValues is also available on non-secure local installations.
        const suffix = Array.from(crypto.getRandomValues(new Uint8Array(12)), b => b.toString(16).padStart(2, '0')).join('')
        setEditing({ id: 'provider-' + suffix })
      }}><Plus size={16} />{t('添加服务商', 'Add provider')}</button>
    </div>
    <p className="small muted">{t(
      '支持兼容 OpenAI Responses 或 Chat Completions 的接口（也可以添加直连 OpenAI API）。研究内容会发送至所选服务商，API 密钥仅用于该服务商。',
      'Use an OpenAI-compatible Responses or Chat Completions endpoint, including the direct OpenAI API. Research content is sent to the selected provider; its API key is used only for that provider.'
    )}</p>
    {!providers.length && <span className="small muted">{t('尚未添加服务商', 'No custom providers yet')}</span>}
    {providers.map(provider => <div className="prefs-provider split" key={provider.id}>
      <div className="stack prefs-provider-meta">
        <strong>{provider.name}</strong>
        <span className="small muted">{provider.protocol === 'responses' ? 'Responses' : 'Chat Completions'} · {t('任意模型 ID', 'Any model ID')}{provider.fallbackModel && ' · ' + t('替代', 'Fallback') + ': ' + provider.fallbackModel}</span>
        <code className="small">{provider.baseUrl}</code>
      </div>
      <div className="row">
        <button type="button" className="btn compact" onClick={() => setEditing({ id: provider.id, provider })}>
          <Pencil size={15} />{t('编辑', 'Edit')}</button>
        <button type="button" className="btn compact danger" onClick={() => setDeleting(provider)}>
          <Trash2 size={15} />{t('移除', 'Remove')}</button>
      </div>
    </div>)}
    {editing && <ProviderForm key={editing.id} {...editing} save={save} close={() => setEditing(undefined)} />}
    {deleting && <Dialog title={t('移除服务商', 'Remove provider') + ' · ' + deleting.name} onClose={() => setDeleting(undefined)}>
      <p>{t('移除后，该服务商的模型将不再可供选择；引用它的设置可能需要重新配置。', 'Its models will no longer be available. Settings that reference it may need to be reconfigured.')}</p>
      <div className="row prefs-actions">
        <button type="button" className="btn" onClick={() => setDeleting(undefined)}>{t('取消', 'Cancel')}</button>
        <button type="button" className="btn danger" onClick={async () => {
          if (await save({ action: 'delete-provider', id: deleting.id }) && editing?.id === deleting.id)
            setEditing(undefined)
          setDeleting(undefined)
        }}>{t('移除', 'Remove')}</button>
      </div>
    </Dialog>}
  </section>
}

function ProviderForm({ id, provider, save, close }: { id: string; provider?: Provider; save: Save; close: () => void }) {
  const { t } = useLang()
  const defaultFormat = (protocol: Protocol): StructuredOutput => protocol === 'responses' ? 'json-schema' : 'json-object'
  const [protocol, setProtocol] = useState<Protocol>(provider?.protocol ?? 'responses')
  const [structuredOutput, setStructuredOutput] = useState<StructuredOutput>(provider?.structuredOutput ?? defaultFormat(protocol))
  const [fallbackModel, setFallbackModel] = useState(provider?.fallbackModel ?? '')
  const [fallbackEffort, setFallbackEffort] = useState<FallbackEffort>(provider?.fallbackEffort ?? 'none')
  const mappedModel = fallbackModel.trim()
  return <form className="stack prefs-provider-form" onSubmit={async event => {
    event.preventDefault()
    const form = new FormData(event.currentTarget)
    const apiKey = String(form.get('apiKey') ?? '')
    const result = await save({
      action: 'save-provider', id, name: String(form.get('name') ?? '').trim(),
      baseUrl: String(form.get('baseUrl') ?? '').trim(), protocol, structuredOutput,
      ...(apiKey ? { apiKey } : {}),
      ...(mappedModel ? { fallbackModel: mappedModel, fallbackEffort } : {}),
    })
    if (result) close()
  }}>
    <strong>{provider ? t('编辑服务商', 'Edit provider') : t('新服务商', 'New provider')}</strong>
    <div className="prefs-fields">
      <label className="field">{t('名称', 'Name')}<input name="name" required maxLength={80} defaultValue={provider?.name} placeholder="OpenAI" /></label>
      <label className="field">{t('接口协议', 'API protocol')}
        <select name="protocol" value={protocol} onChange={e => {
          const next = e.target.value as Protocol
          if (structuredOutput === defaultFormat(protocol)) setStructuredOutput(defaultFormat(next))
          setProtocol(next)
        }}>
          <option value="responses">Responses API</option><option value="chat-completions">Chat Completions API</option>
        </select>
      </label>
    </div>
    <label className="field">{t('结构化输出', 'Structured output')}
      <select value={structuredOutput} onChange={e => setStructuredOutput(e.target.value as StructuredOutput)}>
        <option value="json-schema">JSON Schema</option>
        <option value="json-object">JSON Object</option>
        <option value="prompt">{t('仅通过提示词', 'Prompt only')}</option>
      </select>
      <span className="small muted">{t('不支持原生 JSON 格式的服务商可选择仅通过提示词；结果始终经过本地校验。', 'Select prompt only if native structured formats are unsupported. Results are always validated locally.')}</span>
    </label>
    <label className="field">Base URL<input name="baseUrl" type="url" required defaultValue={provider?.baseUrl ?? defaultDirectBaseUrl} spellCheck={false} />
      <span className="small muted">{t('填写 API 基地址，而不是完整的请求路径。', 'Enter the API base URL, not the full request path.')}</span>
    </label>
    <label className="field">{t('API 密钥', 'API key')}
      <input name="apiKey" type="password" autoComplete="new-password" required={!provider} spellCheck={false}
        placeholder={provider ? t('已设置；留空保留原密钥', 'Set; leave blank to keep existing key') : t('提供商的 API 密钥', 'Provider API key')} />
      {provider&&<span className="small muted">{t('更换 Base URL 时需重新输入密钥。','Re-enter the key if the Base URL changes.')}</span>}
    </label>
    <div className="prefs-fields">
      <label className="field">{t('替代模型（选填）', 'Fallback model (optional)')}
        <input value={fallbackModel} maxLength={200} onChange={e => setFallbackModel(e.target.value)} spellCheck={false}
          placeholder={t('默认使用任务所选模型 ID', 'Default to the task model ID')} />
        <span className="small muted">{t('不必预先登记模型。默认模型与任务模型可自由填写 ID。', 'No model list is required. Enter any ID in the default or task model settings.')}</span>
      </label>
      <label className="field">{t('替代模型思考强度', 'Fallback reasoning effort')}
        <select disabled={!mappedModel} value={fallbackEffort} onChange={e => setFallbackEffort(e.target.value as FallbackEffort)}>
          {(['none','low','medium','high','xhigh','max','ultra','persistent'] as const).map(effort =>
            <option key={effort} value={effort}>{effort === 'none' ? t('不指定', 'Unspecified') : effort}</option>)}
        </select>
      </label>
    </div>
    <span className="small muted">{t('切换到此服务商时默认原样使用任务模型 ID（标准服务档位）；填写替代模型可指定不同型号及思考强度。服务商自己判断是否支持模型，不自动选其他型号。替代模型可能改变费用与研究结果。', 'When switching to this provider, use the task model ID as-is (standard service tier) unless an explicit fallback model and effort are set. The provider determines support; no other model is chosen automatically. A fallback may affect research results and cost.')}</span>
    <div className="row prefs-actions">
      <button type="button" className="btn" onClick={close}>{t('取消', 'Cancel')}</button>
      <button className="btn primary" disabled={!!mappedModel&&!validDirectModelId(mappedModel)}>{t('保存服务商', 'Save provider')}</button>
    </div>
  </form>
}

function RoutingSettings({ model, save }: { model: Model; save: Save }) {
  const { t } = useLang()
  const providers = model.providers ?? []
  const available = ['chatgpt', 'api-key', ...providers.map(p => 'provider:' + p.id)]
  const stored: Routing = model.routing ?? { enabled: false, order: available, fiveHourThreshold: 95, weeklyThreshold: 98 }
  const initialOrder = [...new Set(stored.order.filter(id => available.includes(id)))]
  const [order, setOrder] = useState(initialOrder)
  const [enabled, setEnabled] = useState(stored.enabled)
  const [fiveHourThreshold, setFiveHourThreshold] = useState(String(stored.fiveHourThreshold))
  const [weeklyThreshold, setWeeklyThreshold] = useState(String(stored.weeklyThreshold))
  const rightThreshold = (s: string) => /^\d+$/.test(s) && Number(s) >= 1 && Number(s) <= 100
  const changed = enabled !== stored.enabled || order.join() !== initialOrder.join() ||
    Number(fiveHourThreshold) !== stored.fiveHourThreshold || Number(weeklyThreshold) !== stored.weeklyThreshold
  const move = (index: number, step: number) => {
    if (index + step < 0 || index + step >= order.length) return
    const next = [...order]
    ;[next[index], next[index + step]] = [next[index + step], next[index]]
    setOrder(next)
  }
  const connected = (id: string) => id === 'chatgpt' ? model.chatGPTConnected : id === 'api-key' ? model.connected : true
  return <form className="panel stack" onSubmit={event => {
    event.preventDefault()
    if (!order.length || !rightThreshold(fiveHourThreshold) || !rightThreshold(weeklyThreshold)) return
    void save({ action: 'set-routing', enabled, order, fiveHourThreshold: Number(fiveHourThreshold), weeklyThreshold: Number(weeklyThreshold) })
  }}>
    <div className="split">
      <h2>{t('自动故障切换', 'Automatic failover')}</h2>
      <label className="row prefs-checkbox"><input type="checkbox" role="switch" checked={enabled}
        onChange={e => setEnabled(e.target.checked)} />{t('启用', 'Enable')}</label>
    </div>
    <p className="small muted">{t(
      '启用后，按下列优先级选择能够提供所选模型、思考强度及服务级别的连接，或使用你明确设置的替代模型。超过套餐额度阈值或发生明确的额度/限流错误时，可切换至下一个兼容连接；结果不明确的请求不会自动重试。',
      'When enabled, choose connections in the order below that support the selected model, reasoning effort and service tier, or an explicitly mapped fallback model. A quota threshold or definitive quota/rate-limit error may trigger the next compatible connection. Requests with an unknown outcome are not automatically retried.'
    )}</p>
    <p className="small prefs-routing-warning"><strong>{t('费用提醒：', 'Billing notice: ')}</strong>{t(
      '切换到 API 服务商可能产生独立费用。ChatGPT 赠送的 API 额度不适用于 Codex API Key 登录。仅将你同意承担费用的服务商加入队列；第三方会接收研究请求内容。',
      'Switching to an API provider may incur separate charges. ChatGPT promotional API credits do not cover Codex API-key login. Only include providers whose charges you accept. Provider requests may contain research inputs.'
    )}</p>
    <div className="stack">
      <strong>{t('连接优先级（从上到下）', 'Connection priority (top first)')}</strong>
      <ol className="prefs-routing-list">
        {order.map((id, index) => <li className="split" key={id}>
          <div className="row"><span className="badge">{index + 1}</span><strong>{accountName(id, providers)}</strong>
            {!connected(id) && <span className="small muted">{t('未连接', 'Disconnected')}</span>}
          </div>
          <div className="row">
            <button className="btn compact" type="button" disabled={index === 0} onClick={() => move(index, -1)}
              aria-label={t('上移', 'Move up') + ' · ' + accountName(id, providers)}><ArrowUp size={15} /></button>
            <button className="btn compact" type="button" disabled={index === order.length - 1} onClick={() => move(index, 1)}
              aria-label={t('下移', 'Move down') + ' · ' + accountName(id, providers)}><ArrowDown size={15} /></button>
            <button className="btn compact" type="button" disabled={order.length<=1} onClick={()=>setOrder(order.filter(c=>c!==id))}>{t('移出','Remove')}</button>
          </div>
        </li>)}
      </ol>
      {available.filter(id=>!order.includes(id)).map(id=><button className="btn compact" type="button" key={id} onClick={()=>setOrder([...order,id])}>+ {accountName(id,providers)}</button>)}
    </div>
    <div className="prefs-fields">
      <label className="field">{t('ChatGPT 五小时额度阈值 (%)', 'ChatGPT 5-hour quota threshold (%)')}
        <input type="number" min={1} max={100} step={1} required value={fiveHourThreshold} onChange={e => setFiveHourThreshold(e.target.value)} />
      </label>
      <label className="field">{t('ChatGPT 每周额度阈值 (%)', 'ChatGPT weekly quota threshold (%)')}
        <input type="number" min={1} max={100} step={1} required value={weeklyThreshold} onChange={e => setWeeklyThreshold(e.target.value)} />
      </label>
    </div>
    <span className="small muted">{t('默认阈值与 CC Switch 一致：95% / 98%。', 'Defaults match CC Switch: 95% / 98%.')}</span>
    <div className="row prefs-actions"><button className="btn primary" disabled={!order.length || !changed || !rightThreshold(fiveHourThreshold) || !rightThreshold(weeklyThreshold)}>
      {t('保存切换设置', 'Save failover settings')}</button></div>
  </form>
}

function Profile({ model, role, save }: { model: Model; role?: ResearchProfile; save: Save }) {
  const { t } = useLang()
  const stored = role ? model.profiles[role] : model.defaults
  const [choice, setChoice] = useState<ModelChoice | null | undefined>(stored)
  const direct = (model.providers ?? []).find(p => 'provider:' + p.id === choice?.connection)
  const selected = choice && direct ? directModelView(choice.connection, choice.model) : model.models.find(m => m.connection === choice?.connection && m.id === choice.model)
  const levels: Record<string, string> = {
    minimal: t('极低', 'Minimal'), low: t('低', 'Low'), medium: t('中', 'Medium'),
    high: t('高', 'High'), xhigh: t('极高', 'Extra high'), none: t('关闭', 'Off'),
  }
  const label = role ? {
    lead: t('研究规划', 'Research planning'),
    research: t('文献研究', 'Literature review'),
    coder: t('因子编写', 'Factor coding'),
    diagnostician: t('回测诊断', 'Backtest diagnosis'),
    reviewer: t('交易复盘', 'Trade review'),
    translator: t('翻译', 'Translation'),
  }[role] : t('模型', 'Model')
  const inherit = !choice && !!role
  const fallback = role && (model.inherited?.[role] ?? model.defaults)
  const changed = choice?.connection !== stored?.connection || choice?.model !== stored?.model ||
    choice?.effort !== stored?.effort || choice?.serviceTier !== stored?.serviceTier
  const canSave = changed && (!choice ? inherit : (!direct || validDirectModelId(choice.model)) && selected?.efforts.includes(choice.effort) &&
    (choice.serviceTier === null || selected.serviceTiers.includes(choice.serviceTier)))
  return <form className="prefs-profile" onSubmit={event => {
    event.preventDefault()
    if (!canSave) return
    if (!role) save({ action: 'set-default', ...choice })
    else if (inherit) save({ action: 'clear-profile', profile: role })
    else save({ action: 'set-profile', profile: role, ...choice })
  }}>
    <label className="field">{label}
      <select value={choice ? direct ? choice.connection : selected ? model.models.indexOf(selected) : 'missing' : ''} onChange={event => {
        const connection = event.target.value
        if (connection.startsWith('provider:')) {
          setChoice({ connection: connection as ModelChoice['connection'], model: choice?.model ?? '', effort: 'none', serviceTier: null })
          return
        }
        const m = model.models[Number(connection)]
        setChoice(connection && m ? {
          connection: m.connection, model: m.id, serviceTier: m.defaultServiceTier,
          effort: profileEffort(m, role),
        } : null)
      }}>
        <option value="" disabled={!role}>{role ? t('使用默认模型', 'Use default') : t('选择模型', 'Choose model')}
          {fallback && ` · ${fallback.model} · ${levels[fallback.effort] ?? fallback.effort}`}</option>
        {choice && !selected && <option disabled value="missing">{choice.model} · {t('不可用', 'Unavailable')}</option>}
        {model.models.map((m, index) => !m.connection.startsWith('provider:') &&
          <option key={index} value={index}>{m.name || m.id} · {accountName(m.connection, model.providers)}</option>)}
        {(model.providers ?? []).map(provider => <option key={provider.id} value={'provider:' + provider.id}>{provider.name} · {t('自定义模型 ID', 'Custom model ID')}</option>)}
      </select>
    </label>
    {direct && choice && <label className="field">{t('模型 ID', 'Model ID')}
      <input required value={choice.model} maxLength={200} spellCheck={false} onChange={e => setChoice({ ...choice, model: e.target.value })}
        placeholder="gpt-6.3-astra" />
    </label>}
    {selected && choice && <>
      <label className="field">{t('思考强度', 'Reasoning')}
        <select value={choice.effort} onChange={e => setChoice({ ...choice, effort: e.target.value })}>
          {!selected.efforts.includes(choice.effort) && <option disabled value={choice.effort}>—</option>}
          {selected.efforts.map(level => <option key={level} value={level}>{levels[level] ?? level}</option>)}
        </select>
      </label>
      {!!(selected.serviceTiers.length || choice.serviceTier) && <label className="field">{t('服务', 'Service')}
        <select value={choice.serviceTier ?? ''} onChange={e => setChoice({ ...choice, serviceTier: e.target.value || null })}>
          <option value="">{t('标准', 'Standard')}</option>
          {choice.serviceTier && !selected.serviceTiers.includes(choice.serviceTier) &&
            <option disabled value={choice.serviceTier}>—</option>}
          {selected.serviceTiers.map(tier => <option key={tier} value={tier}>{tier === 'priority' ? t('优先', 'Priority') : tier}</option>)}
        </select>
      </label>}
    </>}
    <button className={role ? 'btn' : 'btn primary'} disabled={!canSave}>{t('保存', 'Save')}</button>
  </form>
}

function Options({ section, prefs, save }: { section: Section; prefs: Preferences; save: Save }) {
  const { t } = useLang()
  const { review, nautilus, data } = prefs
  const [drafts, setDrafts] = useState(() => nautilus.targets.map((target, key) => ({ target, key, added: false })))
  const [clearToken, setClearToken] = useState(false)

  function addTarget() {
    let id = 'local'
    for (let i = 2; drafts.some(d => d.target.id === id); i++) id = 'local-' + i
    const target: Target = { id, label: '', profile: '', kind: 'local', roles: ['backtest'] }
    setDrafts([...drafts, { target, key: (drafts.at(-1)?.key ?? -1) + 1, added: true }])
  }

  return <form className="panel stack" onSubmit={event => {
    event.preventDefault()
    save(changes(section, prefs, new FormData(event.currentTarget), drafts.map(d => d.target)))
  }}>
    {section === 'nautilus' && <>
      <h2 className="row"><KeyRound size={20} />{t('本地回测', 'Local backtest')}</h2>
      <div className="prefs-fields">
        <label className="field">{t('策略密钥', 'Strategy token')}
          <input name="strategyToken" type="password" autoComplete="new-password" disabled={clearToken}
            pattern="[!-~]*" placeholder={nautilus.strategyTokenConfigured && !clearToken ? t('已设置', 'Token set') : ''} />
        </label>
        <label className="field">Python<input name="python" defaultValue={nautilus.python} required /></label>
      </div>
      {nautilus.strategyTokenConfigured && <label className="row prefs-checkbox">
        <input type="checkbox" name="clearToken" checked={clearToken} onChange={e => setClearToken(e.target.checked)} />
        {t('清除密钥', 'Remove token')}
      </label>}
      <div className="split prefs-separator">
        <h2 className="row"><Waypoints size={20} />{t('回测环境', 'Backtest environments')}</h2>
        <button className="btn compact" type="button" onClick={addTarget}><Plus size={16} />{t('添加环境', 'Add environment')}</button>
      </div>
      {drafts.map(({ target, key, added }) => {
        function edit(patch: Partial<Target>) {
          setDrafts(drafts.map(d => d.key === key ? { ...d, target: { ...target, ...patch } } : d))
        }
        return <details className="prefs-target" key={key} open={added}>
          <summary>{target.label || t('新环境', 'New environment')} <span className="muted small"> · {target.id}</span></summary>
          <div className="stack">
            <div className="prefs-fields">
              <label className="field">{t('名称', 'Name')}
                <input value={target.label} onChange={e => edit({ label: e.target.value })} required />
              </label>
              <label className="field">{t('环境编号', 'Environment ID')}
                <input value={target.id} onChange={e => edit({ id: e.target.value })}
                  pattern="[A-Za-z0-9][A-Za-z0-9_.\-]{0,79}" required maxLength={80} />
              </label>
            </div>
            <label className="field">{t('配置文件', 'Profile path')}
              <input value={target.profile} onChange={e => edit({ profile: e.target.value })} required
                pattern="/.*" placeholder="/config/profile.json" />
            </label>
            <label className="field">{t('市场信息（选填）', 'Market details (optional)')}
              <textarea rows={2} value={target.marketContext ?? ''} maxLength={3000} onChange={e => edit({ marketContext: e.target.value })} />
            </label>
            <div className="row prefs-actions">
              <button type="button" className="btn danger compact" onClick={() => setDrafts(drafts.filter(d => d.key !== key))}>
                <Trash2 size={15} />{t('移除环境', 'Remove environment')}
              </button>
            </div>
          </div>
        </details>
      })}
    </>}
    {section === 'review' && <>
      <div className="split">
        <h2 className="row"><Clock3 size={20} />{t('每日复盘', 'Daily review')}</h2>
        <label className="row prefs-checkbox">
          <input name="enabled" type="checkbox" role="switch" defaultChecked={review.enabled} />
          {t('自动复盘', 'Run daily')}
        </label>
      </div>
      <div className="prefs-fields">
        <label className="field">{t('时间', 'Time')} (UTC+8)
          <input name="time" type="time" defaultValue={review.time} required />
        </label>
        <label className="field">{t('报告语言', 'Report language')}
          <select name="language" defaultValue={review.language}>
            <option value="zh-CN">中文</option><option value="en">English</option>
          </select>
        </label>
      </div>
      <label className="field">{t('关注点（选填）', 'Focus (optional)')}
        <textarea name="objective" defaultValue={review.objective} maxLength={2000} rows={4} />
      </label>
    </>}
    {section === 'data' && <>
      <h2 className="row"><Database size={20} />{t('数据与服务', 'Data and server')}</h2>
      <label className="field">{t('行情目录', 'Market data folder')}
        <input name="catalog" required defaultValue={data.catalog} />
      </label>
      <label className="field">{t('存储目录', 'Storage folder')}
        <input name="stateDir" required defaultValue={data.stateDir} />
      </label>
      <div className="prefs-fields">
        <label className="field">{t('主机', 'Host')}<input name="host" defaultValue={data.host} required maxLength={253} /></label>
        <label className="field">{t('端口', 'Port')}<input name="port" type="number" min={1} max={65535} defaultValue={data.port} required /></label>
      </div>
      <details className="prefs-separator">
        <summary>Cloudflare Access</summary>
        <div className="stack">
          <label className="field">{t('团队名', 'Team name')}
            <input name="accessTeam" defaultValue={data.accessTeam ?? ''} maxLength={63} />
          </label>
          <label className="field">{t('应用标识', 'Application ID')} (AUD)
            <input name="accessAud" defaultValue={data.accessAud ?? ''} pattern="[0-9a-f]{64}" maxLength={64} />
          </label>
        </div>
      </details>
    </>}
    <div className="row prefs-actions"><button className="btn primary">{t('保存', 'Save')}</button></div>
  </form>
}

type Quota = Awaited<ReturnType<ReturnType<typeof modelRoutes>['quota']>>

function Usage({ connected, providers }: { connected: boolean; providers?: Provider[] }) {
  const { lang, t } = useLang()
  const { data, error, loading, reload } = useResource<ReturnType<typeof modelUsage>>('/api/settings/model/usage', 60000)
  const quota = useResource<Quota | null>(connected ? '/api/settings/model/quota' : null, 300000)
  if (!data) return <Feedback error={error} loading={loading} retry={reload} />
  const models = Object.entries(data.models).sort(([,a],[,b]) => (b.totalTokens ?? 0) - (a.totalTokens ?? 0))
  const total = models.reduce((sum,[,v]) => sum + (v.totalTokens ?? 0), 0)
  return <section className="stack panel">
    <div className="row">
      <h2>{t('模型用量', 'Model usage')}</h2>
      <button onClick={() => { reload(); quota.reload() }}>{t('刷新', 'Refresh')}</button>
    </div>
    {connected && <div className="stack">
      <strong>{t('ChatGPT 账户额度', 'ChatGPT account limits')}</strong>
      {quota.loading ? <Feedback loading /> : quota.error || !quota.data?.length ?
        <span className="small muted">{t('暂时无法获取额度', 'Limits unavailable')}</span> :
        quota.data.map(({ id, name, used, minutes, resetsAt }) => {
          const period = minutes === 10080 ? t('每周', 'Weekly') : !minutes ? '' :
            minutes % 60 ? minutes + t(' 分钟', ' min') : minutes / 60 + t(' 小时', ' h')
          return <div key={id}>
            <label>{name} · {period} {t('已用', 'Used')} {used}%
              <progress className="prefs-quota" value={used} max={100} />
            </label>
            {resetsAt != null && <span className="small muted">{t('重置时间', 'Resets')} {new Date(resetsAt * 1000).toLocaleString(lang)}</span>}
          </div>
        })}
    </div>}
    {!!error && <Feedback error={error} retry={reload} />}
    {!models.length ? <Empty icon={Bot} title={t('暂无用量', 'No usage yet')} /> :
      <strong>{t('本实例累计记录', 'Recorded on this instance')} · {models.some(([,v]) => v.totalTokens != null) ? fmt(total) : '—'} tokens</strong>}
    {models.map(([name, usage]) => {
      const stats = [
        [t('输入', 'Input'), usage.inputTokens],
        [t('其中缓存读取', 'Of input · cached') + (!usage.incomplete && usage.inputTokens && usage.cachedInputTokens != null ? ' · '+pct(usage.cachedInputTokens / usage.inputTokens) : ''), usage.cachedInputTokens],
        [t('缓存写入', 'Cache writes'), usage.cacheWriteInputTokens],
        [t('输出', 'Output'), usage.outputTokens],
        [t('其中推理', 'Of output · reasoning'), usage.reasoningOutputTokens],
      ] as const
      const [connection, ...model] = name.split('/')
      return <details key={name} className="prefs-separator">
        <summary>{model.join('/')} · {accountName(connection, providers)}
          <span className="prefs-total">{usage.totalTokens == null ? '—' : fmt(usage.totalTokens) + ' tokens'}</span>
          <span className="small muted">{t('已记录', 'Recorded')} {fmt(usage.recorded)}</span>
          {usage.incomplete && <span className="badge warn">{t('缺失', 'Missing')} {fmt(usage.missing)}</span>}
          {usage.pending > 0 && <span className="badge">{t('运行中', 'Running')} {fmt(usage.pending)}</span>}
        </summary>
        <dl className="prefs-usage">{stats.map(([label, count]) =>
          <div key={label}><dt className="small muted">{label}</dt><dd>{fmt(count)}</dd></div>)}</dl>
      </details>
    })}
  </section>
}
