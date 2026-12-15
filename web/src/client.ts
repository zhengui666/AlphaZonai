export type Language = 'zh-CN' | 'en';
export type PageProps = { parts: string[]; query: URLSearchParams };

export function language(saved: string | null, browser: string): Language {
  if (saved === 'en' || saved === 'zh-CN') return saved;
  return /^zh(-|$)/i.test(browser) ? 'zh-CN' : 'en';
}
export function translate(lang: Language) {
  return (zh: string, en: string) => lang === 'zh-CN' ? zh : en;
}

export function link(...parts: string[]) {
  return '#/' + parts.map(encodeURIComponent).join('/');
}

export function route(hash: string): PageProps {
  const [path, ...query] = hash.slice(1).split('?');
  const parts = path.split('/').filter(Boolean).map(segment => {
    try { return decodeURIComponent(segment); } catch { return segment; }
  });
  return {parts: parts.length ? parts : ['research'], query: new URLSearchParams(query.join('?'))};
}

export async function request<T>(path: string, body?: unknown, signal?: AbortSignal, token?: string): Promise<T> {
  const response = await fetch(path, body === undefined ? {signal} : {
    signal, method: 'POST', headers: {'Content-Type': 'application/json', ...token && {Authorization:'Bearer '+token}}, body: JSON.stringify(body),
  });
  if (!response.ok) {
    const problem = await response.json().catch(() => ({}));
    throw Object.assign(Error(problem.code || 'HTTP ' + response.status), problem);
  }
  return response.json();
}

const errors: Record<string, [string,string]> = {
  STUDY_RESEARCH_DATES:['研究区间至少需覆盖每代一个日历日','Allow at least one calendar day per generation'],
  STUDY_LITERATURE_UNAVAILABLE:['未能同时获取截止日前的论文和研报，请检查网络和检索词','Could not retrieve both papers and reports before the cutoff. Check connectivity and search terms.'],
  BAD_REQUEST:['请检查输入内容','Check the supplied values'],
  NOT_FOUND:['未找到该记录','Record not found'],
  SERVER_ERROR:['服务器暂时无法处理请求','Server error'],
  WEB_READ_ONLY:['当前访问仅可查看','Read-only access'],
  SETTINGS_ACCESS:['当前无权访问设置','Settings access denied'],
  TARGETS_CHANGED:['目标已被修改，请刷新后重新编辑','Targets changed. Reload before editing again'],
  STRATEGY_TARGET_CONFIG:['请检查执行目标配置','Check the target configuration'],
  MODEL_REQUIRED:['请先选择默认模型','Choose a default model first'],
  MODEL_KEY_INVALID:['API 密钥无效','Invalid API key'],
  MODEL_CONNECTION_REQUIRED:['请先连接模型账户','Connect a model account first'],
  MODEL_CONNECTION_FAILED:['模型连接失败','Could not connect to the model'],
  SANDBOX_UNAVAILABLE:['隔离环境无法启动，请检查 Bubblewrap 和用户命名空间权限','Sandbox unavailable. Check Bubblewrap and user namespace permissions'],
  MODEL_CREDENTIAL:['请在设置中重新连接模型','Reconnect the model in Settings'],
  MODEL_LIST_FORBIDDEN:['当前账户无法获取模型列表','This account cannot list models'],
  MODEL_UNKNOWN:['当前连接不支持该模型','Model unavailable for this connection'],
  EFFORT_UNSUPPORTED:['模型不支持所选推理强度','Unsupported reasoning effort'],
  SERVICE_TIER_UNSUPPORTED:['模型不支持所选服务层级','Unsupported service tier'],
  REVIEW_ID_CONFLICT:['复盘编号已被使用','Review ID already in use'],
  NETWORK:['连接中断，请检查网络后重试','Connection interrupted. Check your network and try again'],
};
export function errorText(error: unknown, lang: Language) {
  const code = error instanceof TypeError ? 'NETWORK' : error instanceof Error ? error.message : String(error);
  return errors[code] ? translate(lang)(...errors[code]) + ' · ' + code : code;
}

export function fmt(value: unknown, digits = 4) {
  if (typeof value !== 'number' && (typeof value !== 'string' || !value.trim())) return '—';
  const n = Number(value);
  if (!Number.isFinite(n)) return '—';
  // Keep decimal amounts as supplied rather than rounding through binary floating point.
  return new Intl.NumberFormat('en-US', {maximumFractionDigits:digits}).format(value as number);
}
export function pct(value: unknown, digits = 1) {
  if (fmt(value) === '—') return '—';
  return fmt(Number(value) * 100, digits) + '%';
}
export function stamp(value: string | number | null | undefined, full = false) {
  if (value == null || value === '') return '—';
  const ms = typeof value === 'string' && /^\d{17,}$/.test(value) ? Number(BigInt(value)/1000000n) : new Date(value).getTime();
  const date = new Date(ms + 8*3600000);
  return Number.isFinite(date.getTime()) ? date.toISOString().slice(0,full?19:16).replace('T',' ') : '—';
}
export const short = (id: string) => id.slice(0,8);
