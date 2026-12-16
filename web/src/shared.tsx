import {createContext, useCallback, useContext, useEffect, useRef, useState, type FormEvent, type ReactNode} from 'react'
import {ArrowLeft, CircleAlert, LoaderCircle, RefreshCw, X, type LucideIcon} from 'lucide-react'
import type {StudySummary} from '../../src/studies'
import {errorText, link, request, translate, type Language} from './client'

export const LanguageContext = createContext<Language>('zh-CN')
export function useLang() {
  const lang = useContext(LanguageContext)
  return {lang, t: translate(lang)}
}

type Resource<T> = {path: string | null; data?: T; error?: unknown}

export function useResource<T>(path: string | null, pollMs?: number, shouldPoll?: (data:T)=>boolean) {
  const [view, setView] = useState<Resource<T>>({path: null})
  const [revision, refresh] = useState(0)
  const reload = useCallback(() => refresh(n => n + 1), [])

  useEffect(() => {
    if (!path) {
      setView({path})
      return
    }
    const controller = new AbortController()
    let timer: ReturnType<typeof setTimeout>
    async function load(endpoint: string) {
      try {
        const data = await request<T>(endpoint, undefined, controller.signal)
        if (!controller.signal.aborted) setView({path, data})
        if (shouldPoll && !shouldPoll(data)) return
      } catch (error) {
        if (!controller.signal.aborted) {
          setView(old => ({path, error, data: old.path === path ? old.data : undefined}))
        }
      }
      if (pollMs && !controller.signal.aborted) timer = setTimeout(() => { if (!document.hidden) void load(endpoint) }, pollMs)
    }
    void load(path)
    if (pollMs) window.addEventListener('focus', reload)
    return () => {
      window.removeEventListener('focus', reload)
      controller.abort()
      clearTimeout(timer)
    }
  }, [path, pollMs, revision, shouldPoll, reload])

  const {data, error} = path === view.path ? view : {data: undefined, error: undefined}
  return {data, error, loading: !!path && data === undefined && !error, reload}
}

export function PageTitle({title, back, children}: {title: string; back?: string; children?: ReactNode}) {
  const {t} = useLang()
  return <div className="split page-title">
    <div className="title-line">
      {back && <a className="icon-btn" href={back} aria-label={t('返回','Back')}><ArrowLeft size={20}/></a>}
      <h1>{title}</h1>
    </div>
    {children && <div className="row">{children}</div>}
  </div>
}

export function Feedback({loading, error, retry}: {loading?: boolean; error?: unknown; retry?: () => void}) {
  const {lang, t} = useLang()
  if (error) return <div className="feedback row" role="alert">
    <CircleAlert size={17}/>{errorText(error,lang)}
    {retry && <button type="button" className="btn compact" onClick={retry}><RefreshCw/>{t('重试','Retry')}</button>}
  </div>
  if (loading) return <div className="loading row muted" role="status"><LoaderCircle size={18}/>{t('加载中','Loading')}</div>
  return null
}

export function Empty({icon: Icon, title, children}: {icon: LucideIcon; title: string; children?: ReactNode}) {
  return <div className="empty"><Icon size={32} strokeWidth={1.5}/><span>{title}</span>{children}</div>
}

export function Dialog({title, children, onClose}: {title: string; children: ReactNode; onClose: () => void}) {
  const dialog = useRef<HTMLDialogElement>(null)
  const {t} = useLang()
  useEffect(() => {
    const el = dialog.current!
    el.showModal()
    return () => el.close()
  }, [])
  return <dialog aria-label={title} ref={dialog} onCancel={onClose}
    onClick={e => {if (e.target === e.currentTarget) onClose()}}>
    <div className="dialog-content stack">
      <div className="split"><h2>{title}</h2>
        <button type="button" className="icon-btn" aria-label={t('关闭','Close')} onClick={onClose}><X size={19}/></button>
      </div>
      {children}
    </div>
  </dialog>
}

export function TokenField() {
  const {t} = useLang()
  return <label className="field">{t('策略密钥','Strategy token')}
    <input name="token" type="password" autoComplete="off" required spellCheck="false"/>
  </label>
}

export function StudyStatus({status}: {status: StudySummary['status']}) {
  const {t} = useLang()
  const [name, tone] = {
    ready: [t('可用','Ready'), 'good'],
    completed: [t('已完成','Completed'), 'good'],
    generating: [t('生成中','Generating'), ''],
    backtesting: [t('回测中','Backtesting'), ''],
    blocked: [t('待处理','Needs attention'), 'warn'],
    failed: [t('失败','Failed'), 'bad'],
  }[status]
  return <span className={'badge status '+tone}>{name}</span>
}

export function BlockedCall({id, onResolved}: {id: string; onResolved: () => void}) {
  const {t} = useLang()
  const [action, setAction] = useState<'retry'|'fail'>()
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<unknown>()
  const close = () => { if (!busy) { setAction(undefined); setError(undefined) } }
  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    const token = String(new FormData(event.currentTarget).get('token'))
    setBusy(true)
    setError(undefined)
    try {
      await request('/api/model-calls/'+encodeURIComponent(id)+'/resolve', {action}, undefined, token)
      setAction(undefined)
      onResolved()
    } catch (e) { setError(e) }
    finally { setBusy(false) }
  }
  const retry = t('重试','Retry'), stop = t('停止任务','Stop task')
  return <div className="row">
    <button className="btn primary" onClick={() => setAction('retry')}><RefreshCw/>{retry}</button>
    <button className="btn danger" onClick={() => setAction('fail')}>{stop}</button>
    <a href={link('settings','model')}>{t('模型设置','Model settings')}</a>
    {action && <Dialog title={action === 'retry' ? t('重试可能重复扣费','Retry may incur duplicate charges') : t('停止任务？','Stop this task?')} onClose={close}>
      <form className="stack" onSubmit={submit}>
        <TokenField/>
        <Feedback error={error}/>
        <button disabled={busy} className={'btn '+(action==='retry'?'primary':'danger')}>{action==='retry'?retry:stop}</button>
      </form>
    </Dialog>}
  </div>
}
