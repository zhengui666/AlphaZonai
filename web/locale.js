const en={language:'Language',appearance:'Appearance',themeSystem:'System',themeLight:'Light',themeDark:'Dark',runs:'Runs',newRun:'New run',preset:'Preset',paper:'Paper Method',minute:'Factor research',model:'Model',thinking:'Reasoning',startDate:'Requested start',endDate:'End · UTC',horizon:'Horizon · minutes',seed:'Seed',generations:'Generations',concurrency:'Concurrency',run:'Run',queued:'Queued',running:'Running',pausing:'Pausing',paused:'Paused',completed:'Completed',failed:'Failed',stopped:'Stopped',pause:'Pause',resume:'Resume',stop:'Stop',export:'Export factors',generation:'Generation',candidates:'Candidates',lineage:'Lineage',artifacts:'Artifacts',code:'Code',diff:'Diff',reviews:'Reviews',coverage:'Coverage',assetCount:'Instruments',observedMinutes:'Observed minutes',expectedMinutes:'Expected minutes',rows:'Rows',candidate:'Candidate',operator:'Operator',parent:'Parents',status:'Status',qualified:'Qualified',elite:'Elite',plot:'Metrics',limit:'Generation limit',plateau:'Plateau',plateauWindow:'Plateau window · generations',empty:'No records',seedOp:'Seed',inject:'Injection',mutation:'Mutation',crossover:'Crossover',crossover_mutation:'Crossover + mutation',BAD_REQUEST:'Invalid input',INVALID_DATES:'Invalid UTC date range',MODEL_REQUIRED:'Select a model',MODEL_UNKNOWN:'Model unavailable',THINKING_UNSUPPORTED:'Reasoning level unavailable',MODEL_CREDENTIAL:'Model credential unavailable',SERVER_ERROR:'Server error',NOT_FOUND:'Not found',RUN_TERMINAL:'Run already ended',MODEL_UNANSWERED:'Model did not answer',MODEL_EMPTY:'Empty model response',MODEL_FORMAT:'Invalid model output',CANDIDATE_FAILED:'Candidate failed',CANDIDATE_INTERRUPTED:'Candidate interrupted',CODE_QUALITY:'Code quality',DESIGN_UNSUPPORTED:'Design cannot be implemented',DATA_UNIT_UNKNOWN:'Data unit not documented',LOGIC:'Logic review',MISSING_VALUES:'Insufficient factor output',OUTPUT_ALIGNMENT:'Misaligned output',NON_FINITE:'Non-finite output',LOOKAHEAD:'Future data detected',FACTOR_INPUT:'Invalid candidate input',FACTOR_ENTRY:'Missing factor function',FACTOR_RUNTIME:'Factor execution failed',INSUFFICIENT_CROSS_SECTIONS:'Insufficient cross-sections',EVALUATION_FAILED:'Evaluation failed',SANDBOX_UNAVAILABLE:'Isolated executor unavailable',QUANT_WORKER_FAILED:'Quant worker failed',GENERATION_FAILED:'Generation failed',NO_BARS:'No matching bars'};
const zh={language:'语言',appearance:'外观',themeSystem:'跟随系统',themeLight:'浅色',themeDark:'深色',runs:'运行记录',newRun:'新建运行',preset:'预设',paper:'论文方法',minute:'因子研究',model:'模型',thinking:'推理强度',startDate:'请求起点',endDate:'结束日期 · UTC',horizon:'预测窗口 · 分钟',seed:'随机种子',generations:'代数',concurrency:'并发数',run:'运行',queued:'排队中',running:'运行中',pausing:'正在暂停',paused:'已暂停',completed:'已完成',failed:'失败',stopped:'已停止',pause:'暂停',resume:'继续',stop:'停止',export:'导出因子',generation:'代次',candidates:'候选',lineage:'谱系',artifacts:'产物',code:'代码',diff:'差异',reviews:'评审',coverage:'数据覆盖',assetCount:'标的数',observedMinutes:'实际分钟数',expectedMinutes:'预期分钟数',rows:'行数',candidate:'候选',operator:'算子',parent:'亲代',status:'状态',qualified:'合格',elite:'精英',plot:'指标',limit:'达到代数上限',plateau:'平台期',plateauWindow:'平台期窗口 · 代',empty:'暂无记录',seedOp:'初始生成',inject:'注入',mutation:'变异',crossover:'交叉',crossover_mutation:'交叉后变异',BAD_REQUEST:'输入无效',INVALID_DATES:'UTC 日期范围无效',MODEL_REQUIRED:'请选择模型',MODEL_UNKNOWN:'模型不可用',THINKING_UNSUPPORTED:'该模型不支持此推理强度',MODEL_CREDENTIAL:'模型凭证不可用',SERVER_ERROR:'服务错误',NOT_FOUND:'未找到',RUN_TERMINAL:'运行已结束',MODEL_UNANSWERED:'模型未应答',MODEL_EMPTY:'模型返回为空',MODEL_FORMAT:'模型输出格式错误',CANDIDATE_FAILED:'候选失败',CANDIDATE_INTERRUPTED:'候选中断',CODE_QUALITY:'代码质量未通过',DESIGN_UNSUPPORTED:'设计无法实现',DATA_UNIT_UNKNOWN:'缺少数据单位说明',LOGIC:'逻辑评审未通过',MISSING_VALUES:'可用因子输出不足',OUTPUT_ALIGNMENT:'输出未对齐',NON_FINITE:'存在非有限输出',LOOKAHEAD:'检测到未来信息',FACTOR_INPUT:'候选输入无效',FACTOR_ENTRY:'缺少因子函数',FACTOR_RUNTIME:'因子执行失败',INSUFFICIENT_CROSS_SECTIONS:'可用横截面不足',EVALUATION_FAILED:'评估失败',SANDBOX_UNAVAILABLE:'隔离执行环境不可用',QUANT_WORKER_FAILED:'量化进程失败',GENERATION_FAILED:'本代失败',NO_BARS:'没有匹配的 K 线'};
Object.assign(en,{
  settings:'Settings',modelSettings:'Model settings',nautilusSettings:'NautilusTrader settings',reviewSettings:'Performance review settings',dataSettings:'Data settings',
  requireCashAudit:'Require simulated cash audit for backtests',requireSessionAudit:'Require regular-session backtest audit',pythonInterpreter:'Python interpreter',strategyTargets:'Strategy targets',strategyTarget:'Target',addTarget:'Add target',removeTarget:'Remove target',
  targetId:'Target ID',targetLabel:'Display name',targetKind:'Connection',localTarget:'Local',targetRole:'Role',backtestRole:'Backtest',deployRole:'Deploy',bothRoles:'Backtest and deploy',
  localProfile:'Local receiver profile · absolute path',sshAlias:'SSH host alias',sshConfig:'SSH configuration · absolute path',marketContext:'Market data available to the model (optional)',
  enableDailyReview:'Enable daily reviews',reviewTime:'Daily review time · Shanghai',reviewLanguage:'Review language',defaultReviewObjective:'Default review question (optional)',
  catalogPath:'Nautilus catalog path or URI',stateDirectory:'State directory',listenHost:'Listen address',listenPort:'Port',agentToken:'Research access token',
  factorLibraries:'Factor libraries',localManifests:'Local JSON manifests (one service-side path per line)',publicManifests:'Public JSON manifests (one HTTPS URL per line)',
  accessTeam:'Cloudflare Access team name',accessAud:'Application audience (AUD)',
  accessHint:'Enter both values to manage settings through Cloudflare Access. Clear both to turn off remote settings.',
  restartSettings:'The state directory, listen address and port take effect on restart. The service then opens the research and review history in the selected directory.',
  tokenSaved:'Leave blank to keep the saved token',tokenUnset:'No token configured',clearToken:'Clear the saved token',saveSettings:'Save settings',settingsSaving:'Saving…',settingsSaved:'Settings saved',
  SETTINGS_ACCESS:'Sign in through Cloudflare Access for this instance, or open Settings on the service host.',STRATEGY_TARGET_CONFIG:'Check each target’s ID, role and connection details.',
  modelApiKey:'OpenAI API key',connectModel:'Connect',
  disconnectModel:'Disconnect',refreshModels:'Refresh models',modelProfiles:'Model profiles',modelProfile:'Profile',
  profileLead:'Lead · generation planning',profileResearch:'Research · factor discovery',profileCoder:'Coder · implementation and repair',profileReviewer:'Reviewer · candidate and promotion review',
  inheritRunModel:'Use the run’s default model settings',noDefaultModel:'No default model configured',
  chatGPTStart:'Sign in with ChatGPT',chatGPTCancel:'Cancel sign-in',chatGPTDisconnect:'Disconnect ChatGPT',
  chatGPTOpen:'Open the sign-in page and enter this code:',chatGPTConnected:'ChatGPT connected',chatGPTFailed:'ChatGPT sign-in failed',
  modelConnected:'OpenAI connected',modelDisconnected:'OpenAI not connected',
  modelUsage:'Model usage',refreshUsage:'Refresh usage',instanceTokens:'Lifetime tokens on this instance',
  usageProvider:'Provider',usageInput:'Uncached input',usageOutput:'Output',usageCacheRead:'Cache read',usageCacheWrite:'Cache write',
  usageTotal:'Total tokens',usageCost:'OpenAI API estimate (USD)',usageEmpty:'No model usage recorded on this instance yet.',
  usageFailed:'Could not load model usage. Refresh to try again.',
  speed:'Reasoning speed',providerDefault:'Provider default',
  MODEL_KEY_INVALID:'The API key was rejected',MODEL_CONNECTION_FAILED:'Cannot connect to OpenAI',
  SPEED_UNSUPPORTED:'The selected model does not support this speed',
});
Object.assign(zh,{
  settings:'设置',modelSettings:'模型设置',nautilusSettings:'NautilusTrader 设置',reviewSettings:'绩效复盘设置',dataSettings:'数据设置',
  requireCashAudit:'回测必须提供模拟现金审计',requireSessionAudit:'回测必须通过常规交易时段审计',pythonInterpreter:'Python 解释器',strategyTargets:'策略目标实例',strategyTarget:'目标实例',addTarget:'添加实例',removeTarget:'移除实例',
  targetId:'实例 ID',targetLabel:'显示名称',targetKind:'连接方式',localTarget:'本机',targetRole:'用途',backtestRole:'回测',deployRole:'部署',bothRoles:'回测和部署',
  localProfile:'本机接收端配置文件绝对路径',sshAlias:'SSH 主机别名',sshConfig:'SSH 配置文件绝对路径',marketContext:'向模型说明可用行情数据（可选）',
  enableDailyReview:'启用每日自动复盘',reviewTime:'每日复盘时间 · 北京时间',reviewLanguage:'复盘语言',defaultReviewObjective:'默认复盘问题（可选）',
  catalogPath:'Nautilus 数据目录路径或 URI',stateDirectory:'状态目录',listenHost:'监听地址',listenPort:'端口',agentToken:'研究访问令牌',
  factorLibraries:'因子库',localManifests:'本地 JSON 清单（每行一个服务端文件路径）',publicManifests:'公开 JSON 清单（每行一个 HTTPS 地址）',
  accessTeam:'Cloudflare Access 团队名称',accessAud:'应用受众标识（AUD）',
  accessHint:'填写两项后，即可通过 Cloudflare Access 管理设置。清空两项可关闭远程设置。',
  restartSettings:'状态目录、监听地址和端口在重启服务后生效。服务将读取所选目录中的研究与复盘记录。',
  tokenSaved:'留空保留已保存的令牌',tokenUnset:'尚未设置令牌',clearToken:'清除已保存的令牌',saveSettings:'保存设置',settingsSaving:'正在保存…',settingsSaved:'设置已保存',
  SETTINGS_ACCESS:'请通过此实例的 Cloudflare Access 登录，或在运行服务的电脑上打开设置。',STRATEGY_TARGET_CONFIG:'请检查每个实例的 ID、用途和连接信息。',
  modelApiKey:'OpenAI API 密钥',connectModel:'连接',
  disconnectModel:'断开',refreshModels:'刷新模型',modelProfiles:'模型配置',modelProfile:'配置对象',
  profileLead:'Lead · 代次规划',profileResearch:'Research · 因子研究',profileCoder:'Coder · 代码实现与修复',profileReviewer:'Reviewer · 候选与晋级评审',
  inheritRunModel:'沿用本次研究的默认模型配置',noDefaultModel:'尚未配置默认模型',
  chatGPTStart:'登录 ChatGPT',chatGPTCancel:'取消登录',chatGPTDisconnect:'断开 ChatGPT',
  chatGPTOpen:'打开登录页面并输入此代码：',chatGPTConnected:'ChatGPT 已连接',chatGPTFailed:'ChatGPT 登录失败',
  modelConnected:'OpenAI 已连接',modelDisconnected:'OpenAI 未连接',
  modelUsage:'模型使用情况',refreshUsage:'刷新用量',instanceTokens:'本实例累计 Token',
  usageProvider:'提供方',usageInput:'未缓存输入',usageOutput:'输出',usageCacheRead:'缓存读取',usageCacheWrite:'缓存写入',
  usageTotal:'总 Token',usageCost:'OpenAI API 估算费用（美元）',usageEmpty:'本实例暂无模型用量记录。',
  usageFailed:'无法加载模型用量，请刷新重试。',
  speed:'推理速度',providerDefault:'服务默认',
  MODEL_KEY_INVALID:'API Key 无效或没有访问权限',MODEL_CONNECTION_FAILED:'无法连接 OpenAI',
  SPEED_UNSUPPORTED:'该模型不支持此推理速度',
});
Object.assign(en,{"strategyDelivery":"Strategy delivery","strategyToken":"Strategy access token","strategyBacktestTarget":"Backtest target","strategyBacktestStart":"Backtest start (UTC)","strategyBacktestEnd":"Backtest end (UTC)","strategyDeployTarget":"Deployment target","strategyBuild":"Generate and backtest","strategyBrief":"Strategy brief (optional)","strategyPackage":"Strategy package","strategyFills":"Filled orders","strategyBacktestMetrics":"Native backtest metrics","strategyDownload":"Download package","strategyPush":"Push inactive package","strategy_generating":"Generating","strategy_backtesting":"Backtesting","strategy_validated":"Backtest completed","strategy_failed":"Failed","strategy_pushing":"Pushing","strategy_staged":"Staged, not running","STRATEGY_AUTH_REQUIRED":"A strategy access token is required.","STRATEGY_TARGET_MISSING":"Target unavailable.","STRATEGY_RUN_INCOMPLETE":"Finish factor research first.","STRATEGY_NO_ELITES":"This run has no eligible elite factors.","STRATEGY_BACKTEST_DATES":"Choose a later, non-overlapping backtest window.","STRATEGY_ID_CONFLICT":"This request ID already has different settings.","STRATEGY_NOT_VALIDATED":"Complete a qualifying backtest before pushing.","STRATEGY_PLAN_INVALID":"The model returned an invalid strategy plan.","STRATEGY_BUILD_FAILED":"Strategy generation stopped.","STRATEGY_BACKTEST_FAILED":"The backtest target could not complete this job.","STRATEGY_PUSH_FAILED":"The deployment target could not stage the package.","STRATEGY_CONFIG_MISMATCH":"The package differs from the source or configuration that was backtested.","STRATEGY_NO_FILLS":"The backtest produced no executed orders.","STRATEGY_RECEIPT_INVALID":"The target returned an invalid receipt."});
Object.assign(zh,{"strategyDelivery":"策略交付","strategyToken":"策略访问令牌","strategyBacktestTarget":"回测实例","strategyBacktestStart":"回测开始日期（UTC）","strategyBacktestEnd":"回测结束日期（UTC）","strategyDeployTarget":"部署实例","strategyBuild":"生成并回测","strategyBrief":"策略要求（可选）","strategyPackage":"策略包","strategyFills":"有成交的订单数","strategyBacktestMetrics":"原生回测指标","strategyDownload":"下载策略包","strategyPush":"推送未启用策略","strategy_generating":"生成中","strategy_backtesting":"回测中","strategy_validated":"回测已完成","strategy_failed":"失败","strategy_pushing":"推送中","strategy_staged":"已就绪，未启动","STRATEGY_AUTH_REQUIRED":"需要策略访问令牌。","STRATEGY_TARGET_MISSING":"目标实例不可用。","STRATEGY_RUN_INCOMPLETE":"请先完成因子研究。","STRATEGY_NO_ELITES":"这次研究没有合格的精英因子。","STRATEGY_BACKTEST_DATES":"请选择更晚且不重叠的回测区间。","STRATEGY_ID_CONFLICT":"这个请求编号已用于不同的配置。","STRATEGY_NOT_VALIDATED":"请先完成符合条件的回测。","STRATEGY_PLAN_INVALID":"模型返回的策略不符合格式。","STRATEGY_BUILD_FAILED":"策略生成已中止。","STRATEGY_BACKTEST_FAILED":"回测实例未能完成本次任务。","STRATEGY_PUSH_FAILED":"部署实例未能接收策略包。","STRATEGY_CONFIG_MISMATCH":"策略源码或配置与回测记录不一致。","STRATEGY_NO_FILLS":"本次回测没有任何成交。","STRATEGY_RECEIPT_INVALID":"实例返回的凭据无效。"});
Object.assign(en, {
  methodLabel:'Research method', methodTitle:'Factor evolution',
  methodGenerate:'Generate', methodReview:'Review', methodSelect:'Select',
  methodGenerateDetail:'Miners draft candidate factors from research hypotheses.',
  methodReviewDetail:'Miners revise factors after code and logic review.',
  methodSelectDetail:'Scores and a fresh review select parents and elites.',
});
Object.assign(zh, {
  methodLabel:'研究方法', methodTitle:'因子演化',
  methodGenerate:'生成', methodReview:'评审', methodSelect:'筛选',
  methodGenerateDetail:'挖掘代理根据研究假设编写候选因子。',
  methodReviewDetail:'评审代码与逻辑，再根据反馈修订候选因子。',
  methodSelectDetail:'结合评分和独立评审，选出亲代与精英因子。',
});
export const packs={'en':en,'zh-CN':zh};

export function catalogSourceRows(query,t){
  if(!query)return [];
  if(typeof query==='string')return [[t('dataSource'),query]];
  const {data_cls='Bar',...filters}=query;
  const labels={identifiers:'catalogIdentifiers',instrumentOrBarTypeCount:'catalogIdentifierCount',bar_types:'sourceBars',files:'catalogFiles'};
  const rows=[];
  if(data_cls){
    const kind=String(data_cls).split(/[:.]/).at(-1),key='catalogType_'+kind;
    rows.push([t('dataSource'),t(key)===key?String(data_cls):t(key)]);
  }
  function field(label,value){
    if(value==null)return;
    if(Array.isArray(value)&&value.every(item=>typeof item!=='object')){
      if(value.length)rows.push([label,value.join(', ')]);
    }else if(typeof value==='object'){
      for(const [key,item] of Object.entries(value))field(label+' › '+key,item);
    }else rows.push([label,String(value)]);
  }
  for(const [key,value] of Object.entries(filters))field(Object.hasOwn(labels,key)?t(labels[key]):key,value);
  return rows;
}

Object.assign(en,{
  importReport:'Import a snapshot',emptyReviewHistory:'No AI reviews recorded yet.',inspectCloses:'Inspect the curve',
});
Object.assign(zh,{
  importReport:'导入快照',emptyReviewHistory:'暂无 AI 复盘记录。',inspectCloses:'查看曲线上的记录',
});
export function utcNanos(ns){
  const time=BigInt(ns),second=1_000_000_000n;
  const fraction=(time%second+second)%second;
  const stamp=new Date(Number((time-fraction)/1_000_000n)).toISOString().slice(0,-5).replace('T',' ');
  return fraction?stamp+'.'+String(fraction).padStart(9,'0').replace(/0+$/,''):stamp;
}
export function foldReason(fold,locale){
  const labels=packs[locale],reason=code=>labels[code]||code;
  if(fold.test){
    const {scores,failure,detail}=fold.test;
    if(!failure&&scores&&Object.values(scores).some(value=>!Number.isFinite(value)))return labels.partialTestScores;
    return [reason(failure),detail].filter(Boolean).join(' · ');
  }
  const failures=new Set(fold.train.filter(row=>row.failure).map(row=>reason(row.failure)));
  return [fold.train.length?labels.noTrainingScores:labels.noDiscoveryElites,...failures].join(' ');
}
Object.assign(en,{
  settingsModelsTab:'Models',settingsReviewsTab:'Reviews',settingsDataTab:'Data & access',
  modelProviders:'Model providers',providerOn:'Connected',providerOff:'Disconnected',signInPending:'Awaiting sign-in',
  effort_off:'Off',effort_minimal:'Minimal',effort_low:'Low',effort_medium:'Medium',effort_high:'High',effort_xhigh:'Extra high',effort_max:'Maximum',
  speed_default:'Standard',speed_priority:'Fast',speed_ultrafast:'Ultrafast',
  noAvailableModels:'No models available',nautilusRuntime:'NautilusTrader runtime',noStrategyTargets:'No strategy targets configured.',
  reviewSchedule:'Daily review schedule',reviewDayHint:'Each review covers the previous calendar day in Shanghai time.',
  dataStorage:'Data storage',serviceConnection:'Service connection',
});
Object.assign(zh,{
  settingsModelsTab:'模型',settingsReviewsTab:'复盘',settingsDataTab:'数据与访问',
  modelProviders:'模型提供方',providerOn:'已连接',providerOff:'未连接',signInPending:'等待登录',
  effort_off:'关闭',effort_minimal:'最低',effort_low:'低',effort_medium:'中',effort_high:'高',effort_xhigh:'极高',effort_max:'最高',
  speed_default:'标准',speed_priority:'快速',speed_ultrafast:'极速',
  noAvailableModels:'暂无可用模型',nautilusRuntime:'NautilusTrader 运行环境',noStrategyTargets:'尚未配置策略目标实例。',
  reviewSchedule:'每日复盘计划',reviewDayHint:'每次复盘覆盖北京时间的上一个自然日。',
  dataStorage:'数据存储',serviceConnection:'服务连接',
});
export function duration(ms,locale){
  if(ms<1000)return new Intl.NumberFormat(locale,{style:'unit',unit:'millisecond',maximumFractionDigits:0}).format(ms);
  const seconds=Math.floor(ms/1000),minutes=Math.floor(seconds/60);
  return [Math.floor(minutes/60),String(minutes%60).padStart(2,'0'),String(seconds%60).padStart(2,'0')].join(':');
}

export function candidateTimingStages(activities){
  return ['queue','generation','preflightWait','preflight','review','repair','reviewRepair','factorScoring'].filter(stage=>
    activities.some(activity=>activity.stage===stage||Number.isFinite(activity.timingsMs?.[stage])));
}

export function providerAttempts(modelCalls){
  const calls=Object.entries(modelCalls||{});
  const attempts=calls.flatMap(([id,call])=>call.attempts.map(attempt=>({id,...attempt})));
  let failedMs,backoffMs;
  for(const attempt of attempts){
    if((attempt.status==='failed'||attempt.status==='interrupted')&&Number.isFinite(attempt.durationMs))
      failedMs=(failedMs??0)+attempt.durationMs;
    if(Number.isFinite(attempt.backoffMs))backoffMs=(backoffMs??0)+attempt.backoffMs;
  }
  return {callCount:calls.length,attempts,failedMs,backoffMs};
}

Object.assign(en,{
  workspace:'Workspace',overviewTitle:'Research overview',recentReports:'Recent reports',latestReport:'Open latest report',
  totalRuns:'Total runs',searchReports:'Search reports',allStatuses:'All statuses',createdUtc:'Created · UTC',
  noMatchingReports:'No matching reports',clearFilters:'Clear filters',startResearchHint:'Start a research run from the CLI to see its report here.',
  reportsUnavailable:'Could not load the research reports.',retry:'Try again',filteredCount:'Showing {shown} of {total}',
});
Object.assign(zh,{
  workspace:'工作区',overviewTitle:'研究总览',recentReports:'最近报告',latestReport:'打开最新报告',
  totalRuns:'研究总数',searchReports:'搜索报告',allStatuses:'全部状态',createdUtc:'创建时间 · UTC',
  noMatchingReports:'没有匹配的报告',clearFilters:'清除筛选',startResearchHint:'通过 CLI 启动研究后，即可在这里查看报告。',
  reportsUnavailable:'研究报告加载失败。',retry:'重试',filteredCount:'显示 {shown} / {total} 份',
});

export function candidateCoverage(c,locale){
  const labels=packs[locale], count=new Intl.NumberFormat(locale);
  const percent=new Intl.NumberFormat(locale,{style:'percent',maximumFractionDigits:2});
  const expected=Object.hasOwn(c,'outputMissingRate')&&Number.isFinite(c.abstained)?c.eligibleRows-c.abstained:c.eligibleRows;
  const rows=[];
  for(const [label,value,total] of [
    ['scoringRows',c.scoringRows],['inputUnavailable',c.inputUnavailable,c.scoringRows],['eligibleRows',c.eligibleRows,c.scoringRows],
    ['abstained',c.abstained,c.eligibleRows],['outputMissing',c.outputMissing,expected],['scoredRows',c.scoredRows],
    ['assetCount',c.instruments],['scoredSeries',c.series],['scoredSamples',c.samples],['irWindows',c.irWindows],
    ['testedPeriods',c.periods],['miPeriods',c.miPeriods],['independentBlocks',c.independentBlocks],
  ]){
    if(Number.isFinite(value))rows.push([labels[label],Number.isFinite(total)?count.format(value)+' / '+count.format(total):count.format(value)]);
  }
  for(const [label,value] of [['abstentionRate',c.abstentionRate],['outputMissingRate',c.outputMissingRate],['missingValues',c.missing]]){
    if(Number.isFinite(value))rows.push([labels[label],percent.format(value)]);
  }
  if(typeof c.sufficientSupport==='boolean')rows.push([labels.activeSupport,labels[c.sufficientSupport?'supportSufficient':'supportInsufficient']]);
  if([-1,0,1].includes(c.supportedDirection))rows.push([labels.supportedDirection,c.supportedDirection===0?
    labels.noDirectionMajority:signalDirection(c.supportedDirection,key=>labels[key])]);
  return rows;
}

export function signalDirection(direction,t){
  return direction===1?t('directDirection'):direction===-1?t('inverseDirection'):'—';
}

Object.assign(en,{
  aiReview:'AI performance review',reviewHistory:'Review history',comparisonSnapshots:'Compare with other snapshots (up to 7)',
  dailyReview:'Daily review',manualReview:'Manual review',dailySchedule:'Reviews the previous calendar day at {time} Shanghai time.',dailyDisabled:'Daily reviews are turned off.',
  reviewDay:'Trading date · Shanghai',nextDaily:'Next daily run · Shanghai',nextCheck:'Next check · Shanghai',lastDaily:'Last trading date checked',
  dailyStart:'Trading day starts · UTC',dailyEnd:'Trading day ends (exclusive) · UTC',makerFills:'Maker fills',takerFills:'Taker fills',
  dailyOpenCount:'Observed positions at day end',dailyOpenLong:'Observed longs at day end',dailyOpenShort:'Observed shorts at day end',
  dayCoverage:'Source coverage',dayCaptured:'A snapshot spans the trading day',dayPartial:'No single snapshot confirms the full trading day',
  daily_no_data:'No eligible snapshot for this day',daily_no_activity:'No activity for this day in the available snapshots',daily_model_unavailable:'Waiting for a configured model',daily_queued:'Submitted',daily_error:'Scheduler error',
  reviewObjective:'Review question (optional)',reviewPromptHint:'Leave blank to use the question from Performance review settings.',
  startReview:'Start AI review',reviewReadOnly:'Start a review on the local host or through the CLI.',
  review_diagnosing:'Diagnosing performance',review_deciding:'Evaluating adjustments',review_completed:'Review complete',review_failed:'Review failed',
  reviewInputs:'Reviewed snapshots',reviewDiagnosis:'Performance diagnosis',reviewDecisions:'Adjustment decisions',sourceRecords:'Source records',
  reviewUncertainty:'Uncertainty',reviewNextStep:'How to verify',decision_strategy:'Strategy',decision_portfolio:'Portfolio',decision_parameters:'Parameters',
  decision_keep:'Keep',decision_adjust:'Adjust',decision_insufficient:'Insufficient information',strategyParameters:'Recorded strategy parameters',
  ref_snapshot:'Snapshot',ref_currency:'Currency results',ref_window:'Comparison window',ref_fees:'Commissions',ref_position:'Position',ref_fill:'Fill',ref_parameter:'Parameter',
  importSnapshot:'Set up publish_daily_performance on the NautilusTrader node to send snapshots automatically, or import an existing snapshot with the CLI.',
  snapshotStart:'Snapshot coverage starts · UTC',
  ref_instrument:'Instrument activity',showAllInstruments:'Show all instruments',
  noCommonWindow:'The recorded event ranges do not share an observation window.',fillCount:'Fills',openCount:'Open positions',
  PERFORMANCE_REPORT_MISSING:'A selected performance snapshot is unavailable.',PERFORMANCE_REVIEW_FAILED:'The review could not finish.',
  winCount:'Winning closes',worstClose:'Lowest close P&L',medianClose:'Lower median close P&L',bestClose:'Highest close P&L',
  beforeWindow:'Cumulative P&L before window',atWindowEnd:'Cumulative P&L through window end',feeCount:'Commissions in snapshot',
  minFee:'Lowest commission',medianFee:'Lower median commission',maxFee:'Highest commission',windowStart:'Common window start · UTC',windowEnd:'Common window end · UTC',
  windowFeeCount:'Commissions in window',windowMedianFee:'Lower median commission in window',windowMaxFee:'Highest commission in window',openSnapshot:'Open source snapshot',
  REVIEW_ID_CONFLICT:'This review ID belongs to a different request.',WEB_READ_ONLY:'Open this page on the local host or use the CLI to start a review.'
});
Object.assign(zh,{
  aiReview:'AI 绩效复盘',reviewHistory:'历史复盘',comparisonSnapshots:'加入对照快照（最多 7 份）',
  dailyReview:'每日自动复盘',manualReview:'手动复盘',dailySchedule:'每天北京时间 {time} 复盘上一个自然日。',dailyDisabled:'每日自动复盘已关闭。',
  reviewDay:'交易日 · 北京时间',nextDaily:'下次每日复盘 · 北京时间',nextCheck:'下次检查 · 北京时间',lastDaily:'最近检查的交易日',
  dailyStart:'交易日开始 · UTC',dailyEnd:'交易日结束（不含）· UTC',makerFills:'挂单成交笔数',takerFills:'吃单成交笔数',
  dailyOpenCount:'观测到的日末持仓数',dailyOpenLong:'观测到的日末多头持仓数',dailyOpenShort:'观测到的日末空头持仓数',
  dayCoverage:'快照覆盖范围',dayCaptured:'有快照覆盖整个交易日',dayPartial:'现有快照未能确认完整交易日',
  daily_no_data:'缺少当日可用快照',daily_no_activity:'现有快照中没有当日交易活动',daily_model_unavailable:'等待配置可用模型',daily_queued:'已提交',daily_error:'调度出错',
  reviewObjective:'复盘问题（可选）',reviewPromptHint:'留空使用绩效复盘设置中的默认问题。',
  startReview:'开始 AI 复盘',reviewReadOnly:'可从本机页面或 CLI 发起复盘。',
  review_diagnosing:'正在诊断绩效',review_deciding:'正在评估调整方案',review_completed:'复盘完成',review_failed:'复盘失败',
  reviewInputs:'参与复盘的快照',reviewDiagnosis:'绩效诊断',reviewDecisions:'调整判断',sourceRecords:'原始记录',
  reviewUncertainty:'不确定性',reviewNextStep:'如何验证',decision_strategy:'策略',decision_portfolio:'组合',decision_parameters:'参数',
  decision_keep:'维持',decision_adjust:'建议调整',decision_insufficient:'信息不足',strategyParameters:'已记录的策略参数',
  ref_snapshot:'快照',ref_currency:'币种绩效',ref_window:'对照区间',ref_fees:'手续费',ref_position:'仓位',ref_fill:'成交',ref_parameter:'参数',
  importSnapshot:'在 NautilusTrader 节点接入 publish_daily_performance，即可自动上报快照。也可以用 CLI 导入已有快照。',
  snapshotStart:'快照采集起点 · UTC',
  ref_instrument:'标的交易活动',showAllInstruments:'查看全部标的',
  noCommonWindow:'所选快照没有共同的可观察事件区间。',fillCount:'成交笔数',openCount:'未平仓笔数',
  PERFORMANCE_REPORT_MISSING:'找不到本次复盘所选的快照。',PERFORMANCE_REVIEW_FAILED:'本次复盘未能完成。',
  winCount:'盈利平仓笔数',worstClose:'最低单笔平仓盈亏',medianClose:'单笔平仓盈亏下中位数',bestClose:'最高单笔平仓盈亏',
  beforeWindow:'区间开始前累计盈亏',atWindowEnd:'截至区间结束累计盈亏',feeCount:'快照内手续费笔数',
  minFee:'单笔最低手续费',medianFee:'单笔手续费下中位数',maxFee:'单笔最高手续费',windowStart:'共同比较起点 · UTC',windowEnd:'共同比较终点 · UTC',
  windowFeeCount:'区间内手续费笔数',windowMedianFee:'区间单笔手续费下中位数',windowMaxFee:'区间单笔最高手续费',openSnapshot:'查看来源快照',
  REVIEW_ID_CONFLICT:'此复盘编号已被另一项请求使用。',WEB_READ_ONLY:'请从本机页面或 CLI 发起复盘。'
});

Object.assign(en,{
  performance:'Performance',performanceTitle:'Performance & trade review',paperTrading:'Paper',liveTrading:'Live',
  tradingSession:'Report snapshot',refreshReports:'Refresh',noPaperReports:'No paper trading snapshots imported yet',noLiveReports:'No live trading snapshots imported yet',
  tradingStrategy:'Strategy',account:'Account',snapshotTime:'Snapshot time · UTC',nodeSession:'Node session',
  closedPerformance:'Closed-position performance',realizedNetPnl:'Closed-position P&L',realizedDrawdown:'Max realized drawdown',closedCount:'Closed positions',
  winRate:'Win rate',profitFactor:'Profit factor',fillFees:'Fill commissions',closedCurve:'Cumulative closed-position P&L',cumulativePnl:'Cumulative P&L',
  noClosedHistory:'No closed positions in this currency.',noCurrencyReport:'This snapshot has no per-currency results.',
  positionReview:'Position review',positionId:'Position ID',instrument:'Instrument',positionSide:'Position side',openedTime:'Opened · UTC',closedTime:'Closed · UTC',
  openQuantity:'Current quantity',peakQuantity:'Peak quantity',positionPnl:'Realized P&L',openPosition:'Open',fillsForPosition:'View fills for position',noPositions:'No positions in this snapshot.',
  executionReview:'Fill history',fillTime:'Filled · UTC',tradeSide:'Side',fillQuantity:'Fill quantity',fillPrice:'Fill price',currency:'Currency',
  commission:'Commission',liquidity:'Liquidity',orderId:'Order ID',tradeId:'Trade ID',noFills:'No matching fills in this snapshot.',allFills:'Show all fills',
  accountBalances:'Account balances · all strategies',totalBalance:'Total',freeBalance:'Free',lockedBalance:'Locked',noBalances:'No account balances in this snapshot.',
  newerRows:'Newer',olderRows:'Older',BUY:'Buy',SELL:'Sell',LONG:'Long',SHORT:'Short',FLAT:'Flat',MAKER:'Maker',TAKER:'Taker',NO_LIQUIDITY_SIDE:'Unspecified'
});
Object.assign(zh,{
  performance:'绩效复盘',performanceTitle:'绩效与交易复盘',paperTrading:'模拟盘',liveTrading:'实盘',
  tradingSession:'报告快照',refreshReports:'刷新',noPaperReports:'尚未导入模拟盘报告',noLiveReports:'尚未导入实盘报告',
  tradingStrategy:'策略',account:'账户',snapshotTime:'快照时间 · UTC',nodeSession:'节点会话',
  closedPerformance:'平仓绩效',realizedNetPnl:'已平仓盈亏',realizedDrawdown:'最大已实现回撤',closedCount:'已平仓笔数',
  winRate:'胜率',profitFactor:'毛利／毛损',fillFees:'成交手续费',closedCurve:'累计已平仓盈亏',cumulativePnl:'累计盈亏',
  noClosedHistory:'该币种暂无已平仓记录。',noCurrencyReport:'本次快照暂无分币种绩效。',
  positionReview:'持仓复盘',positionId:'仓位编号',instrument:'标的',positionSide:'仓位方向',openedTime:'开仓时间 · UTC',closedTime:'平仓时间 · UTC',
  openQuantity:'当前数量',peakQuantity:'峰值数量',positionPnl:'已实现盈亏',openPosition:'持仓中',fillsForPosition:'查看该仓位的成交',noPositions:'本次快照暂无持仓记录。',
  executionReview:'逐笔成交',fillTime:'成交时间 · UTC',tradeSide:'方向',fillQuantity:'成交数量',fillPrice:'成交价',currency:'币种',
  commission:'手续费',liquidity:'流动性',orderId:'订单编号',tradeId:'成交编号',noFills:'本次快照暂无匹配的成交。',allFills:'查看全部成交',
  accountBalances:'账户余额（所有策略）',totalBalance:'总余额',freeBalance:'可用',lockedBalance:'锁定',noBalances:'本次快照暂无账户余额。',
  newerRows:'较新',olderRows:'较早',BUY:'买入',SELL:'卖出',LONG:'多头',SHORT:'空头',FLAT:'已平仓',MAKER:'挂单',TAKER:'吃单',NO_LIQUIDITY_SIDE:'未指定'
});

Object.assign(en,{
  leadPlan:'Lead research plan',leadBrief:'Lead brief',leadSession:'Lead session',minerSession:'Miner session',reviewerSession:'Reviewer session',
  researchSession:'Research session',coderSession:'Coder session',
  revision:'Revision',parentRevisions:'Parent revisions',discoveryScores:'Discovery scores',discoveryEnd:'Discovery end (exclusive) · UTC',walkForward:'Recorded walk-forward results',plannedFolds:'Originally planned folds',
  fold:'Fold',trainStart:'Training start · UTC',testStart:'Test start · UTC',testEnd:'Test end (exclusive) · UTC',selectedFactor:'Selected factor',trainScores:'Training scores',outOfSample:'Out-of-sample results',
  scoredFolds:'Scored folds',meanTestScores:'Mean out-of-sample scores',noTrainingScores:'No candidate had complete training scores.',noDiscoveryElites:'No elites from discovery.',
  partialTestScores:'Partial metrics (excluded from the mean)',
  WALK_FORWARD_WINDOWS_MISSING:'Data preparation did not return the requested walk-forward windows.',WALK_FORWARD_EVALUATION_FAILED:'Walk-forward evaluation failed.',
  observedTimestamps:'Distinct timestamps',catalogQuery:'Nautilus catalog query',instrumentField:'Instrument field',targetField:'Forward-return field',labelRows:'Rows with forward returns',featureColumns:'Feature columns',
  activeCandidates:'Active candidates',timing_queue:'Candidate queue wait',timing_generation:'Draft generation',timing_preflightWait:'Waiting for preflight resources',timing_preflight:'Local checks',timing_review:'Review',timing_repair:'Repair',timing_reviewRepair:'Review and repair',timing_factorScoring:'Local factor scoring',replayTime:'Nautilus replay time',
  generationWall:'Generation wall time',leadPlanning:'Lead planning',promotion:'Promotion review',promotionSession:'Promotion reviewer session',
  promotion_confirmed:'Promotion confirmed',promotion_rejected:'Promotion rejected',promotion_unconfirmed:'Promotion unconfirmed',
  PROMOTION_UNCONFIRMED:'The promotion review could not complete.',PROMOTION_INTERRUPTED:'The promotion review was interrupted.',
  modelCalls:'Model calls',providerAttempts:'Provider attempts',modelRequest:'Model request',attemptNumber:'Attempt',attemptDuration:'Attempt duration',
  firstResponse:'Time to first response event',retryBackoff:'Scheduled Pi retry backoff',retryGap:'Observed transport retry gap',
  failedAttemptTime:'Measured time in failed or interrupted attempts',totalBackoff:'Total scheduled Pi retry backoff',
  attempt_running:'In progress',attempt_succeeded:'Succeeded',attempt_failed:'Failed',attempt_interrupted:'Interrupted',
  attempt_overload:'Provider overloaded',attempt_stream_interrupted:'Stream interrupted',attempt_provider_error:'Provider error',
  scoringRows:'Rows assessed for coverage',inputUnavailable:'Required input unavailable',eligibleRows:'Rows with eligible input',
  abstained:'Intentional abstentions on eligible input',outputMissing:'Missing output on eligible input',scoredRows:'Usable factor/return pairs',
  abstentionRate:'Share of eligible rows abstained',outputMissingRate:'Missing share of expected outputs',independentBlocks:'Independent time blocks',
  activeSupport:'Active sample support',supportSufficient:'Sufficient',supportInsufficient:'Insufficient',
  supportedDirection:'Direction supported across time blocks',noDirectionMajority:'No majority',discoveryRows:'Discovery observations',
  MISSING_DISCOVERY_DIRECTION:'No direction recorded on discovery',
  EVALUATOR_TIMEOUT:'Evaluator deadline exceeded',EVALUATOR_RESOURCE:'Evaluator resources exhausted',UNSUPPORTED_FACTOR:'Unsupported factor operation',
  INSUFFICIENT_INPUT_COVERAGE:'Insufficient input for the hypothesis',INSUFFICIENT_SIGNAL_COVERAGE:'Too few signals after abstention',
  evaluationMode:'Evaluation mode',time_series:'Within-instrument time series',cross_sectional:'Cross-instrument ranking',decisionIntervalSeconds:'Decision interval · seconds',maxQuoteAgeSeconds:'Maximum quote age · seconds',quoteRows:'Source quotes',decisionRows:'Decision rows',decisionLabelRows:'Decision rows with forward quote returns',INSUFFICIENT_TIME_SERIES:'Insufficient time-series observations',scoredSeries:'Scored series',scoredSamples:'Scored observations',irWindows:'ICIR windows',
  NO_RESEARCH_OBSERVATIONS:'The catalog query returned no observations.',
  NO_RESEARCH_LABELS:'No forward returns were available for this evaluation. Check the selected period, prediction horizon and data coverage.',
  skip:'Skip to content',overview:'Overview',research:'Research',reports:'Research reports',report:'Research report',loading:'Loading',noReports:'No research reports yet',noGenerations:'No completed generations yet',noScores:'No score',activeRuns:'Active runs',created:'Created',direction:'Research direction',researchParameters:'Research parameters',generationProgress:'Generation progress',retainedParents:'Retained parents',chartData:'Chart data',qualifiedThreshold:'Qualification threshold',eliteThreshold:'Elite threshold',minScore:'Min',maxScore:'Max',scores:'Factor scores',feedback:'Generation feedback',hypothesis:'Hypothesis',formula:'Formula',testedPeriods:'Tested periods',miPeriods:'MI periods',missingValues:'Overall missing rate',researchRole:'Research role',stage:'Stage',reason:'Reason',passed:'Passed',evaluated:'Evaluated',endExclusive:'Requested end (exclusive)',sourceBars:'Source bars',firstObservation:'First observation',lastObservation:'Last observation',runStopReason:'Stop reason',runId:'Run ID',orders:'Orders',positions:'Positions',simulatedEvents:'Simulated events',pnl:'Profit and loss statistics',returns:'Return statistics',statistic:'Statistic',value:'Value',sourceFactors:'Source factors',deploymentReceipts:'Deployment receipts',instance:'Instance',defaultModel:'Default model',metric_ic:'IC',metric_rank_ic:'Rank IC',metric_icir:'ICIR',metric_rank_icir:'Rank ICIR',metric_mi:'Mutual information',
});
Object.assign(zh,{
  leadPlan:'Lead 研究计划',leadBrief:'Lead 研究指令',leadSession:'Lead 会话',minerSession:'Miner 会话',reviewerSession:'Reviewer 会话',
  researchSession:'Research 会话',coderSession:'Coder 会话',
  revision:'修订',parentRevisions:'父修订',discoveryScores:'发现期评分',discoveryEnd:'发现期终点（不含）· UTC',walkForward:'历史滚动前推验证结果',plannedFolds:'原计划折数',
  fold:'折次',trainStart:'训练起点 · UTC',testStart:'测试起点 · UTC',testEnd:'测试终点（不含）· UTC',selectedFactor:'入选因子',trainScores:'训练评分',outOfSample:'样本外结果',
  scoredFolds:'已评分折数',meanTestScores:'样本外平均分',noTrainingScores:'本折没有训练指标完整的候选。',noDiscoveryElites:'发现期没有精英因子。',
  partialTestScores:'仅部分指标可计算，本折未计入均值',
  WALK_FORWARD_WINDOWS_MISSING:'数据准备阶段未能生成请求的滚动验证窗口。',WALK_FORWARD_EVALUATION_FAILED:'滚动验证执行失败。',
  observedTimestamps:'不同时间戳数',catalogQuery:'Nautilus 数据查询',instrumentField:'标的字段',targetField:'计算未来收益的字段',labelRows:'可计算未来收益的行数',featureColumns:'特征列',
  activeCandidates:'运行中的候选',timing_queue:'候选排队等待',timing_generation:'草稿生成',timing_preflightWait:'等预检资源',timing_preflight:'本地预检',timing_review:'评审',timing_repair:'修复',timing_reviewRepair:'评审与修复',timing_factorScoring:'本地因子评分',replayTime:'Nautilus 回放耗时',
  generationWall:'整代耗时',leadPlanning:'Lead 规划耗时',promotion:'晋级复核',promotionSession:'晋级复核会话',
  promotion_confirmed:'晋级通过',promotion_rejected:'晋级未通过',promotion_unconfirmed:'晋级未确认',
  PROMOTION_UNCONFIRMED:'未能完成晋级复核。',PROMOTION_INTERRUPTED:'晋级复核中断。',
  modelCalls:'模型调用数',providerAttempts:'模型请求尝试明细',modelRequest:'模型请求',attemptNumber:'尝试序号',attemptDuration:'本次尝试耗时',
  firstResponse:'至首个响应事件',retryBackoff:'Pi 计划的重试等待',retryGap:'传输层重试间隔',
  failedAttemptTime:'已测得的失败或中断尝试总耗时',totalBackoff:'Pi 计划的累计重试等待',
  attempt_running:'进行中',attempt_succeeded:'成功',attempt_failed:'失败',attempt_interrupted:'中断',
  attempt_overload:'服务方过载',attempt_stream_interrupted:'响应流中断',attempt_provider_error:'服务方错误',
  scoringRows:'计算覆盖率的总行数',inputUnavailable:'所需输入不足的行数',eligibleRows:'输入满足条件的行数',
  abstained:'输入满足条件时主动弃权的行数',outputMissing:'输入满足条件时输出缺失的行数',scoredRows:'有效因子与收益配对数',
  abstentionRate:'合格输入中的主动弃权率',outputMissingRate:'应输出行中的缺失率',independentBlocks:'独立时间段数',
  activeSupport:'有效信号样本量与分布',supportSufficient:'充足',supportInsufficient:'不足',
  supportedDirection:'独立时段支持的方向',noDirectionMajority:'无多数方向',discoveryRows:'发现期观测行数',
  MISSING_DISCOVERY_DIRECTION:'发现期未记录因子方向',
  EVALUATOR_TIMEOUT:'评估器超时',EVALUATOR_RESOURCE:'评估器资源不足',UNSUPPORTED_FACTOR:'不支持的因子运算',
  INSUFFICIENT_INPUT_COVERAGE:'满足假设所需输入的行数不足',INSUFFICIENT_SIGNAL_COVERAGE:'主动弃权后的信号数不足',
  evaluationMode:'评分方式',time_series:'标的自身时间序列',cross_sectional:'跨标的排名',decisionIntervalSeconds:'决策间隔 · 秒',maxQuoteAgeSeconds:'报价最长有效时间 · 秒',quoteRows:'原始报价条数',decisionRows:'决策行数',decisionLabelRows:'有远期报价收益的决策行数',INSUFFICIENT_TIME_SERIES:'可用时序样本不足',scoredSeries:'参与评分的序列数',scoredSamples:'参与评分的观测数',irWindows:'ICIR 分段数',
  NO_RESEARCH_OBSERVATIONS:'目录查询未返回任何记录。',
  NO_RESEARCH_LABELS:'本次评分没有可用的未来收益。请核对查询时段、预测窗口和数据覆盖。',
  skip:'跳至内容',overview:'总览',research:'研究',reports:'研究报告',report:'研究报告',loading:'加载中',noReports:'暂无研究报告',noGenerations:'暂无已完成代次',noScores:'暂无评分',activeRuns:'进行中',created:'创建日期',direction:'研究方向',researchParameters:'研究参数',generationProgress:'代次进展',retainedParents:'保留亲代',chartData:'图表数据',qualifiedThreshold:'合格阈值',eliteThreshold:'精英阈值',minScore:'最低',maxScore:'最高',scores:'因子评分',feedback:'本代反馈',hypothesis:'假设',formula:'公式',testedPeriods:'评估期数',miPeriods:'互信息期数',missingValues:'总缺失率',researchRole:'研究视角',stage:'阶段',reason:'原因',passed:'通过',evaluated:'已评估',endExclusive:'请求终点（不含）',sourceBars:'K 线规格',firstObservation:'首条记录时间',lastObservation:'末条记录时间',runStopReason:'结束原因',runId:'运行编号',orders:'订单数',positions:'仓位数',simulatedEvents:'模拟事件数',pnl:'盈亏统计',returns:'收益统计',statistic:'统计项',value:'数值',sourceFactors:'来源因子',deploymentReceipts:'部署回执',instance:'实例',defaultModel:'默认模型',metric_ic:'IC',metric_rank_ic:'秩 IC',metric_icir:'ICIR',metric_rank_icir:'秩 ICIR',metric_mi:'互信息',
});

Object.assign(en,{
  factorAnalysis:'Factor analysis',foldAnalysis:'Walk-forward',reportSections:'Report sections',
  plannedFoldWindows:'Planned training and test windows',noRecordedFolds:'No fold results were recorded.',
  inspectGeneration:'Select a generation to inspect its factors.',backToCandidates:'Back to candidates',
});
Object.assign(zh,{
  factorAnalysis:'因子分析',foldAnalysis:'滚动验证',reportSections:'报告章节',
  plannedFoldWindows:'原计划训练和测试窗口',noRecordedFolds:'此报告未记录滚动验证结果。',
  inspectGeneration:'选择代次以查看候选因子。',backToCandidates:'返回候选列表',
});

Object.assign(en,{
  factorBenchmarks:'Factor benchmarks',factorSources:'Factor sources',
  skippedFactors:'Skipped factors and sources',noFactorSources:'No factor sources were found for this run.',researchLeads:'Inspiration-only sources',
  publicSearches:'Public web searches',initialSearch:'Initial search',followupSearch:'Follow-up search',searchQuery:'Search query',
  evidenceGap:'Reason for follow-up',sourcesFound:'Sources found',sourceLinks:'Sources returned',
  sourceCitation:'Citation',sourceFit:'Relevance to this run',sourceMechanism:'Published mechanism',sourceInputs:'Inputs in the source',
  arxivSubmitted:'First submitted to arXiv',publicationDate:'Publication date',
  originalMarket:'Original market',originalHorizon:'Original prediction horizon',
  factorId:'Factor ID',factorSource:'Source type',sourceLocation:'Source location',sourceReference:'Original reference',codeHash:'Code SHA-256',
  sourceKind_run:'Prior run',sourceKind_local:'Local library',sourceKind_public:'Public source',
  sourceSkip_unavailable:'Unavailable',sourceSkip_inspiration:'Research inspiration',sourceSkip_incompatible:'Incompatible inputs or mode',sourceSkip_lower_rank:'Lower relevance',
  unchangedParent:'Unchanged parent',derivedFactor:'Derived factor',factorChange:'Change to the parent',changeRationale:'Reason for the change',
  improvementEvidence:'Improvement evidence',derivative_supported:'Supported on held-out data',derivative_unsupported:'Unsupported',derivative_unconfirmed:'Unconfirmed',
  benchmarkEvidence:'Benchmark results',phase_discovery:'Discovery',phase_confirmation:'Held-out confirmation',
  confirmationShortlist:'Revisions selected for confirmation',emptyShortlist:'No discovery revision qualified for confirmation.',
  factorDirection:'Discovery direction',directDirection:'Direct (+1)',inverseDirection:'Inverse (−1)',rawScore:'Raw score',orientedScore:'Oriented score',
  confirmation_passed:'Passed',confirmation_failed:'Failed',confirmation_unconfirmed:'Unconfirmed',allBenchmarkComparisons:'All compatible baselines and controls',
  windowStart:'Window start · UTC',windowEnd:'Window end (exclusive) · UTC',standaloneResults:'Standalone coverage and scores',
  factorRole:'Role',factorRole_candidate:'Candidate',factorRole_derivative:'Derivative',factorRole_baseline:'Unchanged baseline',factorRole_control:'Simple control',
  selectedBaselines:'Executable baselines',factorRole_adapted:'Adapted baseline',adaptedParent:'Adapted parent',benchmarkParent:'Benchmark parent',factorRole_offspring:'Multi-parent offspring',
  commonSupportResults:'Comparisons on shared observations',referenceScore:'Reference',scoreDifference:'Candidate − reference',
  comparison_better:'Higher score on shared observations',comparison_no_gain:'No measured gain',comparison_recycled:'Recycled signal',comparison_unavailable:'Unavailable',
  pairedRows:'Rows with output for every factor',factorIds:'Factors on shared observations',primaryMetric:'Primary metric',minimumGain:'Minimum measured gain',
  sourceEndNs:'Source research end (exclusive) · ns',EVALUATION_MODE_MISMATCH:'The scoring mode differs from the original.',
  BASELINE_UNAVAILABLE:'The original baseline is unavailable.',COMPARISON_UNAVAILABLE:'The evaluator does not provide a comparison.',COMPARISON_FAILED:'The comparison failed.',
});
Object.assign(zh,{
  factorBenchmarks:'因子基准比较',factorSources:'因子来源',
  skippedFactors:'跳过的因子和来源',noFactorSources:'本次运行未找到因子来源。',researchLeads:'仅供参考的研究来源',
  publicSearches:'公开网络检索',initialSearch:'初次检索',followupSearch:'补充检索',searchQuery:'检索词',
  evidenceGap:'补充检索原因',sourcesFound:'找到的来源数',sourceLinks:'检索返回的来源',
  sourceCitation:'文献或版本引用',sourceFit:'与本次研究的关联',sourceMechanism:'来源描述的机制',sourceInputs:'来源所需输入',
  arxivSubmitted:'arXiv 首次提交日期',publicationDate:'发表日期',
  originalMarket:'原始市场',originalHorizon:'原始预测期限',
  factorId:'因子 ID',factorSource:'来源类型',sourceLocation:'来源位置',sourceReference:'原始出处',codeHash:'代码 SHA-256',
  sourceKind_run:'历史运行',sourceKind_local:'本地因子库',sourceKind_public:'公开来源',
  sourceSkip_unavailable:'来源不可用',sourceSkip_inspiration:'仅供研究参考',sourceSkip_incompatible:'输入或评分方式不兼容',sourceSkip_lower_rank:'相关性较低',
  unchangedParent:'原始亲代',derivedFactor:'衍生因子',factorChange:'对亲代的修改',changeRationale:'修改原因',
  improvementEvidence:'改进证据',derivative_supported:'留出样本支持改进',derivative_unsupported:'证据不支持改进',derivative_unconfirmed:'尚未确认',
  benchmarkEvidence:'基准比较结果',phase_discovery:'发现期',phase_confirmation:'留出样本确认期',
  confirmationShortlist:'发现期选入确认的版本',emptyShortlist:'本次发现期没有符合确认条件的版本。',
  factorDirection:'发现期确定的方向',directDirection:'正向（+1）',inverseDirection:'反向（−1）',rawScore:'原始评分',orientedScore:'定向后评分',
  confirmation_passed:'通过',confirmation_failed:'未通过',confirmation_unconfirmed:'未能确认',allBenchmarkComparisons:'所有兼容的基准因子和对照',
  windowStart:'窗口起点 · UTC',windowEnd:'窗口终点（不含）· UTC',standaloneResults:'各因子的独立覆盖和评分',
  factorRole:'因子角色',factorRole_candidate:'候选因子',factorRole_derivative:'衍生因子',factorRole_baseline:'原始基准',factorRole_control:'简单对照',
  selectedBaselines:'可执行基准因子',factorRole_adapted:'适配后的基准',adaptedParent:'适配后的亲代',benchmarkParent:'基准亲代',factorRole_offspring:'多亲代衍生因子',
  commonSupportResults:'共同观测上的比较',referenceScore:'参照因子',scoreDifference:'候选减参照',
  comparison_better:'共同观测上的评分更高',comparison_no_gain:'未观察到增益',comparison_recycled:'重复信号',comparison_unavailable:'无法比较',
  pairedRows:'各因子均有输出的行数',factorIds:'共同观测上的因子',primaryMetric:'主要指标',minimumGain:'最小增益',
  sourceEndNs:'来源研究的终点（不含）· 纳秒',EVALUATION_MODE_MISMATCH:'评分方式与原始定义不同。',
  BASELINE_UNAVAILABLE:'原始基准不可用。',COMPARISON_UNAVAILABLE:'此评估器未提供比较结果。',COMPARISON_FAILED:'比较失败。',
});

Object.assign(en,{
  library:'Factor Library',backToLibrary:'All revisions',refreshLibrary:'Refresh library',searchFactors:'Search factor revisions',
  factorOrigin:'Origin',allOrigins:'All origins',localFactor:'Local',publicFactor:'Public',factorValidation:'Validation',
  allValidations:'All validation states',parentEligible:'Eligible parent',parentEvaluated:'Evaluated only',factorDraft:'Draft',
  noLibraryFactors:'No saved factor revisions',noMatchingFactors:'No matching revisions',revisionUnavailable:'Revision unavailable',
  libraryUnavailable:'Could not load the factor library',openLibraryRevision:'View library revision',libraryId:'Library revision ID',
  sourceRun:'Source run',publicSource:'Public source',sourceVersion:'Pinned version',factorRevisions:'Versions of this factor',
  noRecordedParents:'No parent revisions recorded.',requiredInputs:'Required inputs',inputFields:'Fields',minHistory:'Minimum observations',
  windowSeconds:'History window · seconds',maxAgeSeconds:'Maximum age · seconds',noRecordedInputs:'Input requirements were not recorded.',
  noDeclaredInputs:'No additional input requirements declared.',dataSource:'Data source',
  catalogIdentifiers:'Instruments or bar types',catalogIdentifierCount:'Instrument or bar type count',catalogFiles:'Catalog files',
  catalogType_Bar:'NautilusTrader · Candlesticks',catalogType_TradeTick:'NautilusTrader · Trades',catalogType_QuoteTick:'NautilusTrader · Quotes',
  catalogType_OrderBookDelta:'NautilusTrader · Order book updates',catalogType_OrderBookDeltas:'NautilusTrader · Order book updates',
  catalogType_OrderBookDepth10:'NautilusTrader · Order book snapshots',catalogType_FundingRateUpdate:'NautilusTrader · Funding rates',discoveryWindow:'Discovery window · Unix nanoseconds',
  recordedEvaluation:'Recorded evaluation',noRecordedEvaluation:'No evaluation recorded for this revision.',evaluationRun:'Evaluation run',
  evaluationScope:'Evaluation scope',selectedParents:'Selected parent revisions',useAsParent:'Use as parent',removeParent:'Remove from selection',
  useParentsHint:'Add this argument to alphazonai runs start. The planner checks the selected revisions against the new run’s data.',
  copyArgument:'Copy argument',argumentCopied:'Argument copied',copySelectedText:'Use your copy shortcut to copy the selected argument.',
  parentLimit:'A run accepts up to 32 parent revisions.',libraryParents:'Library parent selection',skippedParents:'Skipped',
  requestedParents:'Requested revisions',selectionDecision:'Selection result',previousPage:'Previous page',nextPage:'Next page',
  'Revision is unavailable.':'Revision is unavailable.',
  'No distinct second parent supports the same evaluation mode. Used mutation.':'No distinct second parent supports the same evaluation mode. Used mutation.',
});
Object.assign(zh,{
  library:'因子库',backToLibrary:'全部修订',refreshLibrary:'刷新因子库',searchFactors:'搜索因子修订',
  factorOrigin:'来源',allOrigins:'全部来源',localFactor:'本地',publicFactor:'公开',factorValidation:'验证状态',
  allValidations:'全部验证状态',parentEligible:'可作亲代',parentEvaluated:'仅已评分',factorDraft:'草稿',
  noLibraryFactors:'暂无已保存的因子修订',noMatchingFactors:'没有匹配的修订',revisionUnavailable:'该修订不可用',
  libraryUnavailable:'因子库加载失败',openLibraryRevision:'查看因子库修订',libraryId:'因子库修订 ID',
  sourceRun:'来源运行',publicSource:'公开来源',sourceVersion:'固定来源版本',factorRevisions:'此因子的历次修订',
  noRecordedParents:'没有记录父修订。',requiredInputs:'所需输入',inputFields:'字段',minHistory:'最少历史观测数',
  windowSeconds:'历史窗口 · 秒',maxAgeSeconds:'最长有效时间 · 秒',noRecordedInputs:'未记录输入要求。',
  noDeclaredInputs:'未声明额外输入要求。',dataSource:'数据来源',
  catalogIdentifiers:'标的或 K 线类型',catalogIdentifierCount:'标的或 K 线类型数',catalogFiles:'数据文件',
  catalogType_Bar:'NautilusTrader · K 线',catalogType_TradeTick:'NautilusTrader · 逐笔成交',catalogType_QuoteTick:'NautilusTrader · 买卖报价',
  catalogType_OrderBookDelta:'NautilusTrader · 盘口更新',catalogType_OrderBookDeltas:'NautilusTrader · 盘口更新',
  catalogType_OrderBookDepth10:'NautilusTrader · 盘口快照',catalogType_FundingRateUpdate:'NautilusTrader · 资金费率',discoveryWindow:'发现期窗口 · Unix 纳秒',
  recordedEvaluation:'已记录的评估',noRecordedEvaluation:'此修订尚无评估记录。',evaluationRun:'评估运行',
  evaluationScope:'评估范围',selectedParents:'已选亲代修订',useAsParent:'选作亲代',removeParent:'移出选择',
  useParentsHint:'启动研究时，将此参数加入 alphazonai runs start 命令。规划器会检查所选修订能否用于新运行的数据。',
  copyArgument:'复制参数',argumentCopied:'已复制参数',copySelectedText:'请使用复制快捷键复制已选中的参数。',
  parentLimit:'一次运行最多接受 32 个亲代修订。',libraryParents:'因子库亲代选择',skippedParents:'已跳过',
  requestedParents:'指定的修订',selectionDecision:'选择结果',previousPage:'上一页',nextPage:'下一页',
  'Revision is unavailable.':'该修订不可用。',
  'No distinct second parent supports the same evaluation mode. Used mutation.':'没有支持相同评分方式的第二个亲代，已改用变异。',
});
Object.assign(en,{
  pairedTitle:'Paired replay diagnostics',pairedIntro:'Enter the separate local diagnostic token to check the configured pair. This shows native order activity, not performance or data coverage.',
  pairedToken:'Local diagnostic token',pairedCheck:'Check status',pairedStart:'Run sealed pair',pairedCancel:'Stop waiting',pairedClear:'Clear',
  pairedIdle:'No diagnostic requested.',pairedNotStarted:'The sealed pair is ready to run.',pairedPending:'Replay pending or interrupted. Check status for an update.',
  pairedFailed:'Replay failed. No pair result was published.',pairedCompleted:'Both native replays completed.',pairedUnresolved:'Terminal state unresolved',
  pairedUnavailable:'Local paired diagnostics are unavailable.',pairedAuth:'Token not accepted.',pairedWaitCanceled:'Stopped waiting and cleared the token. A submitted run may continue.',
  pairedCandidate:'Candidate',pairedControl:'Control',pairedNoFills:'Completed with no fills',pairedWithFills:'Completed with fills',
  pairedFillEvents:'Fill events',pairedOpenPositions:'Open positions',
  portfolios:'Portfolios',portfoliosTitle:'Strategy portfolios',portfoliosUnavailable:'Could not load strategy portfolios.',
  portfolioScope:'Browse individual backtests by research run. This view does not combine strategies or share capital across them.',
  portfolioLibrary:'Strategy directory',portfolioGroupBy:'Grouped by research',portfolioChoose:'Select a strategy',
  portfolioGroupCounts:'Strategies {total} · Backtests {tested}',
  portfolioEmpty:'No strategies yet',portfolioEmptyHint:'Use the CLI to build strategies from completed research, then view their NautilusTrader backtests here.',
  portfolioBrowseResearch:'Browse research reports',portfolioMissing:'This strategy selection is unavailable',portfolioAll:'All strategy portfolios',
  portfolioBacktest:'Strategy backtest',portfolioNoResult:'No backtest result recorded',portfolioPnl:'Total P&L',portfolioReturn:'Total return',
  portfolioOutcomes:'Results by currency',portfolioExecution:'Backtest activity',portfolioWindow:'Backtest window · UTC',portfolioEndExclusive:'End date excluded',
  portfolioSharpe:'Sharpe ratio (252 days)',portfolioDrawdown:'Max drawdown',portfolioDetails:'Backtest details',
  portfolioNoCurrency:'No currency statistics were recorded.',
});
Object.assign(zh,{
  pairedTitle:'配对回放诊断',pairedIntro:'输入独立的本地诊断令牌，查看已配置的组合。这里只显示原生订单活动，不评估收益或数据覆盖。',
  pairedToken:'本地诊断令牌',pairedCheck:'查看状态',pairedStart:'运行已封存的配对',pairedCancel:'停止等待',pairedClear:'清除',
  pairedIdle:'尚未请求诊断。',pairedNotStarted:'已封存的配对可以运行。',pairedPending:'回放正在等待处理或已中断，请查看状态。',
  pairedFailed:'回放失败，未发布配对结果。',pairedCompleted:'两组原生回放均已完成。',pairedUnresolved:'终态未确认',
  pairedUnavailable:'本地配对诊断不可用。',pairedAuth:'令牌未通过验证。',pairedWaitCanceled:'已停止等待并清除令牌；已提交的任务仍可能继续运行。',
  pairedCandidate:'候选组',pairedControl:'对照组',pairedNoFills:'回放完成，未成交',pairedWithFills:'回放完成，有成交',
  pairedFillEvents:'成交事件',pairedOpenPositions:'未平仓仓位',
  portfolios:'策略组合',portfoliosTitle:'策略组合',portfoliosUnavailable:'策略组合加载失败。',
  portfolioScope:'这里按研究报告展示各策略的独立回测，不合并策略或共用资金。',
  portfolioLibrary:'策略目录',portfolioGroupBy:'按来源研究分组',portfolioChoose:'选择策略',
  portfolioGroupCounts:'策略 {total} · 已回测 {tested}',
  portfolioEmpty:'暂无策略组合',portfolioEmptyHint:'用 CLI 为已完成的研究生成策略后，即可在这里查看各策略的 NautilusTrader 回测。',
  portfolioBrowseResearch:'查看研究报告',portfolioMissing:'找不到所选的策略记录',portfolioAll:'全部策略组合',
  portfolioBacktest:'策略回测',portfolioNoResult:'暂无回测结果',portfolioPnl:'总盈亏',portfolioReturn:'总收益率',
  portfolioOutcomes:'分币种回测结果',portfolioExecution:'回测执行',portfolioWindow:'回测区间 · UTC',portfolioEndExclusive:'不含结束日期',
  portfolioSharpe:'夏普比率（252 天）',portfolioDrawdown:'最大回撤',portfolioDetails:'回测明细',
  portfolioNoCurrency:'本次回测未记录分币种统计。',
});
