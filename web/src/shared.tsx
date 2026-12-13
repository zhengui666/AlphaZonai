import {createContext, useCallback, useContext, useEffect, useRef, useState, useSyncExternalStore, type ReactNode} from 'react';
import {errorText, fmt, request, translate, type Language} from './client.ts';
export * from './client.ts';
export {Icon} from './Icon.tsx';
import {Icon} from './Icon.tsx';

export const LanguageContext = createContext<Language>('zh-CN');
export function useLang() {
  const lang = useContext(LanguageContext);
  return {lang, t: translate(lang)};
}

const narrow = matchMedia('(max-width: 767px)');
function subscribe(fn: () => void) {
  narrow.addEventListener('change',fn);
  return () => narrow.removeEventListener('change',fn);
}
export const useMobile = () => useSyncExternalStore(subscribe, () => narrow.matches);

export function useApi<T>(path: string | null, poll: number | ((data:T)=>number) = 0) {
  const {lang} = useLang();
  const [rev, setRev] = useState(0);
  const reload = useCallback(() => setRev(x => x+1), []);
  const [state, setState] = useState<{path:string; data?:T; error?:unknown}>();
  const interval = useRef(poll);
  interval.current = poll;
  useEffect(() => {
    if (!path) return;
    const ctrl = new AbortController();
    let timer: number;
    async function load(url: string) {
      try {
        const data = await request<T>(url, undefined, ctrl.signal);
        if (ctrl.signal.aborted) return;
        setState({path:url, data});
        const wait = typeof interval.current === 'number' ? interval.current : interval.current(data);
        if (wait > 0) timer = window.setTimeout(load,wait,url);
      } catch (error) {
        if (!ctrl.signal.aborted) setState(prev => ({path:url,data:prev?.path===url ? prev.data : undefined,error}));
      }
    }
    void load(path);
    return () => {ctrl.abort(); clearTimeout(timer);};
  },[path,rev]);
  const current = state?.path === path ? state : undefined;
  return {data: current?.data, loading: !!path && !current, error: current?.error ? errorText(current.error,lang) : '', reload};
}

const states: Record<string,[string,string,string?]> = {
  ready:["就绪","Ready","ok"], sleeping:["休眠","Sleeping"],
  queued:['排队中','Queued'], running:['运行中','Running','busy'], stopping:['停止中','Stopping','warn'],
  blocked:['受阻','Blocked','warn'], pausing:['暂停中','Pausing','warn'], paused:['已暂停','Paused','warn'],
  stopped:['已停止','Stopped'], completed:['已完成','Completed','ok'], failed:['失败','Failed','bad'],
  generating:['生成中','Generating','busy'], backtesting:['回测中','Backtesting','busy'],
  validated:['已验证','Validated','ok'], pushing:['推送中','Pushing','busy'], staged:['已暂存','Staged'],
  unknown:['未知','Unknown'], preparing:['准备中','Preparing','busy'], answering:['回答中','Answering','busy'],
  diagnosing:['诊断中','Diagnosing','busy'], deciding:['决策中','Deciding','busy'],
  passed:['通过','Passed','ok'], confirmed:['已确认','Confirmed','ok'], unconfirmed:['未确认','Unconfirmed'],
  rejected:['未通过','Rejected','bad'], supported:['支持','Supported','ok'], unsupported:['不支持','Unsupported','warn'],
  better:['优于对照','Better','ok'], no_gain:['无增益','No gain'], recycled:['重复信号','Recycled','warn'],
  unavailable:['不可用','Unavailable'], time_series:['时间序列','Time series'], cross_sectional:['横截面','Cross-sectional'],
  draft:['草稿','Draft'], evaluated:['已评估','Evaluated','busy'], eligible:['符合条件','Eligible','ok'],
  paper:['模拟','Paper'], live:['实盘','Live'], waiting:['等待中','Waiting','warn'], connected:['已连接','Connected','ok'],
};
export function Status({value}: {value:string}) {
  const {t} = useLang();
  const [zh,en,tone] = states[value] || [value,value];
  return <span className={'status '+(tone || '')}>{t(zh,en)}</span>;
}

type Children = {children?: ReactNode};
export function Notice({error,loading,retry,children}: Children & {error?:string;loading?:boolean;retry?:()=>void}) {
  const {t} = useLang();
  return <div className={'notice'+(error?' error':'')} role={error?'alert':'status'}>
    {error && <Icon name="alert"/>}{loading ? t('加载中…','Loading…') : error || children}
    {retry && <button type="button" onClick={retry}><Icon name="refresh" size={15}/>{t('重试','Retry')}</button>}
  </div>;
}
export function Empty({icon,title,children}: Children & {icon:string;title:ReactNode}) {
  return <div className="empty"><div className="empty-mark"><Icon name={icon} size={31}/></div>
    <h2>{title}</h2><div className="empty-body">{children}</div></div>;
}
export function Back({href,children}: Children & {href:string}) {
  const {t} = useLang();
  return <a className="back" href={href} onClick={e=>{
    if (e.ctrlKey||e.shiftKey||e.metaKey||e.altKey) return;
    const previous = history.state?.previous;
    if (previous != null && previous.split('?')[0] === href.split('?')[0]) { e.preventDefault(); history.back(); }
  }}><Icon name="left" size={16}/>{children ?? t('返回','Back')}</a>;
}
export function Metrics({items}: {items: ReadonlyArray<readonly [ReactNode, ReactNode]>}) {
  return <dl className="metrics">{items.map(([k,v],i)=><div key={i}><dt>{k}</dt><dd>{v??'—'}</dd></div>)}</dl>;
}
export function Scores({scores}: {scores?: Record<string,number|null>}) {
  return <Metrics items={[['IC',fmt(scores?.ic)],['Rank IC',fmt(scores?.rank_ic)],['ICIR',fmt(scores?.icir)],['Rank ICIR',fmt(scores?.rank_icir)],['MI',fmt(scores?.mi)]]}/>;
}
export function Details({title,open,children}: Children & {title:ReactNode;open?:boolean}) {
  const [visible,setVisible] = useState(!!open);
  return <details className="details" open={visible} onToggle={e=>setVisible(e.currentTarget.open)}><summary><Icon name="chevron" size={16}/>{title}</summary>{visible && <div>{children}</div>}</details>;
}
export function Source({code}: {code:string}) {
  const {t} = useLang();
  const [copied,setCopied] = useState(false);
  const ref = useRef<HTMLElement>(null);
  async function copy() {
    try {
      await navigator.clipboard.writeText(code);
      setCopied(true); window.setTimeout(()=>setCopied(false),1600);
    } catch {
      if (ref.current) window.getSelection()?.selectAllChildren(ref.current);
    }
  }
  return <Details title={t('源代码','Source code')}><div className="source">
    <button type="button" onClick={copy}><Icon name={copied?'check':'copy'} size={15}/>{copied?t('已复制','Copied'):t('复制','Copy')}</button>
    <pre tabIndex={0}><code ref={ref}>{code}</code></pre>
  </div></Details>;
}

export function Fields({value}: {value:unknown}) {
  const {t} = useLang();
  if (value == null) return <>—</>;
  if (typeof value==='boolean') return <>{value ? t('是','Yes') : t('否','No')}</>;
  if (typeof value!=='object') return <>{String(value)}</>;
  const entries = Object.entries(value);
  if (!entries.length) return <>—</>;
  if (Array.isArray(value)) return <ul className="field-list">{value.map((item,i)=><li key={i}><Fields value={item}/></li>)}</ul>;
  return <dl className="fields">{entries.map(([key,v])=>
    <div key={key}><dt>{key}</dt><dd><Fields value={v}/></dd></div>
  )}</dl>;
}
export function External({href,children}: Children & {href?:string}) {
  return href && /^https?:\/\//i.test(href)
    ? <a href={href} target="_blank" rel="noreferrer">{children} <Icon name="external" size={13}/></a>
    : <>{children}</>;
}
