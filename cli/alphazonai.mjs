#!/usr/bin/env node
import {readFile, writeFile} from 'node:fs/promises';
import {randomUUID} from 'node:crypto';
import {setTimeout as sleep} from 'node:timers/promises';

const contract=3;
const defaults={url:'http://127.0.0.1:8787',timeout:10000};
const uuid=/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const arg=(type,description,required=false,rules={})=>({type,description,required,...rules});
const pick=(description,values,required=false)=>arg('string',description,required,{enum:values});
const integer=(description,min=1,max=Number.MAX_SAFE_INTEGER,required=false)=>arg('integer',description,required,{min,max});
const id=arg('uuid','Existing research run UUID.',true);
const callId=arg('string','Logical Codex call ID.',true);
const callAuth=pick('Use the token for the owning operation (default agent).',['agent','strategy']);
const strategy=arg('uuid','Strategy build UUID.',true);
const study=arg('uuid','Native study UUID. Use a new ID for each generation or replay.',true);
const reportId=arg('uuid','Performance report UUID.',true);
const review=arg('uuid','Review UUID.',true);
const target=arg('string','Target ID from strategies targets.',true);
const start=arg('date','UTC start date, inclusive (YYYY-MM-DD).',true);
const end=arg('date','UTC end date, exclusive (YYYY-MM-DD).',true);
const file=arg('file','Read UTF-8 from a file or use - for stdin.');
const output=arg('file','New file for the raw JSON export.');
const waiting={'wait-ms':integer('Maximum wait in milliseconds (default 30000).',1,2147483647),
  'interval-ms':integer('Polling interval in milliseconds (default 1000).',1,2147483647)};
const mode=pick('Scoring mode.',['time_series','cross_sectional']);
const evaluationId=arg('uuid','Measurement UUID.',true);
const market={
  start:arg('string','Inclusive Nautilus timestamp.',true),end:arg('string','Exclusive Nautilus timestamp.',true),
  horizon:integer('Forward-return horizon in minutes (default 5).'),
  'data-file':arg('file','Native Nautilus catalog query as JSON. Use - for stdin.'),
  'instrument-field':arg('string','Source column identifying each instrument.'),
  'target-field':arg('string','Time-series price field or bar.open_to_close. Scheduled Bar panels require close or bar.open_to_close. Quote panels default to midpoint returns, or use quote.ask_to_bid for the later bid divided by the current ask minus one.'),
  'max-label-age-seconds':integer('Maximum seconds from the last price to the requested horizon. Zero requires an exact match.',0),
};
const factorClock={
  'warmup-seconds':integer('Load unscored native history before each scoring window. Quote panels use it for event_signal_ functions only.'),
  'label-clock-file':arg('file','JSON array of strictly increasing Unix nanosecond strings. Use --max-label-age-seconds 0 for the exact next Bar within --horizon minutes. Cross-sectional scoring uses simultaneous scheduled releases. Use - for stdin.'),
  'decision-roster-file':arg('file','Cross-sectional JSON roster of eligible [fromNs,endExclusiveNs) ranges by instrument. Scheduled Bars support decisionClockNs and an optional private quoteAudit with entryDelaySeconds for paired entry times. Use - for stdin.'),
  'decision-interval-seconds':integer('Decision interval for quote panels or optional time-series midpoint diagnostics (default 60 seconds).'),
  'max-quote-age-seconds':integer('Maximum quote age in seconds (default one decision interval).'),
};
const units=arg('string','JSON object of verified units by field name, scoped to this catalog selection.');
const researchProfiles=['lead','research','coder','reviewer'];
const settingsFields={
  model:['action','key','profile','connection','model','effort','serviceTier'],
  nautilus:['python','targets','targetsRevision','strategyToken'],
  review:['enabled','time','language','objective'],
  data:['catalog','factorSources','stateDir','host','port','agentToken','accessTeam','accessAud'],
};
const commands={
  id:{description:'Generate a request UUID locally.',options:{}},
  doctor:{description:'Inspect the advertised models, strategy targets and strategy-write availability.',options:{}},
  'settings get':{description:'Read settings locally or through Cloudflare Access.',method:'GET',path:'/api/settings',auth:'cloudflare-access',
    options:{profile:pick('Show effective settings for one research role.',researchProfiles)}},
  'settings set':{description:'Update one settings section locally or through Cloudflare Access.',method:'POST',path:'/api/settings/:section',auth:'cloudflare-access',
    fields:settingsFields,modelActions:['connect-api-key','disconnect-api-key','start-chatgpt-login','cancel-chatgpt-login','disconnect-chatgpt','set-default','set-profile','clear-profile'],researchProfiles,
    options:{section:pick('Settings section.',Object.keys(settingsFields),true),file:arg('file','JSON object containing the fields to change. Use - for stdin.',true)}},
  'models list':{description:'List Codex connections, model IDs, reasoning efforts and service tiers.',method:'GET',path:'/api/models',options:{}},
  runtime:{description:'Inspect Codex runtime health and queues.',method:'GET',path:'/api/runtime',options:{}},
  'calls list':{description:'List logical Codex calls, optionally for a run.',method:'GET',path:'/api/model-calls',auth:'agent',options:{run:{...id,required:false},auth:callAuth}},
  'calls show':{description:'Inspect one call and its attempts.',method:'GET',path:'/api/model-calls/:id',auth:'agent',options:{id:callId,auth:callAuth}},
  'calls resolve':{description:'Fail a blocked call or authorize one extra attempt with possible duplicate charges.',method:'POST',path:'/api/model-calls/:id/resolve',auth:'agent',
    options:{id:callId,auth:callAuth,action:pick('Accept possible duplicate charges with retry, or fail this call.',['retry','fail'],true)}},
  'factors list':{description:'Search saved factor revisions and pinned public definitions.',method:'GET',path:'/api/factor-library',options:{
    q:arg('string','Search names, formulas, sources or revision IDs.'),origin:pick('Source of a revision.',['local','public']),
    validation:pick('Validation status.',['draft','failed','evaluated','eligible']),limit:integer('Page size (default 50).',1,200),
    offset:integer('Number of matching revisions to skip.',0),
  }},
  'factors show':{description:'Read an exact factor definition, its parents, recorded evaluation and available improvement evidence.',method:'GET',path:'/api/factor-library/:revision',options:{
    revision:arg('string','Canonical revision ID from factors list.',true),
  }},
  'factors evaluate':{description:'Measure a saved revision once over the entire period, without a model.',method:'POST',path:'/api/evaluations',auth:'agent',options:{
    id:evaluationId,revision:arg('string','Exact revision ID from factors show.',true),
    'reference-revisions':arg('string','JSON array of up to 32 reference revision IDs in the same scoring mode.'),
    'direction-from':arg('uuid','Earlier measurement that fixed the direction.'),...market,...factorClock,'field-units':units,
  }},
  'events stats':{description:'Count price drops and measure returns at the requested horizon, without a model.',method:'POST',path:'/api/evaluations',auth:'agent',options:{
    id:evaluationId,...market,'drop-threshold':arg('number','Strict drop threshold as a fraction (0.02 for 2%).',true,{exclusiveMin:0,exclusiveMax:1}),
    cooldown:arg('boolean','Ignore new events until the previous event reaches the horizon.'),
  }},
  'evaluations batch':{description:'Measure fixed revisions or events, sharing preparation for identical scopes.',method:'POST',path:'/api/evaluations/batch',auth:'agent',options:{
    file:arg('file','JSON object with items containing complete evaluation requests, each with its own UUID. Use - for stdin.',true),
  }},
  'evaluations list':{description:'List measurements and event studies.',method:'GET',path:'/api/evaluations',options:{}},
  'evaluations show':{description:'Read the scope and result of a measurement.',method:'GET',path:'/api/evaluations/:id',options:{id:evaluationId}},
  'evaluations wait':{description:'Wait for a measurement.',method:'GET',path:'/api/evaluations/:id',options:{id:evaluationId,...waiting}},
  'runs list':{description:'List research runs.',method:'GET',path:'/api/runs',options:{}},
  'runs start':{description:'Explore factors within explicit candidate and model submission limits.',method:'POST',path:'/api/runs',auth:'agent',options:{
    id:arg('uuid','New run UUID from alphazonai id.',true),...market,...factorClock,
    'max-candidates':integer('Candidate limit across all generations.',1,Number.MAX_SAFE_INTEGER,true),
    'max-model-calls':integer('Limit on logical model submissions including reviews and repairs.',1,Number.MAX_SAFE_INTEGER,true),
    'single-model':arg('boolean','Use the selected run model for all roles without changing saved profiles.'),
    'web-research':arg('boolean','Allow public web searches (off by default).'),
    'local-factor-search':arg('boolean','Search local research for relevant factors (off by default).'),
    'evaluation-mode':mode,'field-units':units,
    'benchmark-comparisons':pick('Include every compatible baseline.',['all']),
    'fixed-return-control-lag':integer('Compare to trailing returns over this many prior observations.',2,256),
    'parent-revisions':arg('string','JSON array of up to 32 exact factor revision IDs.'),
    seed:integer('Random seed (default 42).',Number.MIN_SAFE_INTEGER),direction:arg('string','Research question, up to 4000 characters.'),
    'direction-file':file,connection:pick('Connection for --model.',['chatgpt','api-key']),model:arg('string','Model ID. Omit to use saved defaults.'),
    effort:arg('string','Reasoning effort from models list.'),'service-tier':arg('string','Service tier from models list, or auto to clear the preference.'),
    parallel:integer('Optional concurrent candidate limit.'),generations:integer('Maximum generations including the first (default 3).'),
    'plateau-window':integer('Stop after this many generations without progress. Zero disables.',0),
  }},
  'runs get':{description:'Read the full run report.',method:'GET',path:'/api/runs/:id',options:{id}},
  'runs wait':{description:'Wait until the run completes, fails, stops or pauses.',method:'GET',path:'/api/runs/:id',options:{id,...waiting}},
  'runs pause':{description:'Pause before the next generation.',method:'POST',path:'/api/runs/:id/actions',auth:'agent',options:{id}},
  'runs resume':{description:'Continue a paused research run.',method:'POST',path:'/api/runs/:id/actions',auth:'agent',options:{id,'pause-seq':integer('Only resume this pause, using the pauseSeq from runs get.',0)}},
  'runs parallel':{description:'Restore default research scheduling, or set an explicit cap. Slots refill at the next candidate completion.',method:'POST',path:'/api/runs/:id/actions',auth:'agent',options:{id,parallel:integer('Omit for default scheduling, or set a positive candidate cap.')}},
  'runs stop':{description:'Stop this research run and its tasks.',method:'POST',path:'/api/runs/:id/actions',auth:'agent',options:{id}},
  'runs export':{description:'Export elite factors, revision lineage, source definitions and matched benchmark evidence, including held-out results.',method:'GET',path:'/api/runs/:id/export',options:{id,output}},
  'studies generate':{description:'Generate one reusable Nautilus factor with Codex. No orders or replay.',method:'POST',path:'/api/studies',auth:'strategy',
    options:{id:study,'brief-file':{...file,required:true},'config-file':{...file,required:true},'research-end':arg('date','Exclusive end of research inputs (YYYY-MM-DD).',true)}},
  'studies replay':{description:'Replay saved Nautilus factors with a shared decision clock on a local historical target.',method:'POST',path:'/api/studies',auth:'strategy',
    options:{id:study,factors:arg('string','Comma-separated factor UUIDs, one for each saved definition.',true),target,start,end,
      execute:arg('boolean','Include the native historical cash strategy on the same decisions.'),
      retrospective:arg('boolean','Label previously examined dates and allow replay before the research cutoff.')}},
  'studies list':{description:'List native factor definitions and replay jobs.',method:'GET',path:'/api/studies',options:{}},
  'studies get':{description:'Read the native definition or historical replay report.',method:'GET',path:'/api/studies/:id',options:{id:study,output}},
  'studies wait':{description:'Wait for a native factor or historical replay to finish.',method:'GET',path:'/api/studies/:id',options:{id:study,output,...waiting}},
  'strategies targets':{description:'List configured backtest and deployment targets and whether strategy writes are enabled.',method:'GET',path:'/api/strategy-targets',options:{}},
  'strategies build':{description:'Build a strategy from a completed run with elite factors and backtest it in a later window. Reuse the strategy UUID on retry.',method:'POST',path:'/api/runs/:id/strategies',auth:'strategy',options:{id,strategy,target,start,end,'evaluation-mode':mode,'signal-kind':pick('Source signal group.',['continuous','binary']),brief:arg('string','Strategy brief, up to 2000 characters.'),'brief-file':file}},
  'strategies get':{description:'Read the build, or its staging record for --target.',method:'GET',path:'/api/runs/:id?view=strategy&strategy=:strategy',options:{id,strategy,target:{...target,required:false}}},
  'strategies wait':{description:'Wait for validation or failure. Add --target to wait for staging.',method:'GET',path:'/api/runs/:id?view=strategy&strategy=:strategy',options:{id,strategy,target:{...target,required:false},...waiting}},
  'strategies export':{description:'Export a validated strategy package.',method:'GET',path:'/api/runs/:id/strategies?download=:strategy',options:{id,strategy,output}},
  'strategies push':{description:'Stage the validated package on --target. The package stays inactive.',method:'POST',path:'/api/runs/:id/strategies',auth:'strategy',options:{id,strategy,target}},
  'performance import':{description:'Import a Nautilus paper or live performance report.',method:'POST',path:'/api/performance',auth:'strategy',options:{'report-file':{...file,required:true}}},
  'performance list':{description:'List imported performance reports.',method:'GET',path:'/api/performance',options:{}},
  'performance show':{description:'Read a performance report and its trades.',method:'GET',path:'/api/performance/:id',options:{id:reportId}},
  'performance review':{description:'Review up to eight distinct paper or live reports, or total their fees without a model.',method:'POST',path:'/api/performance/reviews',auth:'strategy',options:{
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
  'token-file':arg('file','Cloudflare Access JWT for remote settings, agent token for research writes, strategy token for strategy and performance writes. Use - for stdin.'),
  'timeout-ms':integer('Per-request timeout in milliseconds (default 10000).',1,2147483647),
  'dry-run':arg('boolean','Preview a POST without making a request or sending credentials.'),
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
  if(raw.version){
    if(params.length||Object.keys(raw).some(k=>!['version','pretty'].includes(k)))throw usage('--version only accepts --pretty.');
    return {name:'version',raw};
  }
  if(schema){
    if(Object.keys(raw).some(x=>!['help','pretty'].includes(x)))throw usage('Schema only accepts --pretty.');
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
    if(type==='integer'||type==='number'){
      const n=Number(v),rule=opt[k];
      if(type==='integer'&&(!/^-?\d+$/.test(v)||!Number.isSafeInteger(n)||n<rule.min||n>rule.max))
        throw usage('--'+k+' must be an integer from '+rule.min+' through '+rule.max+'.',k,'INVALID_INTEGER');
      if(type==='number'&&(!/^(?:\d+\.?\d*|\.\d+)(?:e[-+]?\d+)?$/i.test(v)||!(n>rule.exclusiveMin&&n<rule.exclusiveMax)))
        throw usage('--'+k+' must be between '+rule.exclusiveMin+' and '+rule.exclusiveMax+' (exclusive).',k,'OUT_OF_RANGE');
      raw[k]=n;
    }
    if(opt[k].enum&&!opt[k].enum.includes(v))throw usage('--'+k+' must be one of '+opt[k].enum.join(', ')+'.',k,'UNKNOWN_OPTION');
    if((type==='string'||type==='file'||type==='url')&&!v.trim())throw usage('--'+k+' cannot be empty.');
    if(k.endsWith('-file')&&Object.hasOwn(raw,k.slice(0,-5)))throw usage('Choose one of --'+k+' and --'+k.slice(0,-5)+'.');
  }
  for(const [k,v] of Object.entries(spec.options))if(v.required&&!Object.hasOwn(raw,k))throw usage('Missing --'+k+'.',k,'REQUIRED');
  if(Object.keys(raw).filter(k=>opt[k].type==='file'&&k!=='output'&&raw[k]==='-').length>1)throw usage('Only one input file can use stdin.');
  if(['strategies build','studies replay'].includes(selected)&&raw.start>=raw.end)throw usage('--end must be after --start.');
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
const camelCase=key=>key.replace(/-([a-z])/g,(_,letter)=>letter.toUpperCase());
function revisions(raw,key){
  let ids;
  try{ids=JSON.parse(raw[key]);}catch{}
  if(!Array.isArray(ids)||ids.length>32||ids.some(id=>typeof id!=='string'||!id.trim()||id.length>512))
    throw usage('--'+key+' must be a JSON array of up to 32 revision IDs.',key,'INVALID_REVISION_IDS');
  return [...new Set(ids)];
}
// Preserve numeric literals in native queries, including nanosecond timestamps.
const exactNumbers=(_key,value,context)=>typeof value==='number'?JSON.rawJSON(context.source):value;
async function requestPlan(name,spec,raw){
  const url=baseUrl(raw,name==='settings set');
  let path=spec.path.replace(/:(id|strategy|review|revision|section)/g,(_,key)=>encodeURIComponent(raw[key]));
  let body;
  if(name.startsWith('calls ')){
    if(raw.id==='.'||raw.id==='..')throw usage('Invalid call ID.');
    if(raw.run)path+='?run='+raw.run;
    if(raw.action)body={action:raw.action};
  }else if(name==='factors list'){
    const params=new URLSearchParams();
    for(const key of Object.keys(spec.options))if(raw[key]!==undefined)params.set(key,raw[key]);
    if(params.size)path+='?'+params;
  }else if(['runs start','events stats','factors evaluate'].includes(name)){
    body={id:raw.id,start:raw.start,end:raw.end,horizon:raw.horizon??5};
    if(raw['decision-roster-file']!==undefined&&name==='runs start'&&raw['evaluation-mode']!=='cross_sectional')
      throw usage('--decision-roster-file requires --evaluation-mode cross_sectional.','decision-roster-file','CROSS_SECTIONAL_ONLY');
    for(const [flag,key] of [['data-file','data'],['decision-roster-file','decisionRoster']]){
      if(raw[flag]===undefined)continue;
      const contents=await readText(raw,flag);
      let value;
      try{value=JSON.parse(contents,exactNumbers);}
      catch{throw usage('--'+flag+' must contain valid JSON.');}
      if(!value||typeof value!=='object'||Array.isArray(value)||JSON.isRawJSON(value))throw usage('--'+flag+' must contain a JSON object.');
      body[key]=value;
    }
    if(body.decisionRoster?.decisionClockNs!==undefined&&raw['label-clock-file']===undefined)
      throw usage('decisionClockNs requires --label-clock-file.','decision-roster-file','LABEL_CLOCK_REQUIRED');
    if(raw['field-units']!==undefined){
      let units;
      try{units=JSON.parse(raw['field-units']);}catch{}
      if(!units||typeof units!=='object'||Array.isArray(units)||Object.entries(units).some(([field,unit])=>!field.trim()||typeof unit!=='string'||!unit.trim()))
        throw usage('--field-units must be a JSON object with a nonempty unit per field.');
      body.fieldUnits=units;
    }
    for(const key of ['instrument-field','target-field','decision-interval-seconds','max-quote-age-seconds','max-label-age-seconds','warmup-seconds'])
      if(raw[key]!==undefined)body[camelCase(key)]=raw[key];
    const scheduledPanel=raw['evaluation-mode']==='cross_sectional'&&raw['label-clock-file']!==undefined;
    const crossed=body.targetField==='quote.ask_to_bid';
    if(crossed&&(name==='events stats'||raw['label-clock-file']!==undefined||
      (name==='runs start'&&raw['evaluation-mode']!=='cross_sectional')))
      throw usage('quote.ask_to_bid requires a cross-sectional quote panel.','target-field','CROSS_SECTIONAL_ONLY');
    if(crossed&&body.maxLabelAgeSeconds!==undefined)
      throw usage('Quote panels use --max-quote-age-seconds.','max-label-age-seconds','TIME_SERIES_ONLY');
    const quoteClock=body.decisionIntervalSeconds||body.maxQuoteAgeSeconds;
    if(scheduledPanel&&quoteClock)throw usage('Scheduled Bar panels cannot use a quote clock.','label-clock-file','QUOTE_CLOCK_CONFLICT');
    const implicit=name==='runs start'&&!raw['evaluation-mode'];
    if(raw['label-clock-file']!==undefined&&(implicit||quoteClock))
      throw usage('--label-clock-file requires time-series scoring or a scheduled Bar panel without a quote clock.','label-clock-file','NATIVE_TIME_SERIES_ONLY');
    if(raw['warmup-seconds']!==undefined&&(implicit||(raw['evaluation-mode']==='time_series'&&quoteClock)))
      throw usage('--warmup-seconds requires an explicit evaluation mode without a joint diagnostic.','warmup-seconds','NATIVE_TIME_SERIES_ONLY');
    if(raw['label-clock-file']!==undefined){
      const {data_cls='Bar'}=body.data??{};
      if(!['Bar','bar','nautilus_trader.model.data:Bar'].includes(data_cls))throw usage('--label-clock-file requires Bar data.','label-clock-file','BAR_ONLY');
      if(body.maxLabelAgeSeconds!==0)throw usage('--label-clock-file requires --max-label-age-seconds 0.','max-label-age-seconds','EXACT_LABELS_REQUIRED');
      const contents=await readText(raw,'label-clock-file');
      let clock;
      try{clock=JSON.parse(contents);}catch{}
      if(!Array.isArray(clock)||clock.length<2||clock.some((t,i)=>typeof t!=='string'||!/^(0|[1-9]\d{0,18})$/.test(t)||
        BigInt(t)>9223372036854775807n||(i>0&&BigInt(t)<=BigInt(clock[i-1]))))
        throw usage('--label-clock-file requires a JSON array of at least two increasing Unix nanosecond strings.','label-clock-file','INVALID_LABEL_CLOCK');
      body.labelClockNs=clock;
    }
    if(name==='events stats'){
      Object.assign(body,{kind:'event',dropThreshold:raw['drop-threshold'],cooldown:!!raw.cooldown});
    }else if(name==='factors evaluate'){
      Object.assign(body,{kind:'factor',revisionId:raw.revision,directionFrom:raw['direction-from']});
      if(raw['reference-revisions']!==undefined){
        body.referenceIds=revisions(raw,'reference-revisions');
        if(body.referenceIds.includes(raw.revision))throw usage('Remove the tested revision from the references.','reference-revisions','SELF_REFERENCE');
      }
    }else{
      if(raw.connection&&!raw.model)throw usage('--connection requires --model.','connection','MODEL_REQUIRED');
      if(scheduledPanel&&body.targetField!=='close'&&body.targetField!=='bar.open_to_close')
        throw usage('Scheduled Bar panels require --target-field close or bar.open_to_close.','target-field','BAR_TARGET_REQUIRED');
      if(raw['evaluation-mode']==='cross_sectional'&&!scheduledPanel&&!crossed&&(body.targetField||body.maxLabelAgeSeconds!==undefined))
        throw usage('Quote panels use midpoint returns or quote.ask_to_bid and --max-quote-age-seconds.',body.targetField?'target-field':'max-label-age-seconds','TIME_SERIES_ONLY');
      const direction=raw.direction??await readText(raw,'direction-file');
      if(direction!==undefined&&direction.length>4000)throw usage('Research direction cannot exceed 4000 characters.','direction','INVALID_TEXT');
      Object.assign(body,{preset:'minute',seed:raw.seed??42,generations:raw.generations??3,direction:direction?.trim(),
        maxCandidates:raw['max-candidates'],maxModelCalls:raw['max-model-calls'],
        webResearch:!!raw['web-research'],localFactorSearch:!!raw['local-factor-search']});
      if(raw['parent-revisions']!==undefined)body.parentRevisionIds=revisions(raw,'parent-revisions');
      for(const key of ['connection','model','effort','single-model','parallel','plateau-window','evaluation-mode','benchmark-comparisons','fixed-return-control-lag'])
        if(raw[key]!==undefined)body[camelCase(key)]=raw[key];
      if(raw['service-tier']!==undefined)body.serviceTier=raw['service-tier']==='auto'?null:raw['service-tier'];
    }
  }else if(name==='studies generate'){
    const brief=await readText(raw,'brief-file');
    const text=await readText(raw,'config-file');
    let config;
    try{config=JSON.parse(text);}catch{throw usage('--config-file must contain valid JSON.');}
    body={action:'generate',id:raw.id,brief,config,researchEnd:raw['research-end']};
  }else if(name==='studies replay'){
    const factors=raw.factors.split(',').map(id=>id.trim());
    if(factors.some(id=>!uuid.test(id)))throw usage('--factors must contain comma-separated UUIDs.');
    body={action:'replay',id:raw.id,factors,target:raw.target,start:raw.start,end:raw.end,execute:!!raw.execute};
    if(raw.retrospective)body.retrospective=true;
  }else if(name==='strategies build'){
    const brief=raw.brief??await readText(raw,'brief-file');
    if(brief!==undefined&&brief.length>2000)throw usage('Strategy brief cannot exceed 2000 characters.');
    body={action:'build',id:raw.strategy,target:raw.target,start:raw.start,end:raw.end,evaluationMode:raw['evaluation-mode'],signalKind:raw['signal-kind'],...(brief!==undefined?{brief}:{})};
  }else if(name==='strategies push'){
    body={action:'push',id:raw.strategy,target:raw.target};
  }else if(name==='performance import'||name==='settings set'||name==='evaluations batch'){
    const flag=name==='performance import'?'report-file':'file';
    const contents=await readText(raw,flag);
    try{body=JSON.parse(contents,name==='evaluations batch'?exactNumbers:undefined);}catch{throw usage('--'+flag+' must contain valid JSON.');}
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
  }else if(name==='runs parallel'){
    body={action:'parallel',...(raw.parallel!==undefined&&{parallel:raw.parallel})};
  }else if(spec.method==='POST'){
    body={action:name.split(' ')[1],pauseSeq:raw['pause-seq']};
  }
  return {method:spec.method,url:url+path,body,auth:raw.auth??spec.auth,timeout:raw['timeout-ms']??defaults.timeout};
}
function recovery(name,raw,body,lastStatus){
  const resource=lookupCommand(name,raw,body);
  if(resource)return {origin:baseUrl(raw),...resource,lastStatus};
}
function lookupCommand(name,raw,body){
  if(['events stats','factors evaluate','evaluations wait'].includes(name))return {command:'evaluations show',id:raw.id};
  if(name==='calls resolve')return {command:'calls show',id:raw.id,auth:raw.auth??'agent'};
  if(name==='settings set')return {command:'settings get'};
  if(name.startsWith('studies ')&&raw.id)return {command:'studies get',id:raw.id};
  if(name.startsWith('runs ')&&name!=='runs list')return {command:'runs get',id:raw.id};
  if(name.startsWith('strategies ')&&raw.strategy)return {command:'strategies get',id:raw.id,strategy:raw.strategy,...(raw.target&&name!=='strategies build'?{target:raw.target}:{})};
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
    MODEL_CONNECTION_REQUIRED:'This model is available from multiple connections. Specify --connection.',
    MODEL_LIST_FORBIDDEN:'The credential cannot list models. Check its permissions.',
    MODEL_REQUIRED:'Choose a model or save a default in Settings.',
    MODEL_KEY_INVALID:'The service rejected the API key.',
    MODEL_CONNECTION_FAILED:'Could not reach Codex.',
    SANDBOX_UNAVAILABLE:'Could not start the sandbox. Check Bubblewrap and user namespace permissions.',
    TARGETS_CHANGED:'The target list changed. Read settings again and merge your edits before saving.',
    STRATEGY_GROUP_REQUIRED:'Select one source group with --evaluation-mode and --signal-kind.',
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
  const write=req.method==='POST';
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
function strategySelection(entry,raw){
  if(!entry)throw new CliError('STRATEGY_NOT_FOUND','No strategy with this UUID was recorded for the run.',3);
  if(!raw.target)return entry;
  const delivery=entry.deployments&&Object.hasOwn(entry.deployments,raw.target)?entry.deployments[raw.target]:undefined;
  if(!delivery)throw new CliError('DEPLOYMENT_NOT_FOUND','No staging attempt was recorded for this target.',3);
  return delivery;
}
async function waitForRecord(req,name,raw){
  const duration=raw['wait-ms']??30000;
  const deadline=performance.now()+duration;
  const signal=AbortSignal.timeout(duration);
  const strategy=name==='strategies wait';
  const url=new URL(req.url);
  const fullRecord=name==='evaluations wait'||name==='performance review-wait'||name==='studies wait';
  if(!fullRecord)url.searchParams.set('view','status');
  if(strategy&&raw.target)url.searchParams.set('target',raw.target);
  let lastStatus;
  function done(record){
    if(typeof record?.status!=='string')throw new CliError('INVALID_RESPONSE','The status response has no status.',4);
    lastStatus=record.status;
    if(lastStatus==='blocked'){
      const reason=record.blockedReason??record.error;
      throw new CliError(validCode(reason)?reason:'OPERATION_BLOCKED','The operation is blocked. Check the saved record before retrying.',3,
        {callId:record.blockedCallId});
    }
    if(lastStatus==='unknown')throw new CliError('STRATEGY_STAGE_UNKNOWN','No staging receipt. Check the receiver before retrying.',3);
    if(lastStatus==='failed'){
      const code=validCode(record.error)?record.error:'OPERATION_FAILED';
      throw new CliError(code,'The operation failed. Read the saved record for details.',3);
    }
    if(strategy)return lastStatus===(raw.target?'staged':'validated');
    if(name==='studies wait')return lastStatus==='ready'||lastStatus==='completed';
    return lastStatus==='completed'||(name==='runs wait'&&['stopped','paused'].includes(lastStatus));
  }
  const expired=()=>signal.aborted||performance.now()>=deadline;
  try{
    while(!expired()){
      const response=await request({...req,url:url.href},name,raw,signal);
      if(expired())break;
      const record=strategy?strategySelection(response.data?.strategies?.[raw.strategy],raw):response.data;
      if(done(record)){
        if(fullRecord)return response;
        const result=await request(req,name,raw,signal);
        if(expired())break;
        // A different client may have resumed a paused run during the final read.
        if(done(strategy?strategySelection(result.data,raw):result.data))return result;
      }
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
async function execute({name,raw,spec,selected}){
  if(name==='schema')return {data:discovery(selected),meta:{}};
  if(name==='version')return {data:{contract},meta:{}};
  if(name==='id')return {data:{id:randomUUID()},meta:{}};
  if(name==='doctor'){
    const origin=baseUrl(raw);
    const [models,targets]=await Promise.all(['/api/models','/api/strategy-targets'].map(path=>
      request({url:origin+path,method:'GET',timeout:raw['timeout-ms']??defaults.timeout},name,raw)));
    return {data:{origin,models:models.data.models,targets:targets.data.targets,strategyWritesEnabled:targets.data.enabled},meta:{}};
  }
  const req=await requestPlan(name,spec,raw);
  if(raw['dry-run']){
    const preview=name==='settings set'?{fields:Object.keys(req.body)}:{body:req.body};
    return {data:{method:req.method,url:req.url,...preview,auth:req.auth},meta:{dryRun:true}};
  }
  const {data,status}=name.endsWith(' wait')||name==='performance review-wait'?await waitForRecord(req,name,raw):await request(req,name,raw);
  let result=['strategies get','strategies wait'].includes(name)?strategySelection(data,raw):data;
  if(name==='settings get'&&raw.profile&&data.writable){
    const override=data.model.profiles?.[raw.profile];
    result={profile:raw.profile,inherited:!override,choice:override??data.model.defaults};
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
let pretty=process.argv.includes('--pretty');
try{
  const parsed=parse(process.argv.slice(2));
  pretty=parsed.raw.pretty??false;
  const result=await execute(parsed);
  process.stdout.write(report({ok:true,contract,...result},pretty));
}catch(error){
  const fail=error instanceof CliError?error:new CliError('CLI_ERROR','The command could not be completed.',1);
  process.stderr.write(report({ok:false,contract,error:{code:fail.code,message:fail.message,...fail.extra}},pretty));
  process.exitCode=fail.exit;
}
