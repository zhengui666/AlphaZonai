import {configureDocumentCache} from './pdf.ts';
import {archivePapers,listPapers,paperId} from './papers.ts';
import {arxivPapers} from './arxiv.ts';
import {hash} from 'node:crypto';
import {createServer,type IncomingMessage,type ServerResponse} from 'node:http';
import {mkdir,readFile,writeFile,access} from 'node:fs/promises';
import {join,resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {Store,ctx,type Tx} from './store.ts';
import {WorkflowError} from './agent.ts';
import {createCogAlpha} from './extension.ts';
import {configureCodex,closeCodex} from './codex/client.ts';
import {modelRoutes} from './model-routes.ts';
import {listCalls,showCall,resolveCall,modelUsage,studyUsage} from './model-log.ts';
import {z} from 'zod';
import {lookupPaper,searchLiterature} from './literature.ts';
import {factorLibrary} from './factor-library.ts';
import {getStudy,listStudies,portfolioLibrary,submitStudy} from './studies.ts';
import {basisSummary,studyIndex} from './study-basis.ts';
import {routeChoice,choice,inheritedProfiles,type ModelChoice,type ResearchProfile} from './model-settings.ts';
import {applySettings,cloudflareSettingsAccess,localSettingsRequest,settingsStore,type Settings} from './settings.ts';
import {isDeepStrictEqual} from 'node:util';
import {compareReceipts} from './comparison.ts';
import {authorizedStrategyWrite,strategyId,targetViews} from './strategy.ts';
import {importPerformance,performanceReport,PerformanceIndex,PerformanceReport} from './performance.ts';
import {reconcileReviews,Reviews,ReviewInputs,reviewRequest,sameReviewRequest} from './review.ts';
import {createDailySchedule,DailyScheduleState,ensureDailySchedule} from './daily-review.ts';
import pkg from '../package.json' with {type:'json'};

const runtime={engine:'codex',version:pkg.dependencies['@openai/codex']};
const container=process.argv.includes('--container');
const store=settingsStore(container?'/state':resolve('state'),container?'0.0.0.0':'127.0.0.1');
const {data:startup,model:savedModel}=await store.read();

const nautilusSettings=async()=>(await store.read()).nautilus;
const models=modelRoutes(store,savedModel);
const {availableModels}=models;
const {jobs,Study,PerformanceReview,translate}=createCogAlpha({nautilusSettings});

const DailySchedule=createDailySchedule({modelSettings:reviewModel,startReview});
await mkdir(startup.stateDir,{recursive:true});
const closeDocuments=configureDocumentCache(startup.stateDir);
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
const root=new Store(join(startup.stateDir,marker.database),[...jobs,DailySchedule]);
await root.commit(reconcileReviews,ctx);
async function syncDailySchedule(changed=false){
  const {review}=await store.read();
  const retired=await root.commit(tx=>ensureDailySchedule(tx,DailySchedule,Date.now(),review,changed),ctx);
  if(retired&&await root.getJob(retired,ctx))await root.abortJob(retired,ctx);
  root.resume();
}
await syncDailySchedule();
const site=fileURLToPath(new URL('../web/dist/',import.meta.url));
const mime:Record<string,string>={html:'text/html;charset=utf-8',css:'text/css;charset=utf-8',js:'text/javascript;charset=utf-8',
  svg:'image/svg+xml',webp:'image/webp',woff2:'font/woff2'};
const send=(res:ServerResponse,status:number,result:unknown)=>{
  const data=JSON.stringify(result);
  if(status===200&&res.req.method==='GET'&&res.req.url?.startsWith('/api/studies')){
    if(!res.hasHeader('ETag'))res.setHeader('ETag','"'+hash('sha256',data,'base64url')+'"');
    res.setHeader('Cache-Control','private, no-cache');
    if(res.req.headers['if-none-match']===res.getHeader('ETag')){res.writeHead(304);res.end();return;}
  }else res.setHeader('Cache-Control','no-store');
  res.writeHead(status,{'Content-Type':'application/json'});res.end(data);
};
async function body(req:IncomingMessage,kind?:'report'|'settings'|'factor-import'){
  const limit=kind==='report'?32*1024*1024:kind==='factor-import'?2*1024*1024:kind==='settings'?1024*1024:16000;
  let data='',size=0;
  req.setEncoding('utf8');
  for await(const chunk of req.iterator({destroyOnReturn:false})){
    size+=Buffer.byteLength(chunk);
    if(size>limit){req.resume();throw Error(kind==='report'?'PERFORMANCE_REPORT_TOO_LARGE':'BAD_REQUEST');}
    data+=chunk;
  }
  try{
    const raw=JSON.parse(data);
    if(!raw||typeof raw!=='object'||Array.isArray(raw))throw Error();
    return raw as Record<string,unknown>;
  }catch{throw Error('BAD_REQUEST');}
}
async function modelSelector(){
  const {model}=await store.read();
  const status=await models.status();
  const catalog=await availableModels(status),inherited=inheritedProfiles(model.defaults,catalog);
  return (role:ResearchProfile)=>{
    const selected=model.profiles?.[role]??inherited[role]??model.defaults;
    if(!selected)throw Error('MODEL_REQUIRED');
    if(!model.routing?.enabled&&!status.connections[selected.connection])throw Error(status.error??'MODEL_CREDENTIAL');
    return routeChoice(selected,model,catalog);
  };
}
async function reviewModel(){
  return (await modelSelector())('reviewer');
}
async function studyModels(diagnose:boolean){
  const select=await modelSelector();
  return {lead:select('lead'),research:select('research'),coder:select('coder'),
    diagnostician:diagnose?select('diagnostician'):undefined};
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
async function settingsView({model,nautilus:{strategyToken,...nautilus},review,data}:Settings){
  return {writable:true,model:await models.settings(model),
    nautilus:{...nautilus,strategyTokenConfigured:Boolean(strategyToken)},review,data};
}
// A connection published on the Docker host's loopback can arrive from its bridge gateway.
const routes=container?await readFile('/proc/net/route','utf8').catch(()=>''):'';
const gatewayHex=routes.split('\n').map(line=>line.trim().split(/\s+/)).find(([,destination])=>destination==='00000000')?.[2];
const gateway=gatewayHex&&[...Buffer.from(gatewayHex,'hex')].reverse().join('.');
const server=createServer(async (req,res)=>{
  try{
    const url=new URL(req.url||'/', 'http://localhost');
    const path=url.pathname;
    const method=req.method;
    const local=localSettingsRequest(req.headers.host,req.socket,gateway);
    const canImport=local&&process.env.ALPHAZONAI_TRUSTED_FACTOR_IMPORT==='1';
    if(method==='GET'&&(path==='/'||/^\/assets\/[\w-]+\.(?:css|js|svg|webp|woff2)$/.test(path))){
      const name=path==='/'?'index.html':path.slice(1);
      const content=await readFile(join(site,name)).catch(e=>{
        if(e.code!=='ENOENT')throw e;
      });
      if(!content)return send(res,404,{code:'NOT_FOUND'});
      const etag='"'+hash('sha1',content,'base64url')+'"',tags=req.headers['if-none-match'];
      const unchanged=tags==='*'||tags?.split(/\s*,\s*/).some(tag=>tag===etag||tag==='W/'+etag);
      res.writeHead(unchanged?304:200,{ETag:etag,'Content-Type':mime[name.split('.').at(-1)!],'Cache-Control':'private, no-cache','Content-Security-Policy':"default-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'"});
      res.end(unchanged?undefined:content);return;
    }
    const origin=req.headers.origin;
    if(method==='POST'&&((origin!==undefined&&(!URL.canParse(origin)||new URL(origin).host!==req.headers.host))||
       !req.headers['content-type']?.startsWith('application/json')))return send(res,403,{code:'BAD_REQUEST'});
    if((path==='/api/studies'||path==='/api/studies/import'||path==='/api/literature')&&method==='POST'){
      const settings=await nautilusSettings();
      if(!authorizedStrategyWrite(req.headers.authorization,settings.strategyToken))return send(res,401,{code:'STRATEGY_AUTH_REQUIRED'});
      const importing=path==='/api/studies/import';
      if(importing&&!canImport)
        return send(res,403,{code:'STUDY_IMPORT_DISABLED'});
      const raw=await body(req,importing?'factor-import':undefined);
      if(importing!==(raw.action==='import'))return send(res,400,{code:'BAD_REQUEST'});
      if(path==='/api/literature'){
        const before=z.iso.date().optional();
        const parsed=z.union([z.strictObject({query:z.string().trim().min(1).max(300),before,source:z.literal('arxiv').optional()}),
          z.strictObject({doi:z.string().trim().max(300).regex(/^10\.\d{4,9}\/\S+$/),before})]).safeParse(raw);
        if(!parsed.success)throw Error('BAD_REQUEST');
        const data=parsed.data;
        const literature='doi' in data?[await lookupPaper(data.doi,data.before)]:
          data.source==='arxiv'?await arxivPapers(data.query,data.before):await searchLiterature(data.query,undefined,data.before);
        await root.commit(tx=>archivePapers(tx,literature),ctx);
        return send(res,200,{literature:literature.map(doc=>({...doc,id:paperId(doc)}))});
      }
      const result=await submitStudy({root,ctx,raw,settings,models:studyModels,Study});
      if(result.status===202)root.resume();
      return send(res,result.status,result.body);
    }
    if(path==='/api/papers'&&method==='GET')return send(res,200,{papers:await root.commit(listPapers,ctx)});
    if(path==='/api/portfolio-library'&&method==='GET')return send(res,200,await root.commit(portfolioLibrary,ctx));
    if(path==='/api/factor-library'&&method==='GET')return send(res,200,{factors:factorLibrary(await root.commit(listStudies,ctx)),canImport});
    if(path==='/api/studies'&&method==='GET'){
      const limit=Number(url.searchParams.get('limit')??-1),before=Number(url.searchParams.get('before')??Number.MAX_SAFE_INTEGER);
      if(!Number.isSafeInteger(limit)||(limit!==-1&&(limit<1||limit>500))||!Number.isSafeInteger(before))throw Error('BAD_REQUEST');
      const query=url.searchParams.get('q')??'';
      const page=await root.commit(tx=>{
        const tag=tx.db.prepare('SELECT count(*) n,max(seq) last,sum(revision) rev FROM study_index').get();
        const etag='"'+hash('sha256',JSON.stringify([url.search,tag]),'base64url')+'"';
        res.setHeader('ETag',etag);
        if(req.headers['if-none-match']===etag)return;
        const studies=listStudies(tx,limit,before,query);
        const next=studies.length===limit?tx.db.prepare('SELECT seq FROM study_index WHERE id=?').get(studies.at(-1)!.id)?.seq:undefined;
        return {studies,next};
      },ctx);
      if(!page){res.writeHead(304);res.end();return;}
      const {studies,next}=page;
      if(url.searchParams.get('compact')!=='1')return send(res,200,{studies,next});
      return send(res,200,{next,studies:studies.map(({config,basis,references,diagnosis,hypothesis,newPaperIds,followupPaperIds,environment,rounds,...s})=>({
        ...s,rounds:rounds?.map(({factor,replay,baselineReplay,decision,selectedFactor})=>({factor,replay,baselineReplay,decision,selectedFactor})),
      }))});
    }
    if(path.startsWith('/api/compare/')&&method==='GET'){
      const ids=path.slice('/api/compare/'.length).split('/');
      if(ids.length!==2||ids[0]===ids[1]||!ids.every(id=>strategyId.test(id)))throw Error('BAD_REQUEST');
      const [a,b]=await root.commit(tx=>ids.map(id=>getStudy(tx,id)),ctx);
      if(!a||!b)return send(res,404,{code:'STUDY_NOT_FOUND'});
      if(a.status!=='completed'||b.status!=='completed'||!a.receipt||!b.receipt||a.pairedObservation||b.pairedObservation||
        a.target!==b.target||a.start!==b.start||a.end!==b.end||a.execute!==b.execute||
        (a.environment&&b.environment&&!isDeepStrictEqual(
          // Use the engine that ran the job. Queued work can span an upgrade.
          {...a.environment,nautilus:a.receipt.nautilus,barSpecs:undefined,exitRule:undefined,postOnlyEntry:undefined},
          {...b.environment,nautilus:b.receipt.nautilus,barSpecs:undefined,exitRule:undefined,postOnlyEntry:undefined})))
        throw Error('STUDY_COMPARISON_MISMATCH');
      const comparison=await compareReceipts((await nautilusSettings()).python,a.receipt,b.receipt);
      return send(res,200,{comparison,environmentKnown:!!(a.environment&&b.environment),sameConfig:isDeepStrictEqual(a.config,b.config)});
    }
    if(path.startsWith('/api/studies/')&&method==='GET'){
      const id=path.slice('/api/studies/'.length);
      const record=strategyId.test(id)&&await root.commit(tx=>{
        const study=getStudy(tx,id);
        if(!study)return;
        const read=studyIndex(tx),holdout=study.holdoutReplay&&read(study.holdoutReplay);
        return {...study,basisSummary:basisSummary(study,read),holdoutBasis:holdout&&basisSummary(holdout,read),
          usage:study.task?studyUsage(tx,study.task):undefined};
      },ctx);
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
      const reports=(await root.snapshot(PerformanceIndex,ctx))?.reports??{};
      const reviews=records.filter(r=>!reportId||r.reportIds.includes(reportId))
        .map(({id,status,created,reportIds,objective,mode,trigger,period,kind})=>({
          id,status,created,reportIds,objective,mode,trigger:trigger??'manual',period,kind,
          modes:[...new Set(reportIds.map(key=>reports[key]?.mode??mode))],
        }))
        .filter(r=>!mode||r.modes.includes(mode))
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
    if(path==='/api/strategy-targets'&&method==='GET'){
      const settings=await nautilusSettings();
      const id=url.searchParams.get('target');
      const targets=id?settings.targets.filter(t=>t.id===id):settings.targets;
      return send(res,200,{targets:await targetViews({python:settings.python,targets}),enabled:Boolean(settings.strategyToken),canImport});
    }
    if(path==='/api/runtime'&&method==='GET'){
      const queue=await root.commit(({db})=>Object.fromEntries(db.prepare(
        'SELECT status,count(*) n FROM jobs WHERE finished_at IS NULL GROUP BY status').all().map(r=>[r.status,r.n])),ctx);
      return send(res,200,{...runtime,queue,...await models.status()});
    }
    const calls=path.match(/^\/api\/model-calls(?:\/([\w-]+)(\/resolve)?)?$/);
    if(calls&&method===(calls[2]?'POST':'GET')){
      const [,id,resolve]=calls;
      const {nautilus}=await store.read();
      if(!authorizedStrategyWrite(req.headers.authorization,nautilus.strategyToken))return send(res,401,{code:'STRATEGY_AUTH_REQUIRED'});
      if(!id){
        const rows=await root.commit(tx=>listCalls(tx),ctx);
        return send(res,200,{calls:rows});
      }
      const call=await root.commit(tx=>showCall(tx,id),ctx);
      if(!call)return send(res,404,{code:'NOT_FOUND'});
      if(!resolve)return send(res,200,call);
      const {action}=await body(req);
      if(action!=='retry'&&action!=='fail')throw Error('BAD_REQUEST');
      await root.commit(tx=>resolveCall(tx,id,action),ctx);
      root.resume();
      return send(res,202,{id,action});
    }
    if(path==='/api/models'&&method==='GET')return send(res,200,{models:await availableModels()});
    const section=path.match(/^\/api\/settings\/(model|nautilus|review|data)$/)?.[1];
    const quotaRequest=path==='/api/settings/model/quota'&&method==='GET';
    const usageRequest=path==='/api/settings/model/usage'&&method==='GET';
    const translation=path==='/api/translate'&&method==='POST';
    if((path==='/api/settings'&&method==='GET')||quotaRequest||usageRequest||translation||(section&&method==='POST')){
      const saved=await store.read();
      const writable=local||await cloudflareSettingsAccess(req.headers['cf-access-jwt-assertion'],saved.data);
      if(path==='/api/settings')return send(res,200,writable?await settingsView(saved):{writable:false});
      if(!writable)return send(res,403,{code:'SETTINGS_ACCESS'});
      if(quotaRequest)return send(res,200,await models.quota().catch(()=>null));
      if(usageRequest)return send(res,200,await root.commit(modelUsage,ctx));
      if((!origin&&req.headers['sec-fetch-site'])||(!local&&origin&&origin!=='https://'+req.headers.host))
        return send(res,403,{code:'SETTINGS_ACCESS'});
      const raw=await body(req,'settings');
      if(translation)return send(res,200,await translate(root,raw,async()=>(await modelSelector())('translator')));
      if(section&&section!=='model'){
        await store.edit(s=>applySettings(s,section,raw));
        if(section==='review')await syncDailySchedule();
        return send(res,200,await settingsView(await store.read()));
      }
      await models.apply(raw);
      await syncDailySchedule(true);
      return send(res,200,await settingsView(await store.read()));
    }
    return send(res,404,{code:'NOT_FOUND'});
  }catch(error){
    const {message,field,reason,params}=error as Error&{field?:string;reason?:string;params?:object};
    const invalid=['BAD_REQUEST','INVALID_DATES','MODEL_REQUIRED','MODEL_UNKNOWN','MODEL_CONNECTION_REQUIRED','MODEL_LIST_FORBIDDEN','EFFORT_UNSUPPORTED',
      'SERVICE_TIER_UNSUPPORTED','MODEL_KEY_INVALID','DIRECT_PROVIDER_CONFIG','DIRECT_PROVIDER_URL','DIRECT_PROVIDER_KEY_REQUIRED','MODEL_CONNECTION_FAILED','MODEL_CREDENTIAL','STRATEGY_TARGET_CONFIG',
      'INVALID_PERFORMANCE_REPORT'];
    const status=message==='STUDY_PAPER_NOT_FOUND'?404:['SANDBOX_UNAVAILABLE','CODEX_BINARY_UNAVAILABLE','STUDY_LITERATURE_UNAVAILABLE'].includes(message)?503:invalid.includes(message)?400:
      ['MODEL_CALL_INACTIVE','TARGETS_CHANGED','STUDY_COMPARISON_MISMATCH'].includes(message)?409:
      message==='PERFORMANCE_REPORT_TOO_LARGE'?413:error instanceof WorkflowError?502:500;
    if(status===500)console.error(error);
    if(res.headersSent)res.end();
    else send(res,status,{code:status===500?'SERVER_ERROR':message,field,reason,params});
  }
});
server.listen(startup.port,startup.host);
for(const sig of ['SIGINT','SIGTERM'])process.once(sig,async ()=>{server.close();server.closeAllConnections();await root.close(ctx);closeDocuments();await closeCodex();process.exit(0);});
