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
  BAD_REQUEST:['输入有误','Invalid input'],
  INVALID_DATES:['日期有误','Invalid dates'],
  NOT_FOUND:['未找到记录','Record not found'],
  SERVER_ERROR:['服务暂不可用','Service unavailable'],
  WEB_READ_ONLY:['仅可查看','Read-only access'],
  SETTINGS_ACCESS:['无权访问设置','Settings access denied'],
  TARGETS_CHANGED:['回测环境已更新，请刷新','Environments changed. Refresh to edit'],
  STRATEGY_TARGET_CONFIG:['回测环境配置有误','Invalid backtest environment'],
  STRATEGY_AUTH_REQUIRED:['策略密钥无效或未设置','Invalid or missing strategy token'],
  STRATEGY_TARGET_MISSING:['未找到回测环境','Backtest environment unavailable'],
  STRATEGY_TARGET_CHANGED:['回测环境已更改','Backtest environment changed'],
  STRATEGY_BACKTEST_FAILED:['回测失败','Backtest failed'],
  STRATEGY_RECEIVER_TIMEOUT:['回测超时','Backtest timed out'],
  STRATEGY_BACKTEST_DATES:['回测日期有误','Invalid backtest dates'],
  STRATEGY_RECEIPT_INVALID:['回测结果无效','Invalid backtest result'],
  STRATEGY_RECEIPT_TOO_LARGE:['回测回执超过 256 MiB','Backtest receipt exceeds 256 MiB'],
  STRATEGY_CONFIG_MISMATCH:['回测配置不一致','Backtest settings do not match'],
  STRATEGY_FACTOR_ERROR:['因子代码执行失败','Factor code failed'],
  STRATEGY_PLAN_INVALID:['回测计划无效','Invalid backtest plan'],
  STRATEGY_TITLE_TOO_LONG:['名称过长','Title too long'],
  STRATEGY_SOURCE_TOO_LARGE:['代码过长','Code too long'],
  STRATEGY_CONFIG_TOO_LARGE:['配置过长','Settings too long'],
  STUDY_ABORTED:['研究已停止','Research stopped'],
  STUDY_RESEARCH_DATES:['每轮至少需要一天','Allow at least one day per round'],
  STUDY_REPLAY_DATES:['回测日期与信号不匹配','Dates outside the signal window'],
  STUDY_LINEAGE_DATES:['截止日期早于已有数据','Cutoff predates selected inputs'],
  STUDY_LITERATURE_UNAVAILABLE:['资料不足，试试其他关键词','No matching sources. Try other keywords'],
  STUDY_FACTOR_NOT_READY:['信号尚未就绪','Signal not ready'],
  STUDY_FACTOR_INVALID:['信号生成失败','Signal creation failed'],
  STUDY_FEEDBACK_INVALID:['回测记录不匹配','Backtest does not match this signal'],
  STUDY_BASIS_INVALID:['请核对回测编号，供模型参考的案例须有完整回执','Check backtest IDs. Cases for the model require completed results.'],
  STUDY_ID_CONFLICT:['研究编号已存在','Research ID already in use'],
  STUDY_COMPARISON_MISMATCH:['基线与本次回测条件不匹配','Baseline conditions do not match'],
  STUDY_COMPARISON_FAILED:['无法计算回测差异','Unable to compare backtests'],
  STUDY_HOLDOUT_FAILED:['留出期主回放失败','Holdout backtest failed'],
  STUDY_HOLDOUT_CONTROL_FAILED:['留出期对照回放失败','Holdout control backtest failed'],
  STUDY_SEARCH_FAILED:['组合研究失败','Portfolio search failed'],
  STUDY_SELECTION_INVALID:['验证期选择无效','Invalid validation selection'],
  STUDY_CONFIG_MISMATCH:['信号设置不一致','Signal settings do not match'],
  STUDY_CONFIG_INVALID:['信号参数格式有误','Invalid signal settings'],
  STUDY_DIAGNOSIS_INVALID:['分析失败','Analysis failed'],
  STUDY_NOTES_INVALID:['笔记生成失败','Could not generate notes'],
  STUDY_REFERENCE_INVALID:['资料引用有误','Invalid sources'],
  STUDY_PAPER_NOT_FOUND:['未找到资料','Source not found'],
  STUDY_BRIEF_REQUIRED:['写下要验证的假设','Enter a hypothesis to test'],
  STUDY_QUERY_REQUIRED:['请输入关键词','Enter keywords'],
  STUDY_IMPORT_DISABLED:['本地导入未开启','Local import disabled'],
  MODEL_REQUIRED:['请先选择默认模型','Choose a default model first'],
  DIRECT_PROVIDER_CONFIG:['第三方服务商配置无效','Invalid third-party provider settings'],
  DIRECT_PROVIDER_URL:['API 地址无效或不受支持','Invalid or unsupported API URL'],
  DIRECT_PROVIDER_KEY_REQUIRED:['更换 API 地址时需重新录入密钥','Enter the API key again when changing the endpoint'],
  MODEL_KEY_INVALID:['API 密钥无效','Invalid API key'],
  MODEL_CONNECTION_REQUIRED:['请先连接模型账户','Connect a model account first'],
  MODEL_CONNECTION_FAILED:['模型连接失败','Could not connect to the model'],
  SANDBOX_UNAVAILABLE:['隔离环境不可用','Sandbox unavailable'],
  CODEX_BINARY_UNAVAILABLE:['缺少匹配的 Codex 可执行文件','Matching Codex binaries unavailable'],
  MODEL_CREDENTIAL:['请重新连接模型','Reconnect the model'],
  MODEL_LIST_FORBIDDEN:['无法获取模型列表','Model list unavailable'],
  MODEL_UNKNOWN:['模型不可用','Model unavailable'],
  MODEL_AUTH_REQUIRED:['请重新登录模型账户','Sign in to the model again'],
  MODEL_RATE_LIMIT:['模型请求过于频繁','Model rate limit reached'],
  MODEL_CALL_INACTIVE:['任务已结束','Task has ended'],
  MODEL_TRANSPORT:['模型连接中断','Model disconnected'],
  MODEL_OUTCOME_UNKNOWN:['模型结果未确认','Unconfirmed model result'],
  MODEL_UNANSWERED:['模型未回复','No response from model'],
  MODEL_EMPTY:['模型回复为空','Empty model response'],
  MODEL_FORMAT:['模型回复格式有误','Invalid model response'],
  MODEL_QUOTA:['模型额度不足','Model quota reached'],
  EFFORT_UNSUPPORTED:['不支持该思考深度','Unsupported reasoning effort'],
  SERVICE_TIER_UNSUPPORTED:['不支持该服务等级','Unsupported service tier'],
  REVIEW_ID_CONFLICT:['复盘编号已存在','Review ID already in use'],
  REVIEW_INTERRUPTED:['复盘中断','Review interrupted'],
  INVALID_PERFORMANCE_REPORT:['报告格式有误','Invalid report'],
  PERFORMANCE_REPORT_TOO_LARGE:['报告超过 32 MB','Report exceeds 32 MB'],
  PERFORMANCE_REPORT_MISSING:['找不到报告','Report not found'],
  PERFORMANCE_ID_CONFLICT:['报告编号已存在','Report ID already in use'],
  PERFORMANCE_REVIEW_FAILED:['复盘失败','Review failed'],
  NETWORK:['连接中断','Connection interrupted'],
};
export function errorText(error: unknown, lang: Language) {
  const code = error instanceof TypeError ? 'NETWORK' : error instanceof Error ? error.message : String(error);
  const t = translate(lang);
  return Object.hasOwn(errors, code) ? t(...errors[code]) : t('操作失败','Request failed');
}

export function newId() {
  if (typeof crypto.randomUUID === "function") return crypto.randomUUID();
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  bytes[6] = (bytes[6] & 15) | 64;
  bytes[8] = (bytes[8] & 63) | 128;
  return Array.from(bytes, (b,i) => ([4,6,8,10].includes(i) ? '-' : '') + b.toString(16).padStart(2,'0')).join('');
}

const numberFormats: Intl.NumberFormat[] = [];
function numeric(value: unknown) {
  return (typeof value === 'number' || (typeof value === 'string' && !!value.trim())) && Number.isFinite(Number(value));
}
export function fmt(value: unknown, digits = 4) {
  if (!numeric(value)) return '—';
  const formatter = numberFormats[digits] ??= new Intl.NumberFormat('en-US', {maximumFractionDigits:digits});
  // Keep decimal amounts as supplied rather than rounding through binary floating point.
  return formatter.format(value as number);
}
export function pct(value: unknown, digits = 1) {
  if (!numeric(value)) return '—';
  return fmt(Number(value) * 100, digits) + '%';
}
export function stamp(value: string | number | null | undefined, full = false) {
  if (value == null || value === '') return '—';
  const ms = typeof value === 'string' && /^\d{17,}$/.test(value) ? Number(BigInt(value)/1000000n) : new Date(value).getTime();
  const date = new Date(ms + 8*3600000);
  return Number.isFinite(date.getTime()) ? date.toISOString().slice(0,full?19:16).replace('T',' ') : '—';
}
export const short = (id: string) => id.slice(0,8);
