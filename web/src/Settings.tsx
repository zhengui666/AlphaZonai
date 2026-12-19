import { useEffect, useState } from 'react'
import {
  Bot, Check, Clock3, Database, ExternalLink, KeyRound, LockKeyhole, Plus, Trash2,
  Unplug, Waypoints,
} from 'lucide-react'
import { profileEffort, researchProfileNames, type ModelChoice, type ResearchProfile } from '../../src/model-settings'
import type { modelRoutes } from '../../src/model-routes'
import type { modelUsage } from '../../src/model-log'
import type { Target } from '../../src/strategy'
import { fmt, link, pct, request, type PageProps } from './client'
import { changes, type Preferences, type Section } from './settings'
import { Dialog, Empty, Feedback, PageTitle, useLang, useResource } from './shared'
import './settings.css'

type Tab = Section | 'model' | 'usage'
type Snapshot = Preferences | { writable: false }
type Save = (patch: object) => void
type Model = Preferences['model']
const accounts = { chatgpt: 'ChatGPT', 'api-key': 'OpenAI API' }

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
    if (busy) return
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
      setSaved(tab !== 'model' || 'action' in body && /^(set-|clear-)/.test(String(body.action)))
    } catch (error) {
      setProblem(error)
    } finally {
      setBusy(false)
    }
  }

  if (tab === 'usage') return <Usage connected={prefs.model.chatGPTConnected} />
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
        <div className="row"><KeyRound size={20} /><strong>OpenAI API</strong>{model.connected && connected}</div>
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
    {!!(model.models.length || model.defaults || model.connected || model.chatGPTConnected) &&
      <section className="panel stack">
        <h2>{t('默认模型', 'Default model')}</h2>
        {!model.models.length && <span className="muted">{t('暂无可用模型', 'No models available')}</span>}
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
        <button type="button" className="btn danger" onClick={() => {
          save({ action: 'disconnect-' + disconnect })
          setDisconnect(undefined)
          setEnterKey(false)
        }}>{t('断开连接', 'Disconnect')}</button>
      </div>
    </Dialog>}
  </>
}

function Profile({ model, role, save }: { model: Model; role?: ResearchProfile; save: Save }) {
  const { t } = useLang()
  const stored = role ? model.profiles[role] : model.defaults
  const [choice, setChoice] = useState<ModelChoice | null | undefined>(stored)
  const selected = model.models.find(m => m.connection === choice?.connection && m.id === choice.model)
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
  const canSave = changed && (!choice ? inherit : selected?.efforts.includes(choice.effort) &&
    (choice.serviceTier === null || selected.serviceTiers.includes(choice.serviceTier)))
  return <form className="prefs-profile" onSubmit={event => {
    event.preventDefault()
    if (!canSave) return
    if (!role) save({ action: 'set-default', ...choice })
    else if (inherit) save({ action: 'clear-profile', profile: role })
    else save({ action: 'set-profile', profile: role, ...choice })
  }}>
    <label className="field">{label}
      <select value={choice ? selected ? model.models.indexOf(selected) : 'missing' : ''} onChange={event => {
        const m = model.models[Number(event.target.value)]
        setChoice(event.target.value ? {
          connection: m.connection, model: m.id, serviceTier: m.defaultServiceTier,
          effort: profileEffort(m, role),
        } : null)
      }}>
        <option value="" disabled={!role}>{role ? t('使用默认模型', 'Use default') : t('选择模型', 'Choose model')}
          {fallback && ` · ${fallback.model} · ${levels[fallback.effort] ?? fallback.effort}`}</option>
        {choice && !selected && <option disabled value="missing">{choice.model} · {t('不可用', 'Unavailable')}</option>}
        {model.models.map((m, index) =>
          <option key={index} value={index}>{m.name || m.id} · {accounts[m.connection]}</option>)}
      </select>
    </label>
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

function Usage({ connected }: { connected: boolean }) {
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
        [t('其中缓存读取', 'Of input · cached') + (usage.inputTokens && usage.cachedInputTokens != null ? ' · '+pct(usage.cachedInputTokens / usage.inputTokens) : ''), usage.cachedInputTokens],
        [t('缓存写入', 'Cache writes'), usage.cacheWriteInputTokens],
        [t('输出', 'Output'), usage.outputTokens],
        [t('其中推理', 'Of output · reasoning'), usage.reasoningOutputTokens],
      ] as const
      const [connection, ...model] = name.split('/')
      return <details key={name} className="prefs-separator">
        <summary>{model.join('/')} · {accounts[connection as keyof typeof accounts]}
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
