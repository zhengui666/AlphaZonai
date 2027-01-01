#!/usr/bin/env node
import {readFile, writeFile} from 'node:fs/promises';
import {randomUUID} from 'node:crypto';
import {setTimeout as sleep} from 'node:timers/promises';

const contract=4;
const defaults={url:'http://127.0.0.1:8787',timeout:10000};
const requestTimeout=path=>path==='/api/literature'?60000:path==='/api/strategy-targets'?35000:defaults.timeout;
const uuid=/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const arg=(type,description,required=false,rules={})=>({type,description,required,...rules});
const pick=(description,values,required=false)=>arg('string',description,required,{enum:values});
const integer=(description,min=1,max=Number.MAX_SAFE_INTEGER,required=false)=>arg('integer',description,required,{min,max});
const callId=arg('string','Logical Codex call ID.',true);
const study=arg('uuid','Native study UUID. Use a new ID for each generation or replay.',true);
const fromReplay=arg('uuid','Original replay UUID.');
const reportId=arg('uuid','Performance report UUID.',true);
const review=arg('uuid','Review UUID.',true);
const target=arg('string','Target ID from strategies targets.',true);
const start=arg('date','UTC start date, inclusive (YYYY-MM-DD).',true);
const end=arg('date','UTC end date, exclusive (YYYY-MM-DD).',true);
const file=arg('file','Read UTF-8 from a file or use - for stdin.');
const query=arg('string','Public English keywords for papers and institutional reports.',true);
const basis=arg('file','JSON with selectedBy replay IDs, externalEnd, incomplete and, for generation or research, contextReplays.');
const inputs={id:study,query,'basis-file':basis,'literature-limit':integer('Primary paper limit (default 2).',1,12),'brief-file':{...file,required:true},'config-file':{...file,required:true}};
const cashExecution=arg('boolean','Include the native historical cash strategy on the same decisions.');
const calendar={target,start,end,execute:cashExecution,generations:integer('Maximum generations (default 3).'),
  'search-file':arg('file','Portfolio search JSON with objective, constraints, branches and optional additionalGroups (one-based), rankWeights, holdoutControls (members, leaveOneOut, equalWeight), stability, validationStart and holdoutStart.')};
const output=arg('file','New file for the raw JSON export.');
const waiting={'wait-ms':integer('Maximum wait in milliseconds (default 30000).',1,2147483647),
  'interval-ms':integer('Polling interval in milliseconds (default 1000).',1,2147483647)};
const researchProfiles=['lead','research','coder','diagnostician','reviewer','translator'];
const settingsFields={
  model:['action','key','profile','connection','model','effort','serviceTier'],
  nautilus:['python','targets','targetsRevision','strategyToken'],
  review:['enabled','time','language','objective'],
  data:['catalog','stateDir','host','port','accessTeam','accessAud'],
};
const commands={
  id:{description:'Generate a request UUID locally.',options:{}},
  doctor:{description:'Inspect the advertised models, strategy targets and strategy-write availability.',options:{}},
  'settings get':{description:'Read settings locally or through Cloudflare Access.',method:'GET',path:'/api/settings',auth:'cloudflare-access',
    options:{profile:pick('Show effective settings for one model role.',researchProfiles)}},
  'settings set':{description:'Update one settings section locally or through Cloudflare Access.',method:'POST',path:'/api/settings/:section',auth:'cloudflare-access',
    fields:settingsFields,modelActions:['connect-api-key','disconnect-api-key','start-chatgpt-login','cancel-chatgpt-login','disconnect-chatgpt','set-default','set-profile','clear-profile','save-provider','delete-provider','set-routing'],researchProfiles,
    options:{section:pick('Settings section.',Object.keys(settingsFields),true),file:arg('file','JSON object containing the fields to change. Use - for stdin.',true)}},
  'models list':{description:'List Codex connections, model IDs, reasoning efforts and service tiers.',method:'GET',path:'/api/models',options:{}},
  runtime:{description:'Inspect Codex runtime health and queues.',method:'GET',path:'/api/runtime',options:{}},
  'calls list':{description:'List logical Codex calls.',method:'GET',path:'/api/model-calls',auth:'strategy',options:{}},
  'calls show':{description:'Inspect one call and its attempts.',method:'GET',path:'/api/model-calls/:id',auth:'strategy',options:{id:callId}},
  'calls resolve':{description:'Fail a blocked call or authorize one extra attempt with possible duplicate charges.',method:'POST',path:'/api/model-calls/:id/resolve',auth:'strategy',
    options:{id:callId,action:pick('Accept possible duplicate charges with retry, or fail this call.',['retry','fail'],true)}},
  'literature doi':{description:'Read one Crossref paper by DOI without starting research.',method:'POST',path:'/api/literature',auth:'strategy',
    options:{doi:arg('string','Bare DOI, for example 10.1371/journal.pone.0000308.',true),before:arg('date','Exclusive publication cutoff (YYYY-MM-DD).')}},
  'literature arxiv':{description:'Search the official arXiv feed and read dated preprints without starting research.',method:'POST',path:'/api/literature',auth:'strategy',
    options:{query,before:arg('date','Exclusive version cutoff (YYYY-MM-DD).')}},
  'literature search':{description:'Retrieve papers and institutional reports without starting research.',method:'POST',path:'/api/literature',auth:'strategy',
    options:{query,before:arg('date','Exclusive publication cutoff (YYYY-MM-DD).')}},
  'studies research':{description:'Search literature, generate and replay successive native factors on consecutive date windows.',method:'POST',path:'/api/studies',auth:'strategy',
    options:{...inputs,...calendar,
      'fixed-generations':arg('boolean','Run the requested number of generations even if the diagnosis recommends stopping.')}},
  'studies schedule':{description:'Preview research windows from the target calendar without starting a study.',
    method:'GET',path:'/api/strategy-targets',options:calendar},
  'studies generate':{description:'Generate one reusable Nautilus factor with Codex. No orders or replay.',method:'POST',path:'/api/studies',auth:'strategy',
    options:{...inputs,target:arg('string','Read target inputs and execution settings for code generation only.'),
      'for-account':arg('boolean','Design for a later historical account replay. Does not run it.'),
      parents:arg('string','Comma-separated parent factor UUIDs.'),
      feedback:arg('string','Comma-separated completed parent replay UUIDs to inform the child.'),
      'research-end':arg('date','Exclusive end of research inputs (YYYY-MM-DD).',true)}},
  'studies import':{description:'Save a trusted local Nautilus factor without calling a model. Requires server opt-in.',method:'POST',path:'/api/studies/import',auth:'strategy',
    options:{id:study,title:arg('string','Factor title.',true),'source-file':{...file,required:true},'config-file':{...file,required:true},
      'research-end':arg('date','Exclusive end of research inputs (YYYY-MM-DD).',true)}},
  'studies replay':{description:'Replay saved Nautilus factors with a shared decision clock on a local historical target.',method:'POST',path:'/api/studies',auth:'strategy',
    options:{id:study,factors:arg('string','Comma-separated factor UUIDs, one for each saved definition.',true),target,start,end,
      execute:cashExecution,'from-replay':fromReplay,'rank-weights':arg('string','Comma-separated positive integer signal weights.'),
      'basis-file':basis,'paired-observation':arg('boolean','Observe two unweighted factors (baseline first) on the same QuoteTick clocks, without orders.'),
      retrospective:arg('boolean','Label previously examined dates and allow replay before the research cutoff.')}},
  'studies rerun':{description:'Read an existing replay and resubmit its factors, target, dates and modes under a new ID.',method:'POST',path:'/api/studies',auth:'strategy',
    options:{id:study,'from-replay':{...fromReplay,required:true}}},
  'studies compare':{description:'Compare two completed historical replays without starting another job.',method:'GET',path:'/api/compare/:baseline/:id',
    options:{baseline:arg('uuid','Baseline replay UUID.',true),id:arg('uuid','Candidate replay UUID.',true),output}},
  'papers list':{description:'List saved papers and reports with research notes and linked factors.',method:'GET',path:'/api/papers',options:{}},
  'factors list':{description:'List ready Nautilus factors with generations, relatives and replay IDs.',method:'GET',path:'/api/factor-library',options:{}},
  'studies list':{description:'List native factor definitions and replay jobs.',method:'GET',path:'/api/studies',
    options:{q:arg('string','Find a title, public query or ID.'),limit:integer('Page size.',1,500),before:integer('Previous page next cursor.')}},
  'studies get':{description:'Read the native definition or historical replay report.',method:'GET',path:'/api/studies/:id',options:{id:study,output}},
  'studies wait':{description:'Wait for a native factor or historical replay to finish.',method:'GET',path:'/api/studies/:id',options:{id:study,output,...waiting}},
  'strategies targets':{description:'Inspect local targets, schedules, input streams, fees, latency and strategy-write availability.',method:'GET',path:'/api/strategy-targets',
    options:{target:arg('string','Include the full session calendar for this target only.')}},
  'performance import':{description:'Import a Nautilus paper or live performance report.',method:'POST',path:'/api/performance',auth:'strategy',options:{'report-file':{...file,required:true}}},
  'performance list':{description:'List imported performance reports.',method:'GET',path:'/api/performance',options:{}},
  'performance show':{description:'Read a performance report and its trades.',method:'GET',path:'/api/performance/:id',options:{id:reportId}},
  'performance review':{description:'Review up to eight distinct paper or live reports, or read native fee totals without a model.',method:'POST',path:'/api/performance/reviews',auth:'strategy',options:{
    id:reportId,kind:pick('Question (default), full review or fee totals without a model.',['question','full','fees']),
    date:arg('date','Shanghai trading day, only for fee totals.'),with:arg('string','Up to seven other distinct report UUIDs, separated by commas.'),review,
    objective:arg('string','Review focus. Defaults to the objective in review settings.'),language:pick('Defaults to the language in review settings.',['zh-CN','en']),
  }},
  'performance review-list':{description:'List AI performance review IDs and the daily schedule status.',method:'GET',path:'/api/performance/reviews',options:{}},
  'performance review-wait':{description:'Wait for completion, failure or a blocked review.',method:'GET',path:'/api/performance/reviews/:review',options:{review,...waiting}},
  'performance review-show':{description:'Read the status and findings of an AI performance review.',method:'GET',path:'/api/performance/reviews/:review',options:{review}},
};
const globalOptions={
  url:arg('url','Service origin (default '+defaults.url+').'),
  'token-file':arg('file','Cloudflare Access JWT for remote settings, strategy token for literature, study and performance requests. Use - for stdin.'),
  'timeout-ms':integer('Per-request timeout in milliseconds (60000 for literature, 35000 for the full target list, otherwise 10000).',1,2147483647),
  'dry-run':arg('boolean','Preview a POST without making a request or sending credentials.'),
  format:pick('Output format (default json).',['json','text']),
  pretty:arg('boolean','Indent the JSON response.'),
};
class CliError extends Error {
  constructor(code,message,exit=2,extra={}){
    super(message); this.code=code; this.exit=exit; this.extra=extra;
  }
}
const usage=(message,field,reason)=>new CliError('USAGE',message,2,{field,reason});
const report=(json,pretty)=>JSON.stringify(json,null,pretty?2:0)+'\n';
function discovery(name){
  const group=Object.fromEntries(Object.entries(commands).filter(([key])=>key.startsWith(name+' ')));
  if(name&&Object.keys(group).length)return {contract,globalOptions,commands:group};
  if(name&&!Object.hasOwn(commands,name))throw usage('Unknown command; run alphazonai schema.');
  return {contract,globalOptions,
    output:{success:'One JSON object on stdout. Exit 0.',error:'One JSON object on stderr and a nonzero exit code. Stdout stays empty.',admission:'HTTP 202 acknowledges submission. Use meta.reconcile to check status.'},
    ...(name?{command:name,...commands[name]}:{commands})};
}
function parse(argv){
  const params=[];
  const raw=Object.create(null);
  for(let i=0;i<argv.length;i++){
    const a=argv[i];
    if(!a.startsWith('--')){params.push(a);continue;}
    const split=a.indexOf('=');
    const k=split<0?a.slice(2):a.slice(2,split);
    if(Object.hasOwn(raw,k))throw usage('Duplicate option --'+k+'.');
    // Null-prototype map prevents option names overwriting object behavior.
    const flag=['help','version'].includes(k)||globalOptions[k]?.type==='boolean'||Object.values(commands).some(c=>c.options[k]?.type==='boolean');
    if(flag){if(split!==-1)throw usage('--'+k+' does not take a value.');raw[k]=true;}
    else{
      const v=split===-1?argv[++i]:a.slice(split+1);
      if(v===undefined||(split===-1&&v.startsWith('--')))throw usage('Missing value for --'+k+'.');
      raw[k]=v;
    }
  }
  const selected=params.join(' ');
  const schema=params[0]==='schema'||raw.help||params[0]==='help'||!params.length;
  if(raw.format!==undefined && !globalOptions.format.enum.includes(raw.format))throw usage('Choose json or text.','format');
  if(raw.format==='text'&&raw.pretty)throw usage('--pretty requires JSON output.');
  if(raw.version||selected==='version'){
    if((raw.version&&params.length)||Object.keys(raw).some(k=>!['version','pretty','format'].includes(k)))throw usage('--version accepts --pretty or --format.');
    return {name:'version',raw};
  }
  if(schema){
    if(Object.keys(raw).some(x=>!['help','pretty','format'].includes(x)))throw usage('Schema accepts --pretty or --format.');
    return {name:'schema',raw,selected:(params[0]==='schema'||params[0]==='help')?params.slice(1).join(' '):selected};
  }
  const spec=Object.hasOwn(commands,selected)&&commands[selected];
  if(!spec)throw usage('Unknown command; run alphazonai schema.');
  const opt={...globalOptions,...spec.options};
  for(const [k,v] of Object.entries(raw)){
    if(!Object.hasOwn(opt,k))throw usage('Unknown option --'+k+' for '+selected+'.');
    const type=opt[k].type;
    if(type==='uuid'&&!uuid.test(v))throw usage('--'+k+' must be a lower-case UUID.');
    if(type==='date'&&(!/^\d{4}-\d{2}-\d{2}$/.test(v)||!Number.isFinite(Date.parse(v))||new Date(v).toISOString().slice(0,10)!==v))throw usage('--'+k+' must be a valid date (YYYY-MM-DD).',k,'INVALID_DATE');
    if(type==='integer'){
      const n=Number(v),rule=opt[k];
      if(!/^-?\d+$/.test(v)||!Number.isSafeInteger(n)||n<rule.min||n>rule.max)
        throw usage('--'+k+' must be an integer from '+rule.min+' through '+rule.max+'.',k,'INVALID_INTEGER');
      raw[k]=n;
    }
    if(opt[k].enum&&!opt[k].enum.includes(v))throw usage('--'+k+' must be one of '+opt[k].enum.join(', ')+'.',k,'UNKNOWN_OPTION');
    if((type==='string'||type==='file'||type==='url')&&!v.trim())throw usage('--'+k+' cannot be empty.');
    if(k.endsWith('-file')&&Object.hasOwn(raw,k.slice(0,-5)))throw usage('Choose one of --'+k+' and --'+k.slice(0,-5)+'.');
  }
  for(const [k,v] of Object.entries(spec.options))if(v.required&&!Object.hasOwn(raw,k))throw usage('Missing --'+k+'.',k,'REQUIRED');
  if(Object.keys(raw).filter(k=>opt[k].type==='file'&&k!=='output'&&raw[k]==='-').length>1)throw usage('Only one input file can use stdin.');
  if(raw.query?.trim().length>300)throw usage('--query can have up to 300 characters.');
  if(raw.start>=raw.end)throw usage('--end must be after --start.');
  if(raw['dry-run']&&spec.method!=='POST')throw usage('--dry-run applies only to write commands.');
  return {name:selected,raw,spec};
}
function baseUrl(raw,settingsWrite=false){
  let u;
  try{u=new URL(raw.url||defaults.url);}catch{throw usage('Invalid AlphaZonai service origin.');}
  const loopback=['127.0.0.1','localhost','[::1]'].includes(u.hostname);
  if(u.username||u.password||u.pathname!=='/'||u.search||u.hash||!(u.protocol==='https:'||(loopback&&u.protocol==='http:')))throw usage('Use an HTTPS origin, or HTTP only on loopback. URLs cannot contain credentials or a path.');
  if(settingsWrite&&!loopback&&!raw['token-file']&&!raw['dry-run'])throw usage('Remote settings updates require a Cloudflare Access application JWT via --token-file.');
  return u.origin;
}
async function readText(raw,k){
  const path=raw[k];
  if(path===undefined)return;
  try{
    if(path!=='-')return await readFile(path,'utf8');
    let s='';process.stdin.setEncoding('utf8');
    for await(const chunk of process.stdin)s+=chunk;
    return s;
  }catch{throw usage('Unable to read --'+k+'.');}
}
async function requestPlan(name,spec,raw){
  const url=baseUrl(raw,name==='settings set');
  let path=spec.path.replace(/:(id|review|section|baseline)/g,(_,key)=>encodeURIComponent(raw[key]));
  if(path==='/api/strategy-targets'&&raw.target)path+='?target='+encodeURIComponent(raw.target);
  function ids(key){
    const values=raw[key].split(',').map(id=>id.trim());
    if(values.some(id=>!uuid.test(id)))throw usage('--'+key+' must contain comma-separated UUIDs.');
    return values;
  }
  let body;
  if(name.startsWith('calls ')){
    if(raw.id==='.'||raw.id==='..')throw usage('Invalid call ID.');
    if(raw.action)body={action:raw.action};
  }else if(name.startsWith('literature ')){
    body={query:raw.query,doi:raw.doi,before:raw.before,source:name==='literature arxiv'?'arxiv':undefined};
  }else if(name==='studies generate'||name==='studies research'){
    const brief=await readText(raw,'brief-file');
    const text=await readText(raw,'config-file');
    let config;
    try{config=JSON.parse(text);}catch{throw usage('--config-file must contain valid JSON.');}
    const common={id:raw.id,brief,config,query:raw.query,literatureLimit:raw['literature-limit']};
    body=name==='studies research'?
      {...common,action:'research',target:raw.target,start:raw.start,end:raw.end,generations:raw.generations??3,execute:!!raw.execute}:
      {...common,action:'generate',researchEnd:raw['research-end'],target:raw.target,execute:raw['for-account']};
    if(raw['search-file']){
      try{body.search=JSON.parse(await readText(raw,'search-file'));}
      catch{throw usage('--search-file must contain valid JSON.');}
    }
    if(raw['fixed-generations'])body.fixedGenerations=true;
    if(raw.parents!==undefined)body.parents=ids('parents');
    if(raw.feedback!==undefined)body.feedback=ids('feedback');
  }else if(name==='studies import'){
    if([raw['source-file'],raw['config-file'],raw['token-file']].filter(value=>value==='-').length>1)
      throw usage('Use stdin for only one of --source-file, --config-file or --token-file.');
    const source=await readText(raw,'source-file'),text=await readText(raw,'config-file');
    let config;
    try{config=JSON.parse(text);}catch{throw usage('--config-file must contain valid JSON.');}
    body={action:'import',id:raw.id,title:raw.title,source,config,researchEnd:raw['research-end']};
  }else if(name==='studies replay'){
    const factors=ids('factors');
    body={action:'replay',id:raw.id,factors,target:raw.target,start:raw.start,end:raw.end,execute:!!raw.execute};
    if(raw['rank-weights'])body.rankWeights=raw['rank-weights'].split(',').map(Number);
    if(raw['paired-observation'])body.pairedObservation=true;
    if(raw.retrospective)body.retrospective=true;
    if(raw['from-replay'])body.fromReplay=raw['from-replay'];
  }else if(name==='studies rerun'){
    if(raw['dry-run'])throw usage('A rerun reads the saved replay. Use studies replay with explicit conditions for an offline preview.');
    const fromReplay=raw['from-replay'];
    const {data}=await request({url:url+'/api/studies/'+fromReplay,method:'GET',timeout:raw['timeout-ms']??defaults.timeout},name,raw);
    if(data?.action!=='replay'||data.id!==fromReplay)throw usage('Choose an existing replay.','from-replay');
    const {factors,target,start,end,execute,retrospective,rankWeights,basis,pairedObservation}=data;
    body={action:'replay',id:raw.id,fromReplay,factors,target,start,end,execute,retrospective,rankWeights,basis,pairedObservation};
  }else if(name==='performance import'||name==='settings set'){
    const flag=name==='performance import'?'report-file':'file';
    const contents=await readText(raw,flag);
    try{body=JSON.parse(contents);}catch{throw usage('--'+flag+' must contain valid JSON.');}
    if(name==='settings set'&&(!body||typeof body!=='object'||Array.isArray(body)||
      Object.keys(body).some(k=>!settingsFields[raw.section].includes(k))))throw usage('Expected a settings object with fields from alphazonai schema settings set.');
    if(name==='settings set'&&raw.section==='model'&&!spec.modelActions.includes(body.action))
      throw usage('Choose a model action from alphazonai schema settings set.','action','UNKNOWN_OPTION');
    if(name==='settings set'&&raw.section==='nautilus'&&(body.targets!==undefined||body.targetsRevision!==undefined)&&
      (!Array.isArray(body.targets)||!Number.isSafeInteger(body.targetsRevision)||body.targetsRevision<0))
      throw usage('Send targets with the targetsRevision returned by settings get.','targetsRevision','REVISION_REQUIRED_WITH_TARGETS');
  }else if(name==='performance review'){
    const others=raw.with?raw.with.split(',').map(value=>value.trim()):[];
    if(others.some(value=>!uuid.test(value)))throw usage('--with must contain comma-separated report UUIDs.');
    if(others.length>7)throw usage('Use at most seven additional reports.','with','TOO_MANY_REPORTS');
    if(others.includes(raw.id))throw usage('The main report is already selected. Remove its ID from --with.','with','DUPLICATE_REPORT');
    if(new Set(others).size!==others.length)throw usage('List each report ID once in --with.','with','DUPLICATE_REPORT');
    if(raw.objective?.length>2000)throw usage('The review question can have up to 2000 characters.','objective','INVALID_TEXT');
    if(raw.date&&raw.kind!=='fees')throw usage('--date requires --kind fees.','date','FEES_ONLY');
    body={id:raw.review,reportIds:[raw.id,...others],kind:raw.kind??'question',date:raw.date};
    for(const key of ['objective','language'])if(raw[key]!==undefined)body[key]=raw[key];
  }
  if(body && name.startsWith('studies ')){
    if(raw['basis-file']){
      const contents=await readText(raw,'basis-file');
      try{body.basis=JSON.parse(contents);}catch{throw usage('--basis-file must contain valid JSON.');}
    }
    const {request:input,invalidInput}=await import('../src/study-input.ts');
    const check=input.safeParse(body);
    if(!check.success){
      const {field,reason}=invalidInput(check.error);
      const option={basis:'basis-file',brief:'brief-file',source:'source-file',config:'config-file',researchEnd:'research-end'}[field]??field;
      const message={config:'Provide a JSON object.',brief:'Provide 1–8000 characters of nonblank text.',
        factors:'List each factor once.',parents:'List each parent once.',feedback:'List each replay once.'}[field];
      throw usage('--'+option+': '+(message??'Invalid value.'),option,reason);
    }
  }
  return {method:spec.method,url:url+path,body,auth:spec.auth,timeout:raw['timeout-ms']??requestTimeout(path)};
}
function recovery(name,raw,body,lastStatus){
  const resource=lookupCommand(name,raw,body);
  if(resource)return {origin:baseUrl(raw),...resource,lastStatus};
}
function lookupCommand(name,raw,body){
  if(name==='calls resolve')return {command:'calls show',id:raw.id,auth:'strategy'};
  if(name==='settings set')return {command:'settings get'};
  if(name.startsWith('studies ')&&raw.id)return {command:'studies get',id:raw.id};
  if(name==='performance import'&&uuid.test(body?.id))return {command:'performance show',id:body.id};
  if(name==='performance review'||name==='performance review-wait')return {command:'performance review-show',review:raw.review};
}
const validCode=value=>typeof value==='string'&&/^[A-Z][A-Z_0-9]{0,79}$/.test(value);
function apiFailure(data,status){
  const code=validCode(data?.code)?data.code:'HTTP_ERROR';
  const field=typeof data?.field==='string'&&/^[A-Za-z][A-Za-z0-9.\[\]_-]{0,79}$/.test(data.field)?data.field:undefined;
  const reason=validCode(data?.reason)?data.reason:undefined;
  const available=data?.params?.available;
  const params=Array.isArray(available)&&available.length<=16&&available.every(v=>typeof v==='string'&&/^[\w-]{1,32}$/.test(v))?{available}:undefined;
  const messages={
    MODEL_CONNECTION_REQUIRED:'This model is available from multiple connections. Set connection in the JSON file for settings set --section model --file FILE.',
    MODEL_LIST_FORBIDDEN:'The credential cannot list models. Check its permissions.',
    MODEL_REQUIRED:'Choose a model or save a default in Settings.',
    MODEL_KEY_INVALID:'The service rejected the API key.',
    MODEL_CONNECTION_FAILED:'Could not reach Codex.',
    SANDBOX_UNAVAILABLE:'Could not start the sandbox. Check Bubblewrap and user namespace permissions.',
    CODEX_BINARY_UNAVAILABLE:'Install the required Codex version and its Linux binaries for this architecture.',
    STUDY_COMPARISON_MISMATCH:'Choose completed replays with the same window, environment and execution mode.',
    STUDY_BASIS_INVALID:'Reference saved replays. Context examples need completed receipts.',
    STRATEGY_BACKTEST_DATES:'Check scheduled sessions. Ordered history requires every UTC date.',
    STUDY_LINEAGE_DATES:'Move --research-end beyond the parent and feedback dates.',
    STUDY_REPLAY_DATES:'Check the factor cutoff and exclusive --end date.',
    STUDY_CONFIG_MISMATCH:'Choose signals with matching settings or replay each separately.',
    STUDY_RESEARCH_DATES:'Choose a window with at least one scheduled session per generation.',
    STRATEGY_PLAN_INVALID:'Check the target schedule and input streams with strategies targets.',
    TARGETS_CHANGED:'The target list changed. Read settings again and merge your edits before saving.',
    DUPLICATE_REPORT:'Choose each report only once.',
    INVALID_INTEGER:'Use an integer within the allowed range.',
    UNKNOWN_FIELD:'Remove the unrecognized field.',
    SERVICE_TIER_UNSUPPORTED:'The selected model does not support that service tier.',
    EFFORT_UNSUPPORTED:'The selected model does not support that reasoning level.',
  };
  const message=(field?field+' — ':'')+(messages[reason]??messages[code]??(reason??(code==='HTTP_ERROR'?'HTTP '+status:code)).toLowerCase().replaceAll('_',' '));
  return {code,message:message+(params?' Available choices: '+params.available.join(', ')+'.':''),field,reason,params};
}
async function request(req,name,raw,waitSignal){
  const headers={Accept:'application/json'};
  if(req.body!==undefined)headers['Content-Type']='application/json';
  if(req.auth&&raw['token-file']){
    const token=(await readText(raw,'token-file')).trim();
    if(!token||/[\r\n]/.test(token))throw usage('--token-file must contain a single token.');
    if(req.auth==='cloudflare-access'){
      if(!/^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/.test(token))throw usage('--token-file must contain a Cloudflare Access application JWT.');
      headers.Cookie='CF_Authorization='+token;
    }else headers.Authorization='Bearer '+token;
  }
  const write=req.method==='POST'&&!name.startsWith('literature ');
  const state=write?{outcome:'unknown',reconcile:recovery(name,raw,req.body)}:{};
  const timeout=AbortSignal.timeout(req.timeout);
  const signal=waitSignal?AbortSignal.any([waitSignal,timeout]):timeout;
  let response,data;
  try{
    response=await fetch(req.url,{method:req.method,headers,body:req.body===undefined?undefined:JSON.stringify(req.body),
      redirect:'error',signal});
    data=await response.json();
  }catch(error){
    if(signal.aborted)throw new CliError('REQUEST_TIMEOUT','The request timed out.',4,state);
    if(error instanceof SyntaxError)throw new CliError('INVALID_RESPONSE','Expected JSON from the service.',4,{httpStatus:response?.status,...state});
    throw new CliError('TRANSPORT',write?'No reply received. Check the request ID before submitting again.':'Unable to read the service response.',4,state);
  }
  if(!response.ok){
    const {code,message,...detail}=apiFailure(data,response.status);
    const extra={httpStatus:response.status,...detail,...(response.status>=500?state:{})};
    const retry=response.headers.get('Retry-After');
    if(Number.isSafeInteger(data?.retryAfterMs)&&data.retryAfterMs>=0)extra.retryAfterMs=data.retryAfterMs;
    else if(retry&&/^\d+$/.test(retry))extra.retryAfterMs=Number(retry)*1000;
    else if(retry&&Number.isFinite(Date.parse(retry)))extra.retryAfterMs=Math.max(0,Date.parse(retry)-Date.now());
    if(response.status===401&&req.auth)extra.hint='Supply the configured '+req.auth+' token with --token-file.';
    if(['MODEL_UNKNOWN','EFFORT_UNSUPPORTED','SERVICE_TIER_UNSUPPORTED'].includes(code))extra.hint='Run alphazonai models list to see available options.';
    throw new CliError(code,message,3,extra);
  }
  return {data,status:response.status};
}
async function waitForRecord(req,name,raw){
  const duration=raw['wait-ms']??30000;
  const deadline=performance.now()+duration;
  const signal=AbortSignal.timeout(duration);
  let lastStatus;
  function done(record){
    if(typeof record?.status!=='string')throw new CliError('INVALID_RESPONSE','The status response has no status.',4);
    lastStatus=record.status;
    if(lastStatus==='blocked'){
      const reason=record.blockedReason??record.error;
      throw new CliError(validCode(reason)?reason:'OPERATION_BLOCKED','The operation is blocked. Check the saved record before retrying.',3,
        {callId:record.blockedCallId});
    }
    if(lastStatus==='failed'){
      const code=validCode(record.error)?record.error:'OPERATION_FAILED';
      throw new CliError(code,'The operation failed. Read the saved record for details.',3);
    }
    if(name==='studies wait')return lastStatus==='ready'||lastStatus==='completed';
    return lastStatus==='completed';
  }
  const expired=()=>signal.aborted||performance.now()>=deadline;
  try{
    while(!expired()){
      const response=await request(req,name,raw,signal);
      if(expired())break;
      if(done(response.data))return response;
      const remaining=deadline-performance.now();
      if(remaining>0)await sleep(Math.min(remaining,raw['interval-ms']??1000),undefined,{signal});
    }
  }catch(error){
    if(!expired()){
      if(error instanceof CliError)Object.assign(error.extra,{lastStatus,reconcile:recovery(name,raw,null,lastStatus)});
      throw error;
    }
  }
  throw new CliError('WAIT_TIMEOUT','Still waiting. Check the saved ID to continue.',5,{lastStatus,reconcile:recovery(name,raw,null,lastStatus)});
}
function targetList(targets){
  return targets.map(t=>{
    if(!t.summary)return t;
    const {dates,...info}=t.summary;
    return {...t,summary:{...info,sessions:dates.length,first:dates[0],last:dates.at(-1)}};
  });
}
async function execute({name,raw,spec,selected}){
  if(name==='schema')return {data:discovery(selected),meta:{}};
  if(name==='version')return {data:{contract},meta:{}};
  if(name==='id')return {data:{id:randomUUID()},meta:{}};
  if(name==='doctor'){
    const origin=baseUrl(raw);
    const [models,targets]=await Promise.all(['/api/models','/api/strategy-targets'].map(path=>
      request({url:origin+path,method:'GET',timeout:raw['timeout-ms']??requestTimeout(path)},name,raw)));
    return {data:{origin,models:models.data.models,targets:targetList(targets.data.targets),strategyWritesEnabled:targets.data.enabled},meta:{}};
  }
  const req=await requestPlan(name,spec,raw);
  if(name==='studies list'){
    const url=new URL(req.url);
    for(const k of ['q','limit','before'])if(raw[k]!==undefined)url.searchParams.set(k,raw[k]);
    if(raw.format==='text')url.searchParams.set('compact','1');
    req.url=url.href;
  }
  if(raw['dry-run']){
    const preview=name==='settings set'?{fields:Object.keys(req.body)}:{body:req.body};
    return {data:{method:req.method,url:req.url,...preview,auth:req.auth},meta:{dryRun:true}};
  }
  const {data,status}=name.endsWith(' wait')||name==='performance review-wait'?await waitForRecord(req,name,raw):await request(req,name,raw);
  let result=data;
  if(name==='studies schedule'){
    const {target,start,end,generations=3}=raw;
    const env=data.targets.find(t=>t.id===target)?.summary;
    if(!env||env.error)throw usage(env?.error??'STRATEGY_TARGET_MISSING','target');
    const {windowError,scheduledWindows}=await import('../src/windows.ts');
    const issue=windowError(env,start,end,!!raw.execute,generations);
    if(issue)throw usage(issue,'start');
    let search;
    if(raw['search-file']){
      const {portfolioSearch}=await import('../src/study-input.ts');
      try{search=portfolioSearch.parse(JSON.parse(await readText(raw,'search-file')));}
      catch{throw usage('Provide a portfolio search JSON object.','search-file');}
      if(env.observationOnly||!env.inputs.includes('QuoteTick'))throw usage('STRATEGY_PLAN_INVALID','target');
      if(search.stability&&!raw.execute)throw usage('Stability requires an account replay. Add --execute.','execute');
      if(search.rankWeights&&search.rankWeights.length!==search.branches)throw usage('Supply one rank weight per branch.','search-file');
    }
    let windows;
    try{windows=scheduledWindows(start,end,generations,env.dates,search);}
    catch{throw usage('Check the split dates, sessions per round and minimum active days per block.','start');}
    result={target,windows:windows.map((w,i)=>({...w,stage:i<generations?'development':i===generations?'validation':'holdout'}))};
  }
  if(name==='strategies targets')result={...data,targets:raw.target?data.targets.filter(t=>t.id===raw.target):targetList(data.targets)};
  if(name==='settings get'&&raw.profile&&data.writable){
    const override=data.model.profiles?.[raw.profile];
    result={profile:raw.profile,inherited:!override,choice:override??data.model.inherited?.[raw.profile]??data.model.defaults};
  }
  if(raw.output){
    try{await writeFile(raw.output,JSON.stringify(result,null,2)+'\n',{flag:'wx',mode:0o600});}
    catch(e){
      if(e?.code==='EEXIST')throw new CliError('OUTPUT_EXISTS','The artifact output file already exists.',2);
      throw new CliError('OUTPUT_WRITE_FAILED','Could not write the artifact to the requested output file.',2);
    }
    return {data:{path:raw.output},meta:{httpStatus:status}};
  }
  return {data:result,meta:{httpStatus:status,...(status===202?{accepted:true,reconcile:recovery(name,raw,req.body,result?.status)}:{})}};
}
function nextRead(r){
  if(!r)return '';
  return '\nCheck: alphazonai '+r.command+(r.id?' --id '+r.id:r.review?' --review '+r.review:'')+
    ' --url '+r.origin+(r.auth?' --token-file FILE':'');
}

function renderText(name,{data:d,meta}){
  const lines=[];
  if(name==='schema'){
    if(d.commands){
      lines.push('alphazonai <command> [options]');
      for(const [key,c] of Object.entries(d.commands))lines.push(key.padEnd(26)+c.description);
      lines.push('Use alphazonai <command> --help --format text for options.');
    }else{
      lines.push('alphazonai '+d.command,d.description);
      for(const [k,v] of Object.entries(d.options))lines.push('--'+k+(v.required?' * ':'   ')+v.description);
    }
    lines.push('Global options: '+Object.keys(globalOptions).map(k=>'--'+k).join(' '));
  }else if(meta.dryRun){
    lines.push('Offline preview · environment and saved IDs unchecked',d.method+' '+d.url,JSON.stringify(d.fields??d.body,null,2));
  }else if(d?.path)lines.push(d.path);
  else if(name==='id')lines.push(d.id);
  else if(name==='version')lines.push('Contract '+d.contract);
  else if(name==='doctor'||name==='strategies targets'){
    if(name==='doctor')lines.push(d.origin,'Strategy writes: '+d.strategyWritesEnabled,'Models: '+d.models.length);
    for(const {id,label,summary:s} of d.targets)lines.push([id,label,s?.error??[
      s?.inputs?.join('/'),s?.first??s?.dates?.[0],s?.last??s?.dates?.at(-1),
      (s?.sessions??s?.dates?.length??'—')+' scheduled',s?.barSpecs?.join('/'),s?.exitRule&&'exit '+s.exitRule,
      s?.postOnlyEntry&&'post-only entry',s?.fee].filter(Boolean).join(' · ')].join('  '));
    if(!d.targets.length)lines.push('No targets found.');
  }else if(name==='studies schedule'){
    for(const w of d.windows)lines.push(w.stage+'  ['+w.start+', '+w.end+') UTC  '+w.sessions+' sessions');
  }else if(name==='studies compare'){
    const c=d.comparison;
    if(!d.environmentKnown)lines.push('Environment revision unknown');
    if(!d.sameConfig)lines.push('Signal settings differ');
    for(const [k,v] of Object.entries(c))if(k!=='daily')lines.push(k+'  '+(v==null?'—':typeof v==='object'?JSON.stringify(v):v));
  }else if(name.startsWith('studies ')){
    for(const row of d.studies??[d]){
      lines.push([row.id,row.status,row.action,row.title??row.query,row.target,
        row.start&&'['+row.start+', '+row.end+') UTC',row.retrospective&&'retrospective',row.error].filter(Boolean).join('  '));
      if(row.search)lines.push('Branches '+(row.branchIds?.length??0)+' · Validation groups '+(row.validationIds?.length??0));
      else if(row.rounds)lines.push('Rounds '+row.rounds.length+'/'+row.generations);
      const b=row.basisSummary;
      if(b)lines.push([(row.action==='research'?'Initial inputs before ':'Known inputs before ')+b.end+' UTC',b.incomplete&&'incomplete',b.retrospective&&'retrospective',
        b.contextReplays.length+' context',b.selectedBy.length+' used'].filter(Boolean).join(' · '));
      if(row.diagnosis&&!d.studies)lines.push((row.search?'Validation · ':'')+row.diagnosis);
      const short=row.environment?.optionStructure==='secured_put'||!!row.receipt?.metrics?.study?.rank?.bidToAsk;
      const direction=short?'bidToAsk':'askToBid';
      const metric=m=>!m?'':row.execute?' · Net USD '+(m.netPnl??'—')+' · Filled orders '+(m.filledOrders??'—'):
        ' · '+direction+' Rank IC '+(m[direction]?.rankIC??'—');
      if(row.holdoutReplay)lines.push('Holdout '+row.holdoutReplay+metric(row.holdoutMeasured));
      const selected=row.holdoutBasis;
      if(selected)lines.push(['Portfolio selected using inputs before '+selected.end+' UTC',selected.incomplete&&'incomplete',
        selected.retrospective&&'retrospective',selected.selectedBy.length+' used'].filter(Boolean).join(' · '));
      for(const [id,c] of Object.entries(row.holdoutComparisons??{})){
        const delta=row.execute?'netDelta':short?'bidToAskICDelta':'rankICDelta';
        const unit=row.execute?'net USD':direction+' Rank IC';
        lines.push([id,c.roles.join(', ')+metric(c.measured),c.error??'Main minus control '+unit+' '+(c.comparison?.[delta]??'—')].join(' · '));
      }
      if(row.verdict&&!d.studies)lines.push('Holdout verdict · '+row.verdict.outcome+' · '+row.verdict.reason);
      for(const u of row.usage??[]){
        const inputs=u.measuredInputTokens??(u.measured===u.recorded?u.inputTokens:0);
        const coverage=inputs?(100*u.cachedInputTokens/inputs).toFixed(1)+'%':'—';
        lines.push([u.purpose,u.model,u.hits+'/'+u.measured+' cache hits',coverage+' input cached',
          (inputs?inputs-u.cachedInputTokens:'—')+' uncached',u.attempts-u.measured+' unmeasured'].join(' · '));
      }
      const m=row.receipt?.metrics?.study;
      if(m){
        if(row.receipt.nautilus)lines.push('NautilusTrader '+row.receipt.nautilus);
        const {receiverMs,replayMs,reportMs}=row.receipt.metrics;
        if(row.reusedReplay)lines.push('Reused receipt '+row.reusedReplay);
        else if(receiverMs!=null)lines.push(['Receiver '+Math.round(receiverMs)+' ms',replayMs!=null&&'Replay '+Math.round(replayMs)+' ms',
          reportMs!=null&&'Report '+Math.round(reportMs)+' ms'].filter(Boolean).join(' · '));
        const p=m.factor?.pairedObservation;
        const selectionOnly=p?.mark==='selectionOnly'||m.rank?.scope==='selection_only';
        if(p)lines.push('Both '+p.both+' · Baseline only '+p.baselineOnly+' · Candidate only '+p.candidateOnly+
          (selectionOnly?'':' · Priced pairs '+p.pairedPriced+' · Candidate minus baseline '+(p.meanDeltaBp??'—')+' bp'));
        lines.push((p?'Candidate selected ':'Selected ')+(m.factor?.selected??'—')+
          (selectionOnly?' · No joint credit spread return':' · '+direction+' Rank IC '+(m.rank?.[direction]?.rankIC??'—')));
        if(m.sessions)lines.push('Closing balance USD '+(m.sessions.sessions&&!m.sessions.invalidSessions?.length?m.sessions.latestBalance??'—':'—'));
      }
    }
    if(!lines.length)lines.push('No studies found.');
  }else if(meta.accepted)lines.push(d.id);
  else lines.push(JSON.stringify(d,null,2));
  if(meta.accepted)lines.push('Accepted'+nextRead(meta.reconcile));
  return lines.join('\n').replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g,'')+'\n';
}

const textOutput=process.argv.slice(2).some((a,i)=>a==='--format=text'||(a==='--format'&&process.argv[i+3]==='text'));
let pretty=process.argv.includes('--pretty');
try{
  const parsed=parse(process.argv.slice(2));
  pretty=parsed.raw.pretty??false;
  const result=await execute(parsed);
  process.stdout.write(textOutput?renderText(parsed.name,result):report({ok:true,contract,...result},pretty));
}catch(error){
  const fail=error instanceof CliError?error:new CliError('CLI_ERROR','The command could not be completed.',1);
  process.stderr.write(textOutput?[fail.code,fail.message,fail.extra.hint,fail.extra.callId,nextRead(fail.extra.reconcile)]
    .filter(Boolean).join(' ').replace(/[\x00-\x09\x0b-\x1f\x7f-\x9f]/g,'')+'\n':report({ok:false,contract,error:{code:fail.code,message:fail.message,...fail.extra}},pretty));
  process.exitCode=fail.exit;
}
