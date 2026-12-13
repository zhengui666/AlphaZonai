const en={language:'Language',appearance:'Appearance',themeSystem:'System',themeLight:'Light',themeDark:'Dark',runs:'Runs',newRun:'New run',preset:'Preset',paper:'Paper Method',minute:'Factor research',model:'Model',effort:'Reasoning',startDate:'Requested start',endDate:'End · UTC',horizon:'Horizon · minutes',seed:'Seed',generations:'Generations',concurrency:'Concurrency',run:'Run',queued:'Queued',running:'Running',pausing:'Pausing',paused:'Paused',completed:'Completed',failed:'Failed',stopped:'Stopped',pause:'Pause',resume:'Resume',stop:'Stop',export:'Export factors',generation:'Generation',candidates:'Candidates',lineage:'Lineage',artifacts:'Artifacts',code:'Code',diff:'Diff',reviews:'Reviews',coverage:'Coverage',assetCount:'Instruments',observedMinutes:'Observed minutes',expectedMinutes:'Expected minutes',rows:'Rows',candidate:'Candidate',operator:'Operator',parent:'Parents',status:'Status',qualified:'Qualified',elite:'Elite',plot:'Metrics',limit:'Generation limit',plateau:'Plateau',plateauWindow:'Plateau window · generations',empty:'No records',seedOp:'Seed',inject:'Injection',mutation:'Mutation',crossover:'Crossover',crossover_mutation:'Crossover + mutation',BAD_REQUEST:'Invalid input',INVALID_DATES:'Invalid UTC date range',MODEL_REQUIRED:'Select a model',MODEL_UNKNOWN:'Model unavailable',EFFORT_UNSUPPORTED:'Reasoning level unavailable',MODEL_CREDENTIAL:'Model credential unavailable',SERVER_ERROR:'Server error',NOT_FOUND:'Not found',RUN_TERMINAL:'Run already ended',MODEL_UNANSWERED:'Model did not answer',MODEL_EMPTY:'Empty model response',MODEL_FORMAT:'Invalid model output',CANDIDATE_FAILED:'Candidate failed',CANDIDATE_INTERRUPTED:'Candidate interrupted',CODE_QUALITY:'Code quality',DESIGN_UNSUPPORTED:'Design cannot be implemented',DATA_UNIT_UNKNOWN:'Data unit not documented',LOGIC:'Logic review',MISSING_VALUES:'Insufficient factor output',OUTPUT_ALIGNMENT:'Misaligned output',NON_FINITE:'Non-finite output',LOOKAHEAD:'Future data detected',FACTOR_INPUT:'Invalid candidate input',FACTOR_ENTRY:'Missing factor function',FACTOR_RUNTIME:'Factor execution failed',INSUFFICIENT_CROSS_SECTIONS:'Insufficient cross-sections',EVALUATION_FAILED:'Evaluation failed',SANDBOX_UNAVAILABLE:'Isolated executor unavailable',QUANT_WORKER_FAILED:'Quant worker failed',GENERATION_FAILED:'Generation failed',NO_BARS:'No matching bars'};
const zh={language:'语言',appearance:'外观',themeSystem:'跟随系统',themeLight:'浅色',themeDark:'深色',runs:'运行记录',newRun:'新建运行',preset:'预设',paper:'论文方法',minute:'因子研究',model:'模型',effort:'推理强度',startDate:'请求起点',endDate:'结束日期 · UTC',horizon:'预测窗口 · 分钟',seed:'随机种子',generations:'代数',concurrency:'并发数',run:'运行',queued:'排队中',running:'运行中',pausing:'正在暂停',paused:'已暂停',completed:'已完成',failed:'失败',stopped:'已停止',pause:'暂停',resume:'继续',stop:'停止',export:'导出因子',generation:'代次',candidates:'候选',lineage:'谱系',artifacts:'产物',code:'代码',diff:'差异',reviews:'评审',coverage:'数据覆盖',assetCount:'标的数',observedMinutes:'实际分钟数',expectedMinutes:'预期分钟数',rows:'行数',candidate:'候选',operator:'算子',parent:'亲代',status:'状态',qualified:'合格',elite:'精英',plot:'指标',limit:'达到代数上限',plateau:'平台期',plateauWindow:'平台期窗口 · 代',empty:'暂无记录',seedOp:'初始生成',inject:'注入',mutation:'变异',crossover:'交叉',crossover_mutation:'交叉后变异',BAD_REQUEST:'输入无效',INVALID_DATES:'UTC 日期范围无效',MODEL_REQUIRED:'请选择模型',MODEL_UNKNOWN:'模型不可用',EFFORT_UNSUPPORTED:'该模型不支持此推理强度',MODEL_CREDENTIAL:'模型凭证不可用',SERVER_ERROR:'服务错误',NOT_FOUND:'未找到',RUN_TERMINAL:'运行已结束',MODEL_UNANSWERED:'模型未应答',MODEL_EMPTY:'模型返回为空',MODEL_FORMAT:'模型输出格式错误',CANDIDATE_FAILED:'候选失败',CANDIDATE_INTERRUPTED:'候选中断',CODE_QUALITY:'代码质量未通过',DESIGN_UNSUPPORTED:'设计无法实现',DATA_UNIT_UNKNOWN:'缺少数据单位说明',LOGIC:'逻辑评审未通过',MISSING_VALUES:'可用因子输出不足',OUTPUT_ALIGNMENT:'输出未对齐',NON_FINITE:'存在非有限输出',LOOKAHEAD:'检测到未来信息',FACTOR_INPUT:'候选输入无效',FACTOR_ENTRY:'缺少因子函数',FACTOR_RUNTIME:'因子执行失败',INSUFFICIENT_CROSS_SECTIONS:'可用横截面不足',EVALUATION_FAILED:'评估失败',SANDBOX_UNAVAILABLE:'隔离执行环境不可用',QUANT_WORKER_FAILED:'量化进程失败',GENERATION_FAILED:'本代失败',NO_BARS:'没有匹配的 K 线'};
Object.assign(en,{
  settings:'Settings',modelSettings:'Model settings',nautilusSettings:'NautilusTrader settings',reviewSettings:'Performance review settings',dataSettings:'Data settings',
  requireCashAudit:'Require simulated cash audit for backtests',requireSessionAudit:'Require regular-session backtest audit',pythonInterpreter:'Python interpreter',strategyTargets:'Strategy targets',strategyTarget:'Target',addTarget:'Add target',removeTarget:'Remove target',
  targetId:'Target ID',targetLabel:'Display name',targetKind:'Connection',localTarget:'Local',targetRole:'Role',backtestRole:'Backtest',deployRole:'Deploy',bothRoles:'Backtest and deploy',
  localProfile:'Local receiver profile · absolute path',sshAlias:'SSH host alias',sshConfig:'SSH configuration · absolute path',marketContext:'Market data available to the model (optional)',
  enableDailyReview:'Run daily reviews using the configured model (usage may incur charges)',reviewTime:'Daily review time · Shanghai',reviewLanguage:'Review language',defaultReviewObjective:'Default review question (optional)',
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
  usageConnection:'Connection',usageInput:'Input',usageOutput:'Output',usageCacheRead:'Cache read',usageCacheWrite:'Cache write',
  usageTotal:'Total tokens',usageReasoning:'Reasoning',usageCost:'Estimated cost',usageEmpty:'No model usage recorded on this instance yet.',
  usageFailed:'Could not load model usage. Refresh to try again.',
  serviceTier:'Service tier',serviceDefault:'Service default',
  MODEL_KEY_INVALID:'The API key was rejected',MODEL_CONNECTION_FAILED:'Cannot connect to OpenAI',
  SERVICE_TIER_UNSUPPORTED:'The selected model does not support this service tier',
});
Object.assign(zh,{
  settings:'设置',modelSettings:'模型设置',nautilusSettings:'NautilusTrader 设置',reviewSettings:'绩效复盘设置',dataSettings:'数据设置',
  requireCashAudit:'回测必须提供模拟现金审计',requireSessionAudit:'回测必须通过常规交易时段审计',pythonInterpreter:'Python 解释器',strategyTargets:'策略目标实例',strategyTarget:'目标实例',addTarget:'添加实例',removeTarget:'移除实例',
  targetId:'实例 ID',targetLabel:'显示名称',targetKind:'连接方式',localTarget:'本机',targetRole:'用途',backtestRole:'回测',deployRole:'部署',bothRoles:'回测和部署',
  localProfile:'本机接收端配置文件绝对路径',sshAlias:'SSH 主机别名',sshConfig:'SSH 配置文件绝对路径',marketContext:'向模型说明可用行情数据（可选）',
  enableDailyReview:'每日自动复盘（调用模型，可能产生费用）',reviewTime:'每日复盘时间 · 北京时间',reviewLanguage:'复盘语言',defaultReviewObjective:'默认复盘问题（可选）',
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
  usageConnection:'连接',usageInput:'总输入',usageOutput:'输出',usageCacheRead:'缓存读取',usageCacheWrite:'缓存写入',
  usageTotal:'总 Token',usageReasoning:'推理',usageCost:'预估费用',usageEmpty:'本实例暂无模型用量记录。',
  usageFailed:'无法加载模型用量，请刷新重试。',
  serviceTier:'服务档位',serviceDefault:'服务默认',
  MODEL_KEY_INVALID:'OpenAI 拒绝了这个 API 密钥',MODEL_CONNECTION_FAILED:'无法连接 OpenAI',
  SERVICE_TIER_UNSUPPORTED:'该模型不支持此服务档位',
});
Object.assign(en,{"strategyDelivery":"Strategy delivery","strategyToken":"Strategy access token","strategyBacktestTarget":"Backtest target","strategyBacktestStart":"Backtest start (UTC)","strategyBacktestEnd":"Backtest end (UTC)","strategyDeployTarget":"Deployment target","strategyBuild":"Generate and backtest","strategyBrief":"Strategy brief (optional)","strategyPackage":"Strategy package","strategyFills":"Filled orders","strategyBacktestMetrics":"Native backtest metrics","strategyDownload":"Download package","strategyPush":"Push inactive package","strategy_generating":"Generating","strategy_backtesting":"Backtesting","strategy_validated":"Backtest completed","strategy_failed":"Failed","strategy_pushing":"Pushing","strategy_staged":"Staged, not running","STRATEGY_AUTH_REQUIRED":"A strategy access token is required.","STRATEGY_TARGET_MISSING":"Target unavailable.","STRATEGY_RUN_INCOMPLETE":"Finish factor research first.","STRATEGY_NO_ELITES":"This run has no eligible elite factors.","STRATEGY_BACKTEST_DATES":"Choose a later, non-overlapping backtest window.","STRATEGY_ID_CONFLICT":"This request ID already has different settings.","STRATEGY_NOT_VALIDATED":"Complete a qualifying backtest before pushing.","STRATEGY_PLAN_INVALID":"The model returned an invalid strategy plan.","STRATEGY_BUILD_FAILED":"Strategy generation stopped.","STRATEGY_BACKTEST_FAILED":"The backtest target could not complete this job.","STRATEGY_PUSH_FAILED":"The deployment target could not stage the package.","STRATEGY_CONFIG_MISMATCH":"The package differs from the source or configuration that was backtested.","STRATEGY_NO_FILLS":"The backtest produced no executed orders.","STRATEGY_RECEIPT_INVALID":"The target returned an invalid receipt."});
Object.assign(zh,{"strategyDelivery":"策略交付","strategyToken":"策略访问令牌","strategyBacktestTarget":"回测实例","strategyBacktestStart":"回测开始日期（UTC）","strategyBacktestEnd":"回测结束日期（UTC）","strategyDeployTarget":"部署实例","strategyBuild":"生成并回测","strategyBrief":"策略要求（可选）","strategyPackage":"策略包","strategyFills":"有成交的订单数","strategyBacktestMetrics":"原生回测指标","strategyDownload":"下载策略包","strategyPush":"推送未启用策略","strategy_generating":"生成中","strategy_backtesting":"回测中","strategy_validated":"回测已完成","strategy_failed":"失败","strategy_pushing":"推送中","strategy_staged":"已就绪，未启动","STRATEGY_AUTH_REQUIRED":"需要策略访问令牌。","STRATEGY_TARGET_MISSING":"目标实例不可用。","STRATEGY_RUN_INCOMPLETE":"请先完成因子研究。","STRATEGY_NO_ELITES":"这次研究没有合格的精英因子。","STRATEGY_BACKTEST_DATES":"请选择更晚且不重叠的回测区间。","STRATEGY_ID_CONFLICT":"这个请求编号已用于不同的配置。","STRATEGY_NOT_VALIDATED":"请先完成符合条件的回测。","STRATEGY_PLAN_INVALID":"模型返回的策略不符合格式。","STRATEGY_BUILD_FAILED":"策略生成已中止。","STRATEGY_BACKTEST_FAILED":"回测实例未能完成本次任务。","STRATEGY_PUSH_FAILED":"部署实例未能接收策略包。","STRATEGY_CONFIG_MISMATCH":"策略源码或配置与回测记录不一致。","STRATEGY_NO_FILLS":"本次回测没有任何成交。","STRATEGY_RECEIPT_INVALID":"实例返回的凭据无效。"});
Object.assign(en, {
  methodLabel:'Research method', methodTitle:'Factor evolution',
  methodGenerate:'Generate', methodReview:'Review', methodSelect:'Select',
  methodGenerateDetail:'Propose a hypothesis and write a factor.',
  methodReviewDetail:'Check the implementation and revise it if needed.',
  methodSelectDetail:'Scores and a fresh review select parents and elites.',
});
Object.assign(zh, {
  methodLabel:'研究方法', methodTitle:'因子演化',
  methodGenerate:'生成', methodReview:'评审', methodSelect:'筛选',
  methodGenerateDetail:'提出假设，写出因子公式。',
  methodReviewDetail:'评审代码与逻辑，再根据反馈修订候选因子。',
  methodSelectDetail:'结合评分和独立评审，选出亲代与精英因子。',
});
export const packs={'en':en,'zh-CN':zh};

export function catalogSourceRows(query,t){
  if(!query)return [];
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
Object.assign(en,{
  settingsModelsTab:'Models',settingsReviewsTab:'Reviews',settingsDataTab:'Data & access',
  connectionOn:'Connected',connectionOff:'Disconnected',signInPending:'Awaiting sign-in',
  effort_off:'Off',effort_minimal:'Minimal',effort_low:'Low',effort_medium:'Medium',effort_high:'High',effort_xhigh:'Extra high',effort_max:'Maximum',
  serviceTier_default:'Standard',serviceTier_priority:'Fast',
  noAvailableModels:'No models available',nautilusRuntime:'NautilusTrader runtime',noStrategyTargets:'No strategy targets configured.',
  reviewSchedule:'Daily review schedule',reviewDayHint:'Each review covers the previous calendar day in Shanghai time.',
  dataStorage:'Data storage',serviceConnection:'Service connection',
});
Object.assign(zh,{
  settingsModelsTab:'模型',settingsReviewsTab:'复盘',settingsDataTab:'数据与访问',
  connectionOn:'已连接',connectionOff:'未连接',signInPending:'等待登录',
  effort_off:'关闭',effort_minimal:'最低',effort_low:'低',effort_medium:'中',effort_high:'高',effort_xhigh:'极高',effort_max:'最高',
  serviceTier_default:'标准',serviceTier_priority:'快速',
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

export function codexAttempts(modelCalls){
  const calls=Object.entries(modelCalls||{});
  const attempts=calls.flatMap(([id,call])=>call.attempts.map(attempt=>({id,...attempt})));
  let failedMs;
  for(const attempt of attempts){
    if((attempt.status==='failed'||attempt.status==='interrupted')&&Number.isFinite(attempt.durationMs))
      failedMs=(failedMs??0)+attempt.durationMs;
  }
  return {callCount:calls.length,attempts,failedMs};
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
    ['assetCount',c.instruments],['supportedInstruments',c.supportedInstruments,c.instruments],
    ['scoredSeries',c.series],['supportedSeries',c.supportedSeries,c.series],['scoredSamples',c.samples],['irWindows',c.irWindows],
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
  minFee:'Lowest commission',medianFee:'Lower median commission',maxFee:'Highest commission',reviewWindowStart:'Common window start · UTC',reviewWindowEnd:'Common window end (inclusive) · UTC',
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
  minFee:'单笔最低手续费',medianFee:'单笔手续费下中位数',maxFee:'单笔最高手续费',reviewWindowStart:'共同区间起点 · UTC',reviewWindowEnd:'共同区间截至（含）· UTC',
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
  leadPlan:'Lead research plan',leadBrief:'Lead brief',leadSession:'Lead session',reviewerSession:'Reviewer session',
  researchSession:'Research session',coderSession:'Coder session',
  revision:'Revision',parentRevisions:'Parent revisions',discoveryScores:'Discovery scores',discoveryEnd:'Discovery end (exclusive) · UTC',
  observedTimestamps:'Distinct timestamps',catalogQuery:'Nautilus catalog query',instrumentField:'Instrument field',targetField:'Forward-return field',labelRows:'Rows with forward returns',featureColumns:'Feature columns',
  activeCandidates:'Active candidates',timing_queue:'Candidate queue wait',timing_generation:'Draft generation',timing_preflightWait:'Waiting for preflight resources',timing_preflight:'Local checks',timing_review:'Review',timing_repair:'Repair',timing_reviewRepair:'Review and repair',timing_factorScoring:'Local factor scoring',replayTime:'Nautilus replay time',
  generationWall:'Generation wall time',leadPlanning:'Lead planning',promotion:'Promotion review',promotionSession:'Promotion reviewer session',
  promotion_confirmed:'Promotion confirmed',promotion_rejected:'Promotion rejected',promotion_unconfirmed:'Promotion unconfirmed',
  PROMOTION_UNCONFIRMED:'The promotion review could not complete.',PROMOTION_INTERRUPTED:'The promotion review was interrupted.',
  modelCalls:'Model calls',codexAttempts:'Codex attempts',modelRequest:'Model request',attemptNumber:'Attempt',attemptDuration:'Attempt duration',
  billing:'Billing',duplicateRisk:'Possible duplicate charge',queueMs:'Queue',dispatchMs:'Dispatch',firstEventMs:'First event',firstTextMs:'First text',toolMs:'Tools',recoveryMs:'Recovery',
  retryCount:'Codex retries',replayCount:'Resends',modelAttempts:'Codex sends',possibleDuplicateCharges:'Possible duplicate charges',
  usageIncomplete:'Token usage is incomplete. Only recorded counts are shown.',runtimeUnavailable:'Codex runtime unavailable',
  automatic:'Auto',stopping:'Stopping',blocked:'Blocked',review_blocked:'Review blocked',strategy_blocked:'Build blocked',daily_blocked:'Daily review blocked',
  MODEL_OUTCOME_UNKNOWN:'Codex did not confirm the result. Another attempt may incur duplicate charges.',
  failedAttemptTime:'Measured time in failed or interrupted attempts',
  attempt_running:'In progress',attempt_succeeded:'Succeeded',attempt_failed:'Failed',attempt_interrupted:'Interrupted',
  MODEL_AUTH_REQUIRED:'Sign in again using the original Codex connection.',MODEL_QUOTA:'The selected Codex connection has no remaining quota.',
  MODEL_RATE_LIMIT:'Codex request limit reached. Retry once the limit clears.',MODEL_TRANSPORT:'Codex connection failed. Retry when the connection recovers.',MODEL_CONFLICT:'Codex returned conflicting answers.',
  SANDBOX_UNAVAILABLE:'The isolated runtime is unavailable.',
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
  skip:'Skip to content',overview:'Overview',research:'Research',reports:'Research reports',report:'Research report',loading:'Loading',noReports:'No research reports yet',noGenerations:'No completed generations yet',noScores:'No score',activeRuns:'Active runs',created:'Created',direction:'Research direction',researchParameters:'Research parameters',generationProgress:'Generation progress',retainedParents:'Retained parents',chartData:'Chart data',qualifiedThreshold:'Qualification threshold',eliteThreshold:'Elite threshold',minScore:'Min',maxScore:'Max',scores:'Factor scores',feedback:'Generation feedback',hypothesis:'Hypothesis',formula:'Formula',testedPeriods:'Tested periods',miPeriods:'MI periods',missingValues:'Overall missing rate',researchRole:'Research role',stage:'Stage',reason:'Reason',passed:'Passed',evaluated:'Evaluated',endExclusive:'Requested end (exclusive)',sourceBars:'Source bars',firstObservation:'First observation',lastObservation:'Last observation',runStopReason:'Stop reason',runId:'Run ID',orders:'Orders',positions:'Positions',simulatedEvents:'Simulated events',pnl:'Profit and loss statistics',returns:'Return statistics',statistic:'Statistic',value:'Value',sourceFactors:'Source candidates supplied to the model',deploymentReceipts:'Deployment receipts',instance:'Instance',defaultModel:'Default model',metric_ic:'IC',metric_rank_ic:'Rank IC',metric_icir:'ICIR',metric_rank_icir:'Rank ICIR',metric_mi:'Mutual information',
});
Object.assign(zh,{
  leadPlan:'Lead 研究计划',leadBrief:'Lead 研究指令',leadSession:'Lead 会话',reviewerSession:'Reviewer 会话',
  researchSession:'Research 会话',coderSession:'Coder 会话',
  revision:'修订',parentRevisions:'父修订',discoveryScores:'发现期评分',discoveryEnd:'发现期终点（不含）· UTC',
  observedTimestamps:'不同时间戳数',catalogQuery:'Nautilus 数据查询',instrumentField:'标的字段',targetField:'计算未来收益的字段',labelRows:'可计算未来收益的行数',featureColumns:'特征列',
  activeCandidates:'运行中的候选',timing_queue:'候选排队等待',timing_generation:'草稿生成',timing_preflightWait:'等预检资源',timing_preflight:'本地预检',timing_review:'评审',timing_repair:'修复',timing_reviewRepair:'评审与修复',timing_factorScoring:'本地因子评分',replayTime:'Nautilus 回放耗时',
  generationWall:'整代耗时',leadPlanning:'Lead 规划耗时',promotion:'晋级复核',promotionSession:'晋级复核会话',
  promotion_confirmed:'晋级通过',promotion_rejected:'晋级未通过',promotion_unconfirmed:'晋级未确认',
  PROMOTION_UNCONFIRMED:'未能完成晋级复核。',PROMOTION_INTERRUPTED:'晋级复核中断。',
  modelCalls:'模型调用数',codexAttempts:'Codex 发送明细',modelRequest:'模型请求',attemptNumber:'尝试序号',attemptDuration:'本次尝试耗时',
  billing:'计费',duplicateRisk:'可能重复计费',queueMs:'排队',dispatchMs:'发送确认',firstEventMs:'首个事件',firstTextMs:'首段文本',toolMs:'工具耗时',recoveryMs:'恢复耗时',
  retryCount:'Codex 重试次数',replayCount:'补发次数',modelAttempts:'Codex 发送次数',possibleDuplicateCharges:'可能重复计费次数',
  usageIncomplete:'Token 用量不完整，仅显示已记录的数量。',runtimeUnavailable:'Codex 运行时不可用',
  automatic:'自动',stopping:'正在停止',blocked:'已阻塞',review_blocked:'复盘已阻塞',strategy_blocked:'策略构建已阻塞',daily_blocked:'每日复盘已阻塞',
  MODEL_OUTCOME_UNKNOWN:'Codex 未确认结果。再次发送可能重复计费。',
  failedAttemptTime:'已测得的失败或中断尝试总耗时',
  attempt_running:'进行中',attempt_succeeded:'成功',attempt_failed:'失败',attempt_interrupted:'中断',
  MODEL_AUTH_REQUIRED:'请重新登录原来的 Codex 连接。',MODEL_QUOTA:'该 Codex 连接的可用额度已用完。',
  MODEL_RATE_LIMIT:'已达到 Codex 请求频率限制，解除后可重试。',MODEL_TRANSPORT:'Codex 连接失败，恢复后可重试。',MODEL_CONFLICT:'Codex 返回了互相冲突的答复。',
  SANDBOX_UNAVAILABLE:'隔离运行环境不可用。',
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
  skip:'跳至内容',overview:'总览',research:'研究',reports:'研究报告',report:'研究报告',loading:'加载中',noReports:'暂无研究报告',noGenerations:'暂无已完成代次',noScores:'暂无评分',activeRuns:'进行中',created:'创建日期',direction:'研究方向',researchParameters:'研究参数',generationProgress:'代次进展',retainedParents:'保留亲代',chartData:'图表数据',qualifiedThreshold:'合格阈值',eliteThreshold:'精英阈值',minScore:'最低',maxScore:'最高',scores:'因子评分',feedback:'本代反馈',hypothesis:'假设',formula:'公式',testedPeriods:'评估期数',miPeriods:'互信息期数',missingValues:'总缺失率',researchRole:'研究视角',stage:'阶段',reason:'原因',passed:'通过',evaluated:'已评估',endExclusive:'请求终点（不含）',sourceBars:'K 线规格',firstObservation:'首条记录时间',lastObservation:'末条记录时间',runStopReason:'结束原因',runId:'运行编号',orders:'订单数',positions:'仓位数',simulatedEvents:'模拟事件数',pnl:'盈亏统计',returns:'收益统计',statistic:'统计项',value:'数值',sourceFactors:'生成时提供的候选因子',deploymentReceipts:'部署回执',instance:'实例',defaultModel:'默认模型',metric_ic:'IC',metric_rank_ic:'秩 IC',metric_icir:'ICIR',metric_rank_icir:'秩 ICIR',metric_mi:'互信息',
});

Object.assign(en,{
  factorAnalysis:'Factor analysis',reportSections:'Report sections',
  inspectGeneration:'Select a generation to inspect its factors.',backToCandidates:'Back to candidates',
});
Object.assign(zh,{
  factorAnalysis:'因子分析',reportSections:'报告章节',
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
  improvementEvidence:'Improvement evidence',derivative_supported:'Beat the required references in both periods.',derivative_unsupported:'Unsupported',derivative_unconfirmed:'Unconfirmed',
  benchmarkEvidence:'Benchmark results',phase_discovery:'Discovery',phase_confirmation:'Held-out confirmation',
  confirmationShortlist:'Revisions selected for confirmation',emptyShortlist:'No discovery revision qualified for confirmation.',
  expectedDirection:'Predicted association',prediction_positive:'Positive',prediction_negative:'Negative',prediction_exploratory:'Two-sided exploration',
  factorDirection:'Scoring direction',directDirection:'Direct (+1)',inverseDirection:'Inverse (−1)',rawScore:'Raw score',orientedScore:'Oriented score',
  confirmation_passed:'Passed',confirmation_failed:'Failed',confirmation_unconfirmed:'Unconfirmed',allBenchmarkComparisons:'All compatible baselines and controls',
  windowStart:'Window start · UTC',windowEnd:'Window end (exclusive) · UTC',standaloneResults:'Standalone coverage and scores',
  factorRole:'Role',factorRole_candidate:'Candidate',factorRole_derivative:'Derivative',factorRole_baseline:'Unchanged baseline',factorRole_control:'Simple control',
  selectedBaselines:'Executable baselines',factorRole_adapted:'Adapted baseline',adaptedParent:'Adapted parent',benchmarkParent:'Benchmark parent',factorRole_offspring:'Multi-parent offspring',
  commonSupportResults:'Comparisons on shared observations',referenceScore:'Reference',scoreDifference:'Candidate − reference',
  comparison_better:'Higher score on shared observations',comparison_no_gain:'No measured gain',comparison_recycled:'Same or reversed ranks on shared observations',comparison_unavailable:'Unavailable',
  factorRole_diagnostic:'Diagnostic control',diagnosticHint:'Each diagnostic control is paired separately and has no effect on promotion. A candidate can beat the required references and still reproduce a known signal.',
  controlImbalance:'Displayed size imbalance',controlMidGap:'Price relative to quoted midpoint',controlBarReturn:'Open-to-close return',
  signalRankCorrelation:'Rank correlation of raw signals',signalOverlap:'Shared scored rows / union of signal rows',
  controlDirectionSource:'Control directions',originalUniverse:'From discovery on the original stock universe',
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
  improvementEvidence:'改进证据',derivative_supported:'发现期和留出期均超过晋级所需的对照。',derivative_unsupported:'证据不支持改进',derivative_unconfirmed:'尚未确认',
  benchmarkEvidence:'基准比较结果',phase_discovery:'发现期',phase_confirmation:'留出样本确认期',
  confirmationShortlist:'发现期选入确认的版本',emptyShortlist:'本次发现期没有符合确认条件的版本。',
  expectedDirection:'预期关联',prediction_positive:'正向',prediction_negative:'负向',prediction_exploratory:'双向探索',
  factorDirection:'评分方向',directDirection:'正向（+1）',inverseDirection:'反向（−1）',rawScore:'原始评分',orientedScore:'定向后评分',
  confirmation_passed:'通过',confirmation_failed:'未通过',confirmation_unconfirmed:'未能确认',allBenchmarkComparisons:'所有兼容的基准因子和对照',
  windowStart:'窗口起点 · UTC',windowEnd:'窗口终点（不含）· UTC',standaloneResults:'各因子的独立覆盖和评分',
  factorRole:'因子角色',factorRole_candidate:'候选因子',factorRole_derivative:'衍生因子',factorRole_baseline:'原始基准',factorRole_control:'简单对照',
  selectedBaselines:'可执行基准因子',factorRole_adapted:'适配后的基准',adaptedParent:'适配后的亲代',benchmarkParent:'基准亲代',factorRole_offspring:'多亲代衍生因子',
  commonSupportResults:'共同观测上的比较',referenceScore:'参照因子',scoreDifference:'候选减参照',
  comparison_better:'共同观测上的评分更高',comparison_no_gain:'未观察到增益',comparison_recycled:'共同样本上的排序相同或完全相反',comparison_unavailable:'无法比较',
  factorRole_diagnostic:'诊断对照',diagnosticHint:'各项诊断对照与候选单独配对，不影响晋级。超过晋级所需的对照，仍可能只是复现已知信号。',
  controlImbalance:'盘口挂单量不平衡',controlMidGap:'价格相对报价中间价的偏差',controlBarReturn:'单根 K 线开收盘收益',
  signalRankCorrelation:'原始信号的秩相关系数',signalOverlap:'共同评分行占两信号有效行并集的比例',
  controlDirectionSource:'对照方向来源',originalUniverse:'原股票池的发现期',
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
});
Object.assign(en,{
  pairedTitle:'Paired replay diagnostics',pairedIntro:'Enter the separate local diagnostic token to check the configured pair. This shows native order activity, not performance or data coverage.',
  pairedToken:'Local diagnostic token',pairedCheck:'Check status',pairedStart:'Replay candidate and control',pairedCancel:'Stop waiting',pairedClear:'Clear',
  pairedIdle:'No diagnostic requested.',pairedNotStarted:'The candidate and control are ready to replay.',pairedRunning:'Replay in progress.',pairedUnknown:'The last replay has no complete result. Check its ID. It will not restart automatically.',pairedTimeout:'The replay timed out.',
  pairedFailed:'Replay failed. No pair result was published.',pairedCompleted:'Both native replays completed.',pairedUnresolved:'Order or position status at the end is unknown.',
  pairedUnavailable:'Local paired diagnostics are unavailable.',pairedAuth:'Token not accepted.',pairedWaitCanceled:'Stopped waiting and cleared the token. A submitted run may continue.',
  pairedCandidate:'Candidate',pairedControl:'Control',pairedNoFills:'Completed with no fills',pairedWithFills:'Completed with fills',
  pairedFillEvents:'Fill events',pairedOpenPositions:'Open positions',
  backtests:'Backtests',backtestsTitle:'Strategy backtests',backtestsUnavailable:'Could not load strategy backtests.',
  portfolioScope:'Backtests are grouped by research run. Balances and realized P&L are listed separately by account and currency.',
  portfolioLibrary:'Strategy directory',portfolioGroupBy:'Grouped by research',portfolioChoose:'Select a strategy',
  portfolioGroupCounts:'Strategies {total} · Backtests {tested}',
  portfolioEmpty:'No strategies yet',portfolioEmptyHint:'Use the CLI to build strategies from completed research, then view their NautilusTrader backtests here.',
  portfolioBrowseResearch:'Browse research reports',portfolioMissing:'This strategy selection is unavailable',portfolioAll:'All strategy backtests',
  portfolioBacktest:'Strategy backtest',portfolioNoResult:'No backtest result recorded',portfolioPnl:'Total P&L',portfolioReturn:'Total return',
  portfolioOutcomes:'Results by currency',portfolioExecution:'Backtest activity',portfolioWindow:'Backtest window · UTC',portfolioEndExclusive:'End date excluded',
  portfolioSharpe:'Sharpe ratio (252 days)',portfolioDrawdown:'Max drawdown',portfolioDetails:'Backtest details',
  portfolioNoCurrency:'No currency statistics were recorded.',
});
Object.assign(zh,{
  pairedTitle:'配对回放诊断',pairedIntro:'输入独立的本地诊断令牌，核对候选和对照策略的订单与持仓。',
  pairedToken:'本地诊断令牌',pairedCheck:'查看状态',pairedStart:'回放候选和对照策略',pairedCancel:'停止等待',pairedClear:'清除',
  pairedIdle:'尚未请求诊断。',pairedNotStarted:'候选和对照策略已就绪。',pairedRunning:'正在回放。',pairedUnknown:'上次回放没有留下完整结果。请核对编号，系统不会自动重跑。',pairedTimeout:'回放超时。',
  pairedFailed:'回放失败，未发布配对结果。',pairedCompleted:'两组原生回放均已完成。',pairedUnresolved:'回放结束时的订单或持仓状态不明',
  pairedUnavailable:'本地配对诊断不可用。',pairedAuth:'令牌未通过验证。',pairedWaitCanceled:'已停止等待并清除令牌；已提交的任务仍可能继续运行。',
  pairedCandidate:'候选组',pairedControl:'对照组',pairedNoFills:'回放完成，未成交',pairedWithFills:'回放完成，有成交',
  pairedFillEvents:'成交事件',pairedOpenPositions:'未平仓仓位',
  backtests:'策略回测',backtestsTitle:'策略回测',backtestsUnavailable:'策略回测加载失败。',
  portfolioScope:'按研究分组。余额和已实现损益按账户和币种分列。',
  portfolioLibrary:'策略目录',portfolioGroupBy:'按来源研究分组',portfolioChoose:'选择策略',
  portfolioGroupCounts:'策略 {total} · 已回测 {tested}',
  portfolioEmpty:'暂无策略回测',portfolioEmptyHint:'用 CLI 为已完成的研究生成策略后，即可在这里查看各策略的 NautilusTrader 回测。',
  portfolioBrowseResearch:'查看研究报告',portfolioMissing:'找不到所选的策略记录',portfolioAll:'全部策略回测',
  portfolioBacktest:'策略回测',portfolioNoResult:'暂无回测结果',portfolioPnl:'总盈亏',portfolioReturn:'总收益率',
  portfolioOutcomes:'分币种回测结果',portfolioExecution:'回测执行',portfolioWindow:'回测区间 · UTC',portfolioEndExclusive:'不含结束日期',
  portfolioSharpe:'夏普比率（252 天）',portfolioDrawdown:'最大回撤',portfolioDetails:'回测明细',
  portfolioNoCurrency:'本次回测未记录分币种统计。',
});

Object.assign(en,{
  libraryFieldUnits:'Field units',librarySnapshot:'Snapshot digest',libraryQueryDigest:'Catalog query digest',librarySourceEnd:'Source study end (exclusive)',librarySelectionScores:'Scores on supported series',
  libraryKnownFormula:'Published formula, untested here',libraryPlan:'Evaluation plan',libraryClock:'Clock',libraryMethod:'Method',
  library_observations:'Observation times',library_decisions:'Decision times',library_predictive_association:'Association with forward returns',
  library_aligned_baseline:'Comparison on common observations',librarySources:'Sources used',libraryMeasurements:'Independent measurements',
  library_passed:'Passed',library_failed:'Failed',library_unconfirmed:'Unconfirmed',
});
Object.assign(zh,{
  libraryFieldUnits:'字段单位',librarySnapshot:'快照摘要',libraryQueryDigest:'目录查询摘要',librarySourceEnd:'来源研究终点（不含）',librarySelectionScores:'达到样本要求的序列得分',
  libraryKnownFormula:'公开公式，尚未在本数据上验证',libraryPlan:'评价计划',libraryClock:'取样时间',libraryMethod:'评价方法',
  library_observations:'观测时点',library_decisions:'决策时点',library_predictive_association:'与未来收益的相关性',
  library_aligned_baseline:'共同样本上的基线比较',librarySources:'采用的来源',libraryMeasurements:'单独复测记录',
  library_passed:'通过',library_failed:'未通过',library_unconfirmed:'未确认',
});

Object.assign(en,{
  MODEL_LIST_FORBIDDEN:'This API key cannot list models. Check its permissions.',
  MODEL_CONNECTION_REQUIRED:'Choose a connection for this model.',
  TARGETS_CHANGED:'Another edit changed the targets. Your draft has not been saved. Changed IDs',
  reloadTargets:'Discard draft and load current targets',
  strategy_unknown:'No staging receipt',STRATEGY_GROUP_REQUIRED:'Select a scoring mode and signal type.',
  STRATEGY_RECEIVER_TIMEOUT:'No reply from the receiver before the deadline.',
  STRATEGY_TITLE_TOO_LONG:'Use up to 96 Unicode characters for the strategy title.',
  STRATEGY_SOURCE_TOO_LARGE:'Strategy source can use up to 256,000 UTF-8 bytes.',
  STRATEGY_CONFIG_TOO_LARGE:'Compact JSON configuration can use up to 64,000 UTF-8 bytes.',
  EVENT_UNAVAILABLE:'Event measurement is unavailable.',SCORE_UNAVAILABLE:'No factor scores are available.',
  ABORTED:'Measurement stopped.',BENCHMARK_SNAPSHOT_MISMATCH:'The comparison data changed.',
  STRATEGY_CASH_AUDIT_MISSING:'Cash checks are missing on this target. Check its audit times.',
  STRATEGY_SESSION_AUDIT_MISSING:'Trading hours checks are missing on this target. Check its session times.',
  STRATEGY_TARGET_CHANGED:'The receiver configuration changed. Check the target before trying again.',
  STRATEGY_STAGE_UNKNOWN:'The receiver may have staged this package. Check it before sending again.',
  STRATEGY_SESSION_OUTSIDE:'A fill occurred outside trading hours.',STRATEGY_SESSION_BLOCKED:'A fill occurred during a blocked period.',
  STRATEGY_SESSION_OPEN:'A position was still open at the close.',STRATEGY_SESSION_QUOTES:'No fresh quote near the close.',
  STRATEGY_CASH_CHECKPOINT:'A fill and cash check had the same timestamp.',
  SOURCE_OVERLAP:'The source overlaps the holdout period.',PARENT_INELIGIBLE:'This revision is ineligible as a parent.',
  FACTOR_REVISION_MISSING:'This revision is unavailable.',MISSING_FIELDS:'Required fields are missing.',
  MODE_MISMATCH:'The scoring mode does not match.',EVALUATOR_UNAVAILABLE:'The evaluator is unavailable.',
  PREFLIGHT_FAILED:'The initial check failed.',NO_RELEVANCE:'No match for the research question.',
  SLOTS_FULL:'All available slots were filled.',SOURCE_INCOMPLETE:'The source is incomplete.',
  FORMULA_TOO_LONG:'The formula exceeds 1,500 characters.',MISSING_REVISION:'No saved revision.',
  MISSING_EVIDENCE:'No verified measurement for this revision.',
  SOURCE_ADAPTED:'Adapted from an existing formula.',NO_COMPATIBLE_SECOND_PARENT:'No compatible second parent. Used mutation.',
  descriptiveOnly:'Reference only',notShortlisted:'Not shortlisted',INSUFFICIENT_SUPPORT:'Too few independent samples',
  DIRECTION_OR_FLOOR:'Inconsistent direction or score below the minimum',DISCOVERY_COMPARISON:'Did not beat discovery references',
  DUPLICATE_DESIGN:'Same design as another candidate',DUPLICATE_RANKS:'Same ranking as another candidate',BELOW_GROUP_CUTOFF:'Outside the group shortlist',
  CONFIRMATION_FAILED:'Failed on holdout',UNCONFIRMED:'Could not verify on holdout',
  COMPARISON_UNCONFIRMED:'No confirmed gain over references',REVIEW_REJECTED:'Did not pass review',
  signal_binary:'Binary',signal_continuous:'Continuous',withQuantile:'Group quantile applied',withoutQuantile:'Single candidate, absolute minimum only',
  noRankedGroup:'No candidate qualified for ranking.',example_positive:'Selected',example_negative:'Not selected',example_unscored:'Unscored',
  executionDetails:'Execution details',enabled:'On',disabled:'Off',candidateBudget:'Candidates used / limit',
  submissionBudget:'Model submissions / limit',webResearch:'Public research',localFactorSearch:'Local factor search',
  MODEL_BUDGET_EXHAUSTED:'Reached the model submission limit.',CANDIDATE_BUDGET_EXHAUSTED:'Reached the candidate limit.',
  measurementHistory:'Local time overlaps (phase / query match / ID).',
  windowHistory:'Local holdout time overlaps (phase / query match / ID). Sample overlap is unverified.',
  reusedWindow:'The holdout overlaps an earlier run.',measured_distinctImplementations:'Distinct implementations',
  measured_admitted:'Admitted to holdout',measured_passed:'Passed holdout',
  supportedInstruments:'Instruments with cross-period evidence',supportedSeries:'Series with cross-period evidence',
  supportedRaw:'Raw · supported subset',selectionScores:'Used for selection',
  discovery_supported:'Beat the required discovery references.',discovery_unsupported:'Did not beat the required discovery references.',
  discovery_unconfirmed:'Could not complete the discovery comparison.',
  NO_GAIN:'No gain over the reference',RECYCLED:'Same ranking as the reference',NOT_MEASURED:'Not measured',
  SNAPSHOT_MISMATCH:'The prepared data changed.',CANDIDATE_DIRECTION:'No fixed direction for this candidate.',
  DEFINITION_MISSING_OR_CHANGED:'Reference definition missing or changed',DIRECTION_MISMATCH:'Direction changed',
  PAIR_MISSING_OR_DUPLICATE:'Comparison missing or duplicated',INCONSISTENT_GAIN:'Reported gain does not match the scores',
  OVERLAPPING_OR_UNKNOWN_SOURCE:'Source period overlaps or cannot be verified.',UNAVAILABLE:'Unavailable',
  controlPrice:'Price level',controlStep:'One-step return',controlLag:'Trailing return over {n} observations',
  labelQuality:'Forward returns',labelClock:'Price clock',clock_observations:'Observations',clock_decisions:'Decisions',
  labelAge:'Allowed gap (s)',noAgeLimit:'Unrestricted',labelCoverage:'Coverage',p50Gap:'Median gap (s)',p95Gap:'95th percentile gap (s)',maxGap:'Max gap (s)',
  p95QuoteEventAgeSeconds:'P95 quote age at decision (s)',p95TargetQuoteEventAgeSeconds:'P95 quote age at horizon (s)',p95SourceAgeSeconds:'P95 time since source release (s)',
  evaluation:'Evaluation',evaluations:'Measurements',measurementId:'Measurement',measurementHistory:'Recent measurements',noEvaluations:'No measurements yet',
  measurementPreview:'Preview a measurement in the CLI',directionFrom:'Direction taken from measurement',
  rankDifference:'Rank IC difference',measurementDetails:'Full measurement details',
  kind_event:'Event study',kind_factor:'Factor retest',hits:'Hits',matured:'With a horizon price',up:'Up',meanReturn:'Mean return',
  noMatured:'No event has a usable horizon price.',dropGreaterThan:'One-step drop greater than',minutes:'minutes',
  eventCooldown:'Wait one horizon after each event',eventEvery:'Count every event',requestedCondition:'Requested condition',
  measuredCondition:'Measured condition',missing:'Missing horizon prices',flat:'Unchanged',overlapping:'Overlapping windows',
  suppressed:'Ignored during cooldown',overlapCaution:'These windows overlap. The observations are not independent.',
  noDirection:'No prior direction. Showing raw scores.',sampleWindow:'Compared with the earlier period',
  overlap_overlap:'Periods overlap',overlap_later:'Later period',overlap_unknown:'No verified earlier period',
  overlap_earlier:'Earlier period',previousMeasurement:'Previous measurement on the same scope and period',
  measurementContent:'Data since the previous measurement',measurementContent_same:'Identical',measurementContent_changed:'Changed',
  previousSnapshot:'Previous snapshot ID',currentSnapshot:'This snapshot ID',
  scopeMatch:'Measurement scope',scope_same:'Same',scope_changed:'Different',scope_unknown:'No verified reference',
  snapshotDetails:'Data snapshot',SNAPSHOT_CHANGED:'The input data changed during this measurement.',
  DIRECTION_SCOPE_CHANGED:'The price field or data selection changed. Choose a measurement with matching inputs.',
  EVENT_CONDITION_MISMATCH:'The measured event did not match the requested condition.',
});
Object.assign(zh,{
  MODEL_LIST_FORBIDDEN:'这个密钥无权读取模型列表。请检查密钥权限。',
  MODEL_CONNECTION_REQUIRED:'请为该模型选择连接。',
  TARGETS_CHANGED:'其他人已修改目标列表。草稿还在，尚未保存。变更的实例为',
  reloadTargets:'放弃草稿，载入最新目标',
  strategy_unknown:'未收到暂存回执',STRATEGY_GROUP_REQUIRED:'请选择评分方式和信号类型。',
  STRATEGY_RECEIVER_TIMEOUT:'接收端未在时限内回复。',
  STRATEGY_TITLE_TOO_LONG:'策略标题最多 96 个 Unicode 字符。',
  STRATEGY_SOURCE_TOO_LARGE:'策略源码最多 256,000 个 UTF-8 字节。',
  STRATEGY_CONFIG_TOO_LARGE:'配置转成紧凑 JSON 后最多 64,000 个 UTF-8 字节。',
  EVENT_UNAVAILABLE:'暂时无法统计事件。',SCORE_UNAVAILABLE:'没有可用的因子评分。',
  ABORTED:'测量已停止。',BENCHMARK_SNAPSHOT_MISMATCH:'用于比较的数据已变更。',
  STRATEGY_CASH_AUDIT_MISSING:'目标未配置现金核对。请检查现金核对时点。',
  STRATEGY_SESSION_AUDIT_MISSING:'目标未配置时段核对。请检查交易时段。',
  STRATEGY_TARGET_CHANGED:'接收端配置已更改。请先核对目标。',
  STRATEGY_STAGE_UNKNOWN:'接收端可能已暂存策略包。请先核对，避免重复发送。',
  STRATEGY_SESSION_OUTSIDE:'有成交发生在交易时段外。',STRATEGY_SESSION_BLOCKED:'有成交发生在禁止交易的时段。',
  STRATEGY_SESSION_OPEN:'收盘时仍有持仓。',STRATEGY_SESSION_QUOTES:'临近收盘时没有有效报价。',
  STRATEGY_CASH_CHECKPOINT:'成交与现金核对发生在同一时刻。',
  SOURCE_OVERLAP:'来源与留出期重叠。',PARENT_INELIGIBLE:'此修订不能用作亲代。',
  FACTOR_REVISION_MISSING:'此修订不可用。',MISSING_FIELDS:'缺少所需字段。',
  MODE_MISMATCH:'评分方式不同。',EVALUATOR_UNAVAILABLE:'评价器不可用。',
  PREFLIGHT_FAILED:'初次检查未通过。',NO_RELEVANCE:'与研究问题无关。',
  SLOTS_FULL:'名额已满。',SOURCE_INCOMPLETE:'来源信息不全。',
  FORMULA_TOO_LONG:'公式超过 1,500 字符。',MISSING_REVISION:'找不到已保存的修订。',MISSING_EVIDENCE:'本次修订缺少可核实的测量结果。',
  SOURCE_ADAPTED:'改编自已有公式。',NO_COMPATIBLE_SECOND_PARENT:'没有评分方式相同的第二个亲代，已改为单亲变异。',
  descriptiveOnly:'分布参考',notShortlisted:'未入围',INSUFFICIENT_SUPPORT:'独立样本不足',
  DIRECTION_OR_FLOOR:'方向不一致或未达到最低分',DISCOVERY_COMPARISON:'发现期未超过对照',
  DUPLICATE_DESIGN:'与其他候选设计相同',DUPLICATE_RANKS:'与其他候选排序相同',BELOW_GROUP_CUTOFF:'未进入本组名单',
  CONFIRMATION_FAILED:'留出期未通过',UNCONFIRMED:'留出期无法验证',
  COMPARISON_UNCONFIRMED:'尚未证实超过对照',REVIEW_REJECTED:'复核未通过',
  signal_binary:'二值信号',signal_continuous:'连续信号',withQuantile:'按组内分位筛选',withoutQuantile:'只有一个候选，只看最低要求',
  noRankedGroup:'没有候选满足排名条件。',example_positive:'入选',example_negative:'未入选',example_unscored:'未评分',
  executionDetails:'运行明细',enabled:'已开启',disabled:'已关闭',candidateBudget:'候选数 / 上限',
  submissionBudget:'模型提交次数 / 上限',webResearch:'公开检索',localFactorSearch:'本地因子检索',
  MODEL_BUDGET_EXHAUSTED:'达到模型提交次数上限。',CANDIDATE_BUDGET_EXHAUSTED:'达到候选总数上限。',
  measurementHistory:'本库时间重叠（阶段 / 查询匹配 / ID）',
  windowHistory:'留出期与本库历史时间重叠（阶段 / 查询匹配 / ID），样本是否重合尚未确认。',
  reusedWindow:'留出期与以下研究重叠，不能视为独立验证。',measured_distinctImplementations:'不同实现数',
  measured_admitted:'进入留出期',measured_passed:'留出期通过',
  supportedInstruments:'有跨期证据的标的',supportedSeries:'有跨期证据的序列',
  supportedRaw:'跨期样本原始分',selectionScores:'筛选用分数',
  discovery_supported:'发现期领先于晋级所需的对照。',discovery_unsupported:'发现期未超过晋级所需的对照。',discovery_unconfirmed:'发现期无法完成比较。',
  NO_GAIN:'未超过对照',RECYCLED:'排序与对照相同',NOT_MEASURED:'未测',
  SNAPSHOT_MISMATCH:'本次数据与准备时不一致。',CANDIDATE_DIRECTION:'候选方向未固定。',
  DEFINITION_MISSING_OR_CHANGED:'对照定义缺失或已变更',DIRECTION_MISMATCH:'信号方向变更',
  PAIR_MISSING_OR_DUPLICATE:'缺少比较记录或记录重复',INCONSISTENT_GAIN:'差值与评分不符',
  OVERLAPPING_OR_UNKNOWN_SOURCE:'来源时间重叠或无法核实。',UNAVAILABLE:'不可用',
  controlPrice:'当前价格',controlStep:'一步收益',controlLag:'前 {n} 步收益',
  labelQuality:'到期价格与收益',labelClock:'价格取样',clock_observations:'原始观测',clock_decisions:'决策时刻',
  labelAge:'允许偏差（秒）',noAgeLimit:'未限制',labelCoverage:'有效比例',p50Gap:'偏差中位数（秒）',p95Gap:'偏差 95 分位（秒）',maxGap:'最大偏差（秒）',
  p95QuoteEventAgeSeconds:'决策时报价年龄 P95（秒）',p95TargetQuoteEventAgeSeconds:'到期时报价年龄 P95（秒）',p95SourceAgeSeconds:'距原始数据发布 P95（秒）',
  evaluation:'评估',evaluations:'测量记录',measurementId:'测量编号',measurementHistory:'最近测量',noEvaluations:'还没有测量记录',
  measurementPreview:'在命令行预览测量请求',directionFrom:'沿用此测量的方向',rankDifference:'秩 IC 差值',measurementDetails:'完整测量明细',
  kind_event:'事件统计',kind_factor:'因子复测',hits:'命中',matured:'有到期价',up:'上涨',meanReturn:'平均收益',
  noMatured:'没有可验证的到期记录。',dropGreaterThan:'单次跌幅超过',minutes:'分钟',
  eventCooldown:'每次触发后等一个预测周期',eventEvery:'逐次触发',requestedCondition:'指定条件',
  measuredCondition:'实际计算条件',missing:'缺到期价',flat:'收益为零',overlapping:'重叠窗口',
  suppressed:'冷却期内跳过',overlapCaution:'部分窗口重叠，这些观测并不独立。',
  noDirection:'没有先前确定的方向，仅列原始分。',sampleWindow:'与先前区间比较',
  overlap_overlap:'时间重叠',overlap_later:'时间更晚',overlap_unknown:'先前区间无法核实',
  overlap_earlier:'在来源期之前',previousMeasurement:'同一区间、同一口径的上次测量',
  measurementContent:'与上次测量的数据对比',measurementContent_same:'相同',measurementContent_changed:'数据已变更',
  previousSnapshot:'上次快照编号',currentSnapshot:'本次快照编号',
  scopeMatch:'测量范围',scope_same:'相同',scope_changed:'已改变',scope_unknown:'缺少参照',
  snapshotDetails:'数据快照',SNAPSHOT_CHANGED:'测量期间输入数据发生变化。',
  DIRECTION_SCOPE_CHANGED:'价格字段或数据范围变了。请从口径相同的测量中选取方向。',
  EVENT_CONDITION_MISMATCH:'实际执行的事件条件与指定条件不一致。',
});

Object.assign(en,{
  TASK_FAULTED:'The task stopped unexpectedly.',TASK_ORPHANED:'The scheduler has no active task for this run.',
  PREPARATION_FAILED:'Could not prepare the selected market data.',phase_both:'Discovery and holdout',
  cleanupPending:'Temporary files are still pending removal.',notHeldOut:'Not selected for the holdout period.',
  controlOrdering:'Final rank by control gain',
  diagnosticNoGain:'No holdout gain over at least one diagnostic control',
  acrossGenerations:'Final ranking compares earlier and current candidates against the same controls on each candidate’s eligible rows. Derivatives must also improve on their parents.',
  directionTrials:'Directions tested',rawMinGain:'Minimum paired gain · daily adjustment unavailable',adjustedRankGain:'Adjusted gain vs. toughest reference (discovery only)',
  pairedDays:'Matched UTC days',dailyRankGain:'Matched Rank IC gain',dailyGainError:'Standard error by UTC day',
  midpointGroups:'Streams with synchronized endpoints',midpointRank:'Rank IC, native price → quote midpoint',
  knownRanks:'Holdout ranks match or reverse a diagnostic control',midpointReversal:'Holdout Rank IC turns nonpositive at midpoints',delayReversal:'Holdout Rank IC turns nonpositive after delay',
  returnDelay:'Return start delay (min)',delayGroups:'Groups shared by both start times',delayRank:'Rank IC, original → delayed',
});
Object.assign(zh,{
  TASK_FAULTED:'任务异常中止。',TASK_ORPHANED:'调度器中找不到这次研究的任务。',
  PREPARATION_FAILED:'所选行情数据准备失败。',phase_both:'发现期和留出期',
  cleanupPending:'临时文件尚未清理。',notHeldOut:'未进入留出名单。',
  controlOrdering:'最终排序所用的对照增量',
  diagnosticNoGain:'留出期未超过至少一项诊断对照',
  acrossGenerations:'早代和末代候选按相对同一组对照的增量排序，各自使用满足比较条件的行。衍生因子还须优于各自的父因子。',
  directionTrials:'尝试方向数',rawMinGain:'最小配对增量（日间调整不可用）',adjustedRankGain:'对各参照的最小调整后增量（仅限发现期）',
  pairedDays:'配对天数（UTC）',dailyRankGain:'配对秩 IC 增量',dailyGainError:'按 UTC 日聚类的标准误',
  midpointGroups:'起止时刻同步的有效序列数',midpointRank:'秩 IC，原生价格 → 报价中间价',
  knownRanks:'留出期与诊断对照同秩或反秩',midpointReversal:'留出期改用中间价后秩 IC 不再为正',delayReversal:'留出期延迟后秩 IC 不再为正',
  returnDelay:'收益起点延迟（分钟）',delayGroups:'两个起点共有的有效组数',delayRank:'秩 IC，原起点 → 延迟后',
});

export function benchmarkDetail(detail,t){
  const label=id=>{
    if(id==='control:price-level')return t('controlPrice');
    if(id==='control:one-step-return')return t('controlStep');
    if(id==='control:displayed-imbalance')return t('controlImbalance');
    if(id==='control:price-mid-gap')return t('controlMidGap');
    if(id==='control:bar-return')return t('controlBarReturn');
    if(id.startsWith('control:trailing-return:'))return t('controlLag').replace('{n}',id.split(':').at(-1));
    if(id==='discovery + confirmation')return t('phase_both');
    if(['discovery','confirmation'].includes(id))return t('phase_'+id);
    return t(id);
  };
  return detail.split(' · ').map(part=>part.split(', ').map(label).join(', ')).join(' · ');
}

export function comparisonReference(pair,t){
  const name=benchmarkDetail(pair.referenceId,t);
  return pair.diagnostic?name+' · '+t('factorRole_diagnostic'):name;
}

Object.assign(en,{
  reviewChoice:'Review type',reviewKind_question:'Ask a question',reviewKind_full:'Run a full review',reviewKind_fees:'Show fees without a model',
  reviewFeeDate:'Shanghai date (blank for all captured fills)',review_preparing:'Reading records',review_answering:'Answering',
  knownFeeCount:'Fills with known fees',knownFees:'Known fees',reviewFee_duplicateCount:'Duplicate records',reviewFee_missing:'Missing fees',
  reviewFee_invalid:'Invalid amounts',reviewFee_conflicts:'Conflicting records',reviewPartialFees:'Coverage is incomplete. Totals include only recorded fills.',
  'ref_fee-total':'Fee total',daily_completed:'Completed',daily_failed:'Failed',REVIEW_INTERRUPTED:'Review interrupted'
});
Object.assign(zh,{
  reviewChoice:'复盘方式',reviewKind_question:'提问',reviewKind_full:'完整复盘',reviewKind_fees:'查看费用（不调用模型）',
  reviewFeeDate:'上海日期（留空统计快照内全部成交）',review_preparing:'正在读取记录',review_answering:'正在回答',
  knownFeeCount:'费用已知的成交笔数',knownFees:'已知费用',reviewFee_duplicateCount:'重复记录',reviewFee_missing:'缺少费用记录',
  reviewFee_invalid:'金额无法解析',reviewFee_conflicts:'记录冲突',reviewPartialFees:'无法确认覆盖了全部时段，仅统计已记录的成交。',
  'ref_fee-total':'手续费合计',daily_completed:'已完成',daily_failed:'失败',REVIEW_INTERRUPTED:'复盘已中断'
});
Object.assign(en,{
  NOT_SHORTLISTED:'Not selected for holdout.',NO_HOLDOUT:'No separate holdout period is available.',
  NO_HOLDOUT_SCORE:'No holdout score was recorded.',DIRECTION_NOT_REPRODUCED:'The direction did not hold in the later period.',
  candidateFailures:'Unscored candidates in the latest generation',firstFailure:'First execution failure',omittedFactors:'Factors omitted from the build',
});
Object.assign(zh,{
  NOT_SHORTLISTED:'未进入留出名单。',NO_HOLDOUT:'没有可用的独立留出期。',NO_HOLDOUT_SCORE:'没有可用的留出期评分。',
  DIRECTION_NOT_REPRODUCED:'发现期的信号方向在留出期不成立。',candidateFailures:'最近一代未评分的候选',
  firstFailure:'首次执行失败',omittedFactors:'生成策略时跳过的因子',
});
