import {timingSafeEqual} from 'node:crypto';
import type {ServerResponse} from 'node:http';
import {isDeepStrictEqual} from 'node:util';
import type {RecordWatch,Tx} from './store.ts';
import type {Settings} from './settings.ts';
import {type ModelView,bindAccount,researchProfileNames,resolveResearchProfiles,runModel} from './model-settings.ts';
import {paper,minute} from './method.ts';
import type {runAdmission} from './research-context.ts';
import {sameRunAdmission} from './research-context.ts';
import {RunIndex,editRun,type RunInput,type RunRecordData} from './run-state.ts';

export function runConfiguration(admission:ReturnType<typeof runAdmission>,settings:Settings,available:ModelView[]){
  if(!available.length)throw Error('MODEL_CREDENTIAL');
  const {model:{defaults,profiles},data:{catalog,factorSources}}=settings;
  const base=defaults??(researchProfileNames.every(role=>profiles?.[role])?profiles?.lead:undefined);
  const selected=bindAccount(runModel(admission,base,available),settings.model);
  const {id,preset,model,connection,effort,serviceTier,singleModel,parallel,generations,maxCandidates,maxModelCalls,plateauWindow,...scope}=admission;
  const rules={...(preset==='paper'?paper:minute),generations,maxCandidates,maxModelCalls,
    ...(parallel&&{parallel}),...(plateauWindow!==undefined&&{plateauWindow})};
  const input:RunInput={...scope,rules};
  const sources={...(scope.localFactorSearch&&factorSources?.local&&{local:factorSources.local}),
    ...(scope.webResearch&&factorSources?.public&&{public:factorSources.public})};
  return {id,preset,...selected,profiles:resolveResearchProfiles(selected,singleModel?undefined:profiles,available,settings.model),input,catalog,
    ...(Object.keys(sources).length&&{factorSources:sources})};
}

export async function existingRun(tx:Tx,admission:ReturnType<typeof runAdmission>){
  if(!(await tx.edit(RunIndex)).runs[admission.id])return false;
  const run=await editRun(tx,admission.id);
  if(!sameRunAdmission(run.admission,admission))throw Error('RUN_ID_CONFLICT');
  return true;
}

export function runStatus(run:RunRecordData,params:URLSearchParams){
  const {id,status,progress,current,limit,pauseSeq,error,stopReason,candidateSubmissions,modelSubmissions}=run;
  const strategy=params.get('strategy'),target=params.get('target');
  const strategies=Object.fromEntries(Object.values(run.strategies??{}).flatMap(s=>{
    if(strategy&&s.id!==strategy)return [];
    const deployments=Object.fromEntries(Object.entries(s.deployments).flatMap(([key,d])=>
      target&&key!==target?[]:[[key,{status:d.status,error:d.error}]]));
    return [[s.id,{id:s.id,status:s.status,deployments,error:s.error,blockedCallId:s.blockedCallId}]];
  }));
  return {id,status,current,limit,pauseSeq,error,cleanupPending:run.cleanupPending,stopReason,candidateSubmissions,modelSubmissions,
    blockedReason:run.blockedReason,blockedCallId:run.blockedCallId,parallelOverride:run.parallelOverride,modelAttempts:run.modelAttempts??0,
    possibleDuplicateCharges:run.possibleDuplicateCharges??0,usageComplete:run.usageComplete,
    ...(progress&&{progress:{completed:progress.completed,total:progress.total,startedAt:progress.startedAt,
      promotion:progress.promotion,timingsMs:progress.timingsMs,activeCount:Object.keys(progress.active??{}).length,
      active:Object.fromEntries(Object.entries(progress.active??{}).map(([key,{stage}])=>[key,{stage}]))}}),
    ...(run.strategies&&{strategies})};
}

export function streamRun(res:ServerResponse,watch:RecordWatch<RunRecordData>,params:URLSearchParams){
  res.writeHead(200,{'Content-Type':'text/event-stream','Cache-Control':'no-cache','X-Accel-Buffering':'no'});
  let version=0,paused=false,latest:ReturnType<typeof runStatus>|undefined,sent:typeof latest;
  function flush(){
    if(paused||!latest||isDeepStrictEqual(sent,latest)||res.destroyed)return;
    sent=latest;
    paused=!res.write('data: '+JSON.stringify({...sent,version:++version})+'\n\n');
  }
  const push=(value:RunRecordData)=>{latest=runStatus(value,params);flush();};
  const pulse=setInterval(()=>{if(!paused&&!res.destroyed)paused=!res.write(': keepalive\n\n');},15000);
  res.on('drain',()=>{paused=false;flush();});
  res.on('close',()=>{clearInterval(pulse);watch.stop();});
  push(watch.value);
  watch.start(async call=>{if(call.kind==='value')push(call.value);});
}

export function agentWriteError(headers:{origin?:string;browser?:string;authorization?:string;localHost:boolean},expected?:string){
  if(headers.origin!==undefined||headers.browser!==undefined)return 'WEB_READ_ONLY';
  if(!expected)return headers.localHost?null:'AGENT_AUTH_REQUIRED';
  const supplied=Buffer.from(headers.authorization??'');
  const wanted=Buffer.from('Bearer '+expected);
  return supplied.length===wanted.length&&timingSafeEqual(supplied,wanted)?null:'AGENT_AUTH_REQUIRED';
}
