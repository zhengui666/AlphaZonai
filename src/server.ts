import {hash} from 'node:crypto';
import {createServer,type IncomingMessage,type ServerResponse} from 'node:http';
import {mkdir,readFile,writeFile,access} from 'node:fs/promises';
import {join,resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {Store,ctx,type Tx} from './store.ts';
import {createCogAlpha} from './extension.ts';
import {configureCodex,closeCodex} from './codex/client.ts';
import {modelRoutes} from './model-routes.ts';
import {listCalls,showCall,resolveCall,modelUsage,runUsage} from './model-log.ts';
import {reconcileEvaluations,EvaluationIndex,EvaluationRecord,createEvaluationTask,submitEvaluation,submitEvaluationBatch} from './evaluations.ts';
import {RunIndex,RunRecord,createRun,reconcileRuns,confirmCleanup,terminal,controlRun,setRunParallel,type RunRecordData} from './run-state.ts';
import {agentWriteError,existingRun,runConfiguration,runStatus,streamRun} from './run-api.ts';
import {submitStrategy,hasPendingStrategies,reconcileStrategies} from './strategy-tasks.ts';
import {getStudy,listStudies,submitStudy} from './studies.ts';
import {factorExport,libraryAncestors} from './evolution.ts';
import {FactorRecord,relatedRevisions,searchFactorLibrary} from './factor-library.ts';
import {installPublicFactors} from './factor-parents.ts';
import {runAdmission} from './research-context.ts';
import {bindAccount,choice,modelStore,recordedStrategyModel,type ModelChoice} from './model-settings.ts';
import {applySettings,cloudflareSettingsAccess,localSettingsRequest,settingsStore,type Settings} from './settings.ts';
import {authorizedStrategyWrite,strategyId,strategyPortfolios} from './strategy.ts';
import {importPerformance,performanceReport,PerformanceIndex,PerformanceReport} from './performance.ts';
import {reconcileReviews,Reviews,ReviewInputs,reviewRequest,sameReviewRequest} from './review.ts';
import {createDailySchedule,DailyScheduleState,ensureDailySchedule} from './daily-review.ts';
import {pairedDiagnostics} from './paired-diagnostics.ts';
import pkg from '../package.json' with {type:'json'};

const runtime={engine:'codex',version:pkg.dependencies['@openai/codex']};
const container=process.argv.includes('--container');
const store=settingsStore(container?'/state':resolve('state'),container?'0.0.0.0':'127.0.0.1');
const {data:startup,nautilus:startupNautilus,model:savedModel}=await store.read();

const nautilusSettings=async()=>(await store.read()).nautilus;
const modelPrefs=modelStore(store);
const models=modelRoutes(store,savedModel);
const {availableModels}=models;
const {jobs,driver,Run,Study,StrategyBuild,StrategyPush,PerformanceReview}=createCogAlpha({stateDir:startup.stateDir,nautilusSettings});

const DailySchedule=createDailySchedule({modelSettings:reviewModel,startReview});
const Evaluate=createEvaluationTask(driver);
await mkdir(startup.stateDir,{recursive:true});
const protocol=join(startup.stateDir,'protocol.json');
const exists=(path:string)=>access(path).then(()=>true,e=>{if(e.code!=='ENOENT')throw e;return false;});
const marker={version:3,engine:'codex',database:'alpha.sqlite'};
if(await exists(join(startup.stateDir,'pi.sqlite'))||'openai' in savedModel||'openai-codex' in savedModel||savedModel.defaults&&'provider' in savedModel.defaults)
  throw Error('STATE_PROTOCOL_MISMATCH');
if(await exists(protocol)){
  const {version,engine,database}=JSON.parse(await readFile(protocol,'utf8'));
  if(version!==marker.version||engine!==marker.engine||database!==marker.database)throw Error('STATE_PROTOCOL_MISMATCH');
}else await writeFile(protocol,JSON.stringify(marker),{flag:'wx'});
configureCodex(startup.stateDir);
const root=new Store(join(startup.stateDir,marker.database),[...jobs,DailySchedule,Evaluate]);
const paired=await pairedDiagnostics(root,process.env,[startup.agentToken,startupNautilus.strategyToken]);
await root.commit(async tx=>{
  await installPublicFactors(tx);
  await reconcileStrategies(tx);
  await reconcileEvaluations(tx);
  await reconcileReviews(tx);
},ctx);
async function reconcile(id?:string){
  const pending=await root.commit(tx=>reconcileRuns(tx,id),ctx);
  for(const key of pending){
    try{
      await driver.release?.(key);
      await root.commit(tx=>confirmCleanup(tx,key),ctx);
    }catch(error){console.warn('CLEANUP_PENDING',key,error);}
  }
}
await reconcile();
async function syncDailySchedule(changed=false){
  const {review}=await store.read();
  const retired=await root.commit(tx=>ensureDailySchedule(tx,DailySchedule,Date.now(),review,changed),ctx);
  if(retired&&await root.getJob(retired,ctx))await root.abortJob(retired,ctx);
  root.resume();
}
await syncDailySchedule();
const runIndex=async()=>(await root.snapshot(RunIndex,ctx))?.runs??{};
async function readRun(id:string,lazy=false){
  const run=await root.snapshot(RunRecord,id,ctx,lazy);
  if(!run)return;
  if(hasPendingStrategies(run)){
    await root.commit(tx=>reconcileStrategies(tx,id),ctx);
    return root.snapshot(RunRecord,id,ctx,lazy);
  }
  if(run.cleanupPending){
    await reconcile(id);
    return root.snapshot(RunRecord,id,ctx,lazy);
  }
  if(terminal(run.status))return run;
  const task=await root.getJob(run.task,ctx);
  if(task&&task.state.status!=='terminal')return run;
  await reconcile(id);
  return root.snapshot(RunRecord,id,ctx,lazy);
}
async function evaluations(){
  const list=async()=>Object.values((await root.snapshot(EvaluationIndex,ctx))?.entries??{}).reverse();
  const entries=await list();
  if(!entries.some(e=>e.status==='queued'||e.status==='running'))return entries;
  await root.commit(tx=>reconcileEvaluations(tx),ctx);
  return list();
}
const site=fileURLToPath(new URL('../web/dist/',import.meta.url));
const mime:Record<string,string>={html:'text/html',css:'text/css',js:'text/javascript',svg:'image/svg+xml'};
const factorRecord=(id:string)=>root.snapshot(FactorRecord,id,ctx);
const send=(res:ServerResponse,status:number,result:unknown)=>{res.writeHead(status,{'Content-Type':'application/json','Cache-Control':'no-store'});res.end(JSON.stringify(result));};
function parseRunBody(text:string){
  // Keep large integer query bounds as decimal strings so a
  // read, retry or handoff to Python cannot round away a nanosecond.
  const bounds:[Record<string,unknown>,string,string][]=[];
  const raw=JSON.parse(text,function(this:Record<string,unknown>,key:string,value:unknown,context?:{source?:string}){
    if((key==='start'||key==='end')&&typeof value==='number'&&!Number.isSafeInteger(value)&&context?.source&&/^-?\d+$/.test(context.source))
      bounds.push([this,key,context.source]);
    return value;
  });
  const requests=Array.isArray(raw?.items)?raw.items:[raw];
  const scopes=new Set(requests.flatMap((item:{data?:unknown})=>[item,item?.data]));
  for(const [owner,key,literal] of bounds)if(scopes.has(owner))owner[key]=literal;
  return raw;
}
async function body(req:IncomingMessage,kind?:'report'|'settings'|'run'){
  const limit=kind==='report'?32*1024*1024:kind==='settings'||kind==='run'?1024*1024:16000;
  let data='',size=0;
  req.setEncoding('utf8');
  for await(const chunk of req.iterator({destroyOnReturn:false})){
    size+=Buffer.byteLength(chunk);
    if(size>limit){req.resume();throw Error(kind==='report'?'PERFORMANCE_REPORT_TOO_LARGE':kind==='run'?'RESEARCH_REQUEST_TOO_LARGE':'BAD_REQUEST');}
    data+=chunk;
  }
  try{
    const raw=kind==='run'?parseRunBody(data):JSON.parse(data);
    if(!raw||typeof raw!=='object'||Array.isArray(raw))throw Error();
    return raw as Record<string,unknown>;
  }catch{throw Error('BAD_REQUEST');}
}
async function reviewModel(){
  const defaults=await modelPrefs.defaults();
  if(!defaults)throw Error('MODEL_REQUIRED');
  if(!await models.checkAuth(defaults.connection))throw Error('MODEL_CREDENTIAL');
  return bindAccount(choice(defaults,await availableModels()),(await store.read()).model);
}

type ReviewInput=ReturnType<typeof reviewRequest> & {trigger?:'daily';period?:{date:string;start:string;end:string}};
async function startReview(tx:Tx,input:ReviewInput,mode:'paper'|'live',modelSettings?:ModelChoice){
  const {reviews}=await tx.edit(Reviews);
  const prior=reviews[input.id];
  if(prior)return (prior.trigger??'manual')===(input.trigger??'manual')&&sameReviewRequest(prior,input);
  const task=await tx.enqueue(PerformanceReview,input);
  reviews[input.id]={...input,mode,...(modelSettings&&{modelSettings}),task,created:new Date().toISOString(),status:'preparing'};
  return true;
}
async function settingsView({model,nautilus:{strategyToken,...nautilus},review,data:{agentToken,...data}}:Settings){
  return {writable:true,model:await models.settings(model),
    nautilus:{...nautilus,strategyTokenConfigured:Boolean(strategyToken)},review,data:{...data,agentTokenConfigured:Boolean(agentToken)}};
}
// A connection published on the Docker host's loopback can arrive from its bridge gateway.
const routes=container?await readFile('/proc/net/route','utf8').catch(()=>''):'';
const gatewayHex=routes.split('\n').map(line=>line.trim().split(/\s+/)).find(([,destination])=>destination==='00000000')?.[2];
const gateway=gatewayHex&&[...Buffer.from(gatewayHex,'hex')].reverse().join('.');
const server=createServer(async (req,res)=>{
  try{
    const url=new URL(req.url||'/', 'http://localhost');
    if(await paired(req,res,url))return;
    const path=url.pathname;
    const method=req.method;
    const local=localSettingsRequest(req.headers.host,req.socket,gateway);
    if(method==='GET'&&(path==='/'||/^\/assets\/[\w-]+\.(?:css|js|svg)$/.test(path))){
      const name=path==='/'?'index.html':path.slice(1);
      const content=await readFile(join(site,name)).catch(e=>{
        if(e.code!=='ENOENT')throw e;
      });
      if(!content)return send(res,404,{code:'NOT_FOUND'});
      const etag='"'+hash('sha1',content,'base64url')+'"',tags=req.headers['if-none-match'];
      const unchanged=tags==='*'||tags?.split(/\s*,\s*/).some(tag=>tag===etag||tag==='W/'+etag);
      res.writeHead(unchanged?304:200,{ETag:etag,'Content-Type':mime[name.split('.').at(-1)!]+';charset=utf-8','Cache-Control':'private, no-cache','Content-Security-Policy':"default-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'"});
      res.end(unchanged?undefined:content);return;
    }
    if(method==='POST'&&(path==='/api/runs'||path==='/api/evaluations'||path==='/api/evaluations/batch'||path==='/api/performance'||path==='/api/studies'||/^\/api\/runs\/[0-9a-f-]{36}\/(actions|strategies)$/.test(path))){
      const isStrategy=path.endsWith('/strategies')||path==='/api/performance'||path==='/api/studies';
      const problem=agentWriteError({origin:req.headers.origin,browser:req.headers['sec-fetch-site'],
        authorization:req.headers.authorization,localHost:isStrategy||local},
        isStrategy?undefined:(await store.read()).data.agentToken);
      if(problem)return send(res,problem==='WEB_READ_ONLY'?403:401,{code:problem});
    }
    const origin=req.headers.origin;
    if(method==='POST'&&((origin!==undefined&&(!URL.canParse(origin)||new URL(origin).host!==req.headers.host))||
       !req.headers['content-type']?.startsWith('application/json')))return send(res,403,{code:'BAD_REQUEST'});
    if(path==='/api/studies'&&method==='POST'){
      const settings=await nautilusSettings();
      if(!authorizedStrategyWrite(req.headers.authorization,settings.strategyToken))return send(res,401,{code:'STRATEGY_AUTH_REQUIRED'});
      const result=await submitStudy({root,ctx,raw:await body(req),settings,model:reviewModel,Study});
      if(result.status===202)root.resume();
      return send(res,result.status,result.body);
    }
    if(path==='/api/studies'&&method==='GET')return send(res,200,{studies:await root.commit(listStudies,ctx)});
    if(path.startsWith('/api/studies/')&&method==='GET'){
      const id=path.slice('/api/studies/'.length);
      const record=strategyId.test(id)&&await root.commit(tx=>getStudy(tx,id),ctx);
      return record?send(res,200,record):send(res,404,{code:'NOT_FOUND'});
    }
    if(path==='/api/performance'&&method==='POST'){
      if(!authorizedStrategyWrite(req.headers.authorization,(await nautilusSettings()).strategyToken))return send(res,401,{code:'STRATEGY_AUTH_REQUIRED'});
      const report=performanceReport(await body(req,'report'));
      const status=await root.commit(tx=>importPerformance(tx,report),ctx);
      if(status===201)await syncDailySchedule(true);
      return send(res,status,status===409?{code:'PERFORMANCE_ID_CONFLICT'}:{id:report.id});
    }
    if(path==='/api/performance'&&method==='GET'){
      const index=await root.snapshot(PerformanceIndex,ctx);
      const reports=Object.values(index?.reports??{}).sort((a,b)=>Date.parse(b.asOf)-Date.parse(a.asOf));
      return send(res,200,{reports});
    }
    if(path==='/api/performance/reviews'&&method==='POST'){
      const {nautilus,review}=await store.read();
      if(req.headers.origin||req.headers['sec-fetch-site']){
        if(!req.headers.origin||!local)return send(res,403,{code:'WEB_READ_ONLY'});
      }else if(!authorizedStrategyWrite(req.headers.authorization,nautilus.strategyToken))return send(res,401,{code:'STRATEGY_AUTH_REQUIRED'});
      const raw=await body(req);
      const prior=(await root.snapshot(Reviews,ctx))?.reviews[String(raw.id)];
      const input=reviewRequest(raw,prior??review);
      const {id,reportIds}=input;
      const reply=(ok:boolean)=>send(res,ok?202:409,ok?{id}:{code:'REVIEW_ID_CONFLICT'});
      if(prior)return reply(prior.trigger!=='daily'&&sameReviewRequest(prior,input));
      const reports=(await root.snapshot(PerformanceIndex,ctx))?.reports??{};
      const selected=reportIds.map((key:string)=>reports[key]);
      if(selected.some(r=>!r))return send(res,404,{code:'NOT_FOUND'});
      const mode=selected[0].mode;
      const modelSettings=input.kind==='fees'?undefined:await reviewModel();
      const admitted=await root.commit(tx=>startReview(tx,input,mode,modelSettings),ctx);
      root.resume();
      return reply(admitted);
    }
    if(path==='/api/performance/reviews'&&method==='GET'){
      const reportId=url.searchParams.get('reportId');
      if(reportId!==null&&!strategyId.test(reportId))return send(res,400,{code:'BAD_REQUEST'});
      const mode=url.searchParams.get('mode');
      if(mode!==null&&mode!=='paper'&&mode!=='live')return send(res,400,{code:'BAD_REQUEST'});
      await root.commit(tx=>reconcileReviews(tx),ctx);
      const records=Object.values((await root.snapshot(Reviews,ctx))?.reviews??{});
      const reviews=records.filter(r=>reportId?r.reportIds.includes(reportId):(!mode||r.mode===mode))
        .map(({id,status,created,reportIds,objective,mode,trigger,period,kind})=>({id,status,created,reportIds,objective,mode,trigger:trigger??'manual',period,kind}))
        .sort((a,b)=>b.created.localeCompare(a.created));
      const schedule=await root.snapshot(DailyScheduleState,ctx);
      const daily=schedule&&{enabled:Boolean(schedule.task),time:schedule.settings?.time,
        nextAt:schedule.nextAt,nextCheckAt:schedule.nextCheckAt,lastDate:schedule.lastDate,modes:schedule.modes};
      return send(res,200,{reviews,daily,writable:local});
    }
    if(method==='GET'&&path.startsWith('/api/performance/reviews/')){
      const id=path.slice('/api/performance/reviews/'.length);
      if(!strategyId.test(id))return send(res,404,{code:'NOT_FOUND'});
      await root.commit(tx=>reconcileReviews(tx,id),ctx);
      const record=(await root.snapshot(Reviews,ctx))?.reviews[id];
      if(!record)return send(res,404,{code:'NOT_FOUND'});
      const context=await root.snapshot(ReviewInputs,id,ctx);
      return send(res,200,{...record,context:context??null});
    }
    if(method==='GET'&&path.startsWith('/api/performance/')){
      const id=path.slice('/api/performance/'.length);
      const report=strategyId.test(id)?await root.snapshot(PerformanceReport,id,ctx):undefined;
      return report?send(res,200,report):send(res,404,{code:'NOT_FOUND'});
    }
    if(path==='/api/backtests'&&method==='GET'){
      const runs:Record<string,RunRecordData>={};
      for(const [key,entry] of Object.entries(await runIndex())){
        if(!entry.hasStrategies)continue;
        const run=await readRun(key);
        if(run?.strategies)runs[key]=run;
      }
      return send(res,200,{backtests:strategyPortfolios(runs)});
    }
    if(method==='POST'&&path==='/api/evaluations/batch'){
      const {items}=await body(req,'run'),{data}=await store.read();
      const ids=await root.commit(tx=>submitEvaluationBatch(tx,Evaluate,items,data.catalog),ctx);
      root.resume();
      return send(res,202,{ids});
    }
    if(path==='/api/evaluations'){
      if(method==='GET')return send(res,200,await evaluations());
      if(method==='POST'){
        const raw=await body(req,'run'),{data}=await store.read();
        const id=await root.commit(tx=>submitEvaluation(tx,Evaluate,raw,data.catalog),ctx);
        root.resume();
        return send(res,202,{id});
      }
    }
    if(method==='GET'&&path.startsWith('/api/evaluations/')){
      const id=path.slice('/api/evaluations/'.length);
      if(!strategyId.test(id))return send(res,404,{code:'NOT_FOUND'});
      await root.commit(tx=>reconcileEvaluations(tx,id),ctx);
      const record=await root.snapshot(EvaluationRecord,id,ctx);
      return record?send(res,200,record):send(res,404,{code:'NOT_FOUND'});
    }
    if(path==='/api/strategy-targets'&&method==='GET'){
      const {targets,strategyToken}=await nautilusSettings();
      return send(res,200,{targets:targets.map(({id,label,roles})=>({id,label,roles})),enabled:Boolean(strategyToken)});
    }
    if(path==='/api/runtime'&&method==='GET'){
      const queue=await root.commit(({db})=>Object.fromEntries(db.prepare(
        'SELECT status,count(*) n FROM jobs WHERE finished_at IS NULL GROUP BY status').all().map(r=>[r.status,r.n])),ctx);
      return send(res,200,{...runtime,queue,...await models.status()});
    }
    const calls=path.match(/^\/api\/model-calls(?:\/([\w-]+)(\/resolve)?)?$/);
    if(calls&&method===(calls[2]?'POST':'GET')){
      const [,id,resolve]=calls;
      const {data,nautilus}=await store.read();
      const authorization=req.headers.authorization;
      const agent=!agentWriteError({origin:req.headers.origin,browser:req.headers['sec-fetch-site'],authorization,localHost:local},data.agentToken);
      const strategy=!req.headers.origin&&!req.headers['sec-fetch-site']&&authorizedStrategyWrite(authorization,nautilus.strategyToken);
      const allowed=(owner:unknown)=>owner==='run'?agent:strategy;
      if(!id){
        const run=url.searchParams.get('run')??undefined;
        if(!agent&&(run||!strategy))return send(res,401,{code:'AGENT_AUTH_REQUIRED'});
        const rows=await root.commit(tx=>listCalls(tx,run),ctx);
        return send(res,200,{calls:rows.filter(row=>allowed(row.ownerType))});
      }
      const call=await root.commit(tx=>showCall(tx,id),ctx);
      if(!call)return send(res,404,{code:'NOT_FOUND'});
      if(!allowed(call.ownerType))return send(res,401,{code:call.ownerType==='run'?'AGENT_AUTH_REQUIRED':'STRATEGY_AUTH_REQUIRED'});
      if(!resolve)return send(res,200,call);
      const {action}=await body(req);
      if(action!=='retry'&&action!=='fail')throw Error('BAD_REQUEST');
      await root.commit(tx=>resolveCall(tx,id,action),ctx);
      root.resume();
      return send(res,202,{id,action});
    }
    if(path==='/api/models'&&method==='GET')return send(res,200,{models:await availableModels()});
    if(path==='/api/factor-library'&&method==='GET'){
      return send(res,200,await root.commit(tx=>searchFactorLibrary(tx.db,url.searchParams),ctx));
    }
    if(method==='GET'&&path.startsWith('/api/factor-library/')){
      let id:string;
      try{id=decodeURIComponent(path.slice('/api/factor-library/'.length));}catch{throw Error('BAD_REQUEST');}
      const entry=(id.startsWith('local:')||id.startsWith('public:'))&&await factorRecord(id);
      if(!entry)return send(res,404,{code:'NOT_FOUND'});
      return send(res,200,{...entry,measurements:(await evaluations()).filter(e=>e.revisionId===id),revisions:await root.commit(tx=>relatedRevisions(tx.db,entry),ctx)});
    }
    const section=path.match(/^\/api\/settings\/(model|nautilus|review|data)$/)?.[1];
    const usageRequest=path==='/api/settings/model/usage'&&method==='GET';
    if((path==='/api/settings'&&method==='GET')||usageRequest||(section&&method==='POST')){
      const saved=await store.read();
      const writable=local||await cloudflareSettingsAccess(req.headers['cf-access-jwt-assertion'],saved.data);
      if(path==='/api/settings')return send(res,200,writable?await settingsView(saved):{writable:false});
      if(!writable)return send(res,403,{code:'SETTINGS_ACCESS'});
      if(usageRequest)return send(res,200,await root.commit(modelUsage,ctx));
      if((!origin&&req.headers['sec-fetch-site'])||(!local&&origin&&origin!=='https://'+req.headers.host))
        return send(res,403,{code:'SETTINGS_ACCESS'});
      const raw=await body(req,'settings');
      if(section&&section!=='model'){
        await store.edit(s=>applySettings(s,section,raw));
        if(section==='review')await syncDailySchedule();
        return send(res,200,await settingsView(await store.read()));
      }
      await models.apply(raw);
      await syncDailySchedule(true);
      return send(res,200,await settingsView(await store.read()));
    }
    if(path==='/api/runs'&&method==='GET'){
      const runs=Object.values(await runIndex()).reverse();
      if(!runs.some(r=>!terminal(r.status)||r.cleanupPending))return send(res,200,runs);
      await reconcile();
      return send(res,200,Object.values(await runIndex()).reverse());
    }
    if(path==='/api/runs'&&method==='POST'){
      const admission=runAdmission(await body(req,'run'));
      const {id}=admission;
      if(await root.commit(tx=>existingRun(tx,admission),ctx))return send(res,202,{id,input:(await readRun(id))!.input});
      const config=runConfiguration(admission,await store.read(),await availableModels());
      await root.commit(async tx=>{
        if(await existingRun(tx,admission))return;
        const {input,catalog,factorSources,...settings}=config;
        const task=await tx.enqueue(Run,{...settings,...input,catalog,...(factorSources&&{factorSources})});
        await createRun(tx,{...settings,task,admission,input,status:'queued',created:new Date().toISOString(),
          generations:[],current:0,limit:input.rules.generations,candidateSubmissions:0,modelSubmissions:0,modelAttempts:0,possibleDuplicateCharges:0,usageComplete:true});
      },ctx);
      root.resume();
      return send(res,202,{id,input:config.input});
    }
    const m=path.match(/^\/api\/runs\/([0-9a-f-]{36})(?:\/(events|actions|export|strategies))?$/);
    if(m){
      const [,id,action]=m;
      const run=await readRun(id,action==='events'||action==='actions'||url.searchParams.get('view')==='status');
      if(!run)return send(res,404,{code:'NOT_FOUND'});
      if(!action&&method==='GET'){
        const view=url.searchParams.get('view');
        if(view==='status')return send(res,200,runStatus(run,url.searchParams));
        if(view==='strategy'){
          const key=url.searchParams.get('strategy')??'';
          const item=strategyId.test(key)&&run.strategies?.[key];
          return item?send(res,200,item):send(res,404,{code:'NOT_FOUND'});
        }
        if(view!==null)throw Error('BAD_REQUEST');
        const {admission,...report}=run;
        return send(res,200,{runtime,...report});
      }
      if(action==='strategies'&&method==='POST'){
        const settings=await nautilusSettings();
        if(!authorizedStrategyWrite(req.headers.authorization,settings.strategyToken))return send(res,401,{code:'STRATEGY_AUTH_REQUIRED'});
        const {status,body:result}=await submitStrategy({root,ctx,run,settings,raw:await body(req),StrategyBuild,StrategyPush,
          model:async()=>{
            if(!await models.checkAuth(run.connection))throw Error('MODEL_CREDENTIAL');
            return recordedStrategyModel(run,await availableModels());
          }});
        if(status===202)root.resume();
        return send(res,status,result);
      }
      if(action==='strategies'&&method==='GET'&&url.searchParams.has('download')){
        const item=run.strategies?.[url.searchParams.get('download')!];
        if(!item?.bundle)return send(res,404,{code:'NOT_FOUND'});
        res.setHeader('Content-Disposition','attachment; filename="alphazonai-strategy-package.json"');
        return send(res,200,item.bundle);
      }
      if(action==='export'&&method==='GET'){
        const exported=factorExport(run);
        const ancestors=await libraryAncestors(exported.lineage,factorRecord);
        const sourceCatalogQueries:Record<string,unknown>={};
        for(const {runId} of ancestors){
          if(runId&&!sourceCatalogQueries[runId])sourceCatalogQueries[runId]=(await readRun(runId))?.input.data;
        }
        const {preset,connection,model,effort,serviceTier,profiles,input,coverage,discoveryCoverage,confirmationCoverage,
          parentSelection,exposure,discoveryExposure,measurements,candidateSubmissions,modelSubmissions}=run;
        const selections=run.generations.map(({index,selection,reasons,failures,firstFailure})=>({index,selection,reasons,failures,firstFailure}));
        res.setHeader('Content-Disposition','attachment; filename="alphazonai-factors.json"');
        return send(res,200,{schemaVersion:6,runtime,modelUsage:await root.commit(tx=>runUsage(tx,id),ctx),modelAttempts:run.modelAttempts,possibleDuplicateCharges:run.possibleDuplicateCharges,usageComplete:run.usageComplete,run:id,preset,connection,model,effort,serviceTier,profiles,input,coverage,
          ...exported,libraryAncestors:ancestors,sourceCatalogQueries,discoveryCoverage,confirmationCoverage,
          parentSelection,exposure,discoveryExposure,measurements,candidateSubmissions,modelSubmissions,selections});
      }
      if(action==='events'&&method==='GET'){
        const watch=await root.watch(RunRecord,id,ctx);
        if(!watch)return send(res,404,{code:'NOT_FOUND'});
        return streamRun(res,watch,url.searchParams);
      }
      if(action==='actions'&&method==='POST'){
        const {action:command,parallel=null,pauseSeq}=await body(req);
        if(terminal(run.status))return send(res,409,{code:'RUN_TERMINAL'});
        if(command==='stop'){
          if(await root.abortJob(run.task,ctx)==='terminal')return send(res,409,{code:'RUN_TERMINAL'});
        }else if(command==='parallel'){
          if(parallel!==null&&typeof parallel!=='number')throw Error('BAD_REQUEST');
          const applied=await root.commit(tx=>setRunParallel(tx,id,parallel),ctx);
          if(!applied)return send(res,409,{code:'RUN_TERMINAL'});
          driver.setParallel?.(id,parallel??undefined);
        }else if(command==='pause'||command==='resume'){
          if(pauseSeq!==undefined&&typeof pauseSeq!=='number')throw Error('BAD_REQUEST');
          const applied=await root.commit(tx=>controlRun(tx,id,command,pauseSeq??run.pauseSeq??0),ctx);
          if(!applied)return send(res,409,{code:'RUN_STATE_CHANGED'});
        }else throw Error('BAD_REQUEST');
        root.resume();
        return send(res,202,{id,...(command==='parallel'&&{parallel})});
      }
    }
    return send(res,404,{code:'NOT_FOUND'});
  }catch(error){
    const {message,field,reason,params}=error as Error&{field?:string;reason?:string;params?:object};
    const invalid=['BAD_REQUEST','INVALID_DATES','MODEL_REQUIRED','MODEL_UNKNOWN','MODEL_CONNECTION_REQUIRED','MODEL_LIST_FORBIDDEN','EFFORT_UNSUPPORTED',
      'SERVICE_TIER_UNSUPPORTED','MODEL_KEY_INVALID','MODEL_CONNECTION_FAILED','MODEL_CREDENTIAL','STRATEGY_TARGET_CONFIG',
      'INVALID_RESEARCH_DIRECTION','INVALID_PERFORMANCE_REPORT'];
    const status=message==='SANDBOX_UNAVAILABLE'?503:invalid.includes(message)?400:message==='FACTOR_REVISION_MISSING'?404:
      ['MODEL_CALL_INACTIVE','RUN_ID_CONFLICT','EVALUATION_ID_CONFLICT','TARGETS_CHANGED'].includes(message)?409:
      ['PERFORMANCE_REPORT_TOO_LARGE','RESEARCH_REQUEST_TOO_LARGE'].includes(message)?413:500;
    if(status===500)console.error(error);
    if(res.headersSent)res.end();
    else send(res,status,{code:status===500?'SERVER_ERROR':message,field,reason,params});
  }
});
server.listen(startup.port,startup.host);
for(const sig of ['SIGINT','SIGTERM'])process.once(sig,async ()=>{server.close();server.closeAllConnections();await root.close(ctx);await closeCodex();process.exit(0);});
