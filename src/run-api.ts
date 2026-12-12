import {timingSafeEqual} from 'node:crypto';
import type {ServerResponse} from 'node:http';
import type {DocumentWatch,Tx} from '@earendil-works/pi-durable';
import type {Settings} from './settings.ts';
import {modelView,researchProfileNames,resolveResearchProfiles,runModel} from './model-settings.ts';
import {paper,minute} from './method.ts';
import type {runAdmission} from './research-context.ts';
import {sameRunAdmission} from './research-context.ts';
import {RunIndex,editRun,type RunInput,type RunRecordData} from './run-state.ts';

export function runConfiguration(admission:ReturnType<typeof runAdmission>,settings:Settings,available:ReturnType<typeof modelView>[]){
  if(!available.length)throw Error('MODEL_CREDENTIAL');
  const {model:{defaults,profiles},data:{catalog,factorSources}}=settings;
  const base=defaults??(researchProfileNames.every(role=>profiles?.[role])?profiles?.lead:undefined);
  const selected=runModel(admission,base,available);
  const {id,preset,model,provider,thinking,speed,parallel,generations,maxCandidates,maxModelCalls,plateauWindow,...scope}=admission;
  const rules={...(preset==='paper'?paper:minute),generations,maxCandidates,maxModelCalls,
    ...(parallel&&{parallel}),...(plateauWindow!==undefined&&{plateauWindow})};
  const input:RunInput={...scope,rules};
  const sources={...(scope.localFactorSearch&&factorSources?.local&&{local:factorSources.local}),
    ...(scope.webResearch&&factorSources?.public&&{public:factorSources.public})};
  return {id,preset,...selected,profiles:resolveResearchProfiles(selected,profiles,available),input,catalog,
    ...(Object.keys(sources).length&&{factorSources:sources})};
}

export async function existingRun(tx:Tx,admission:ReturnType<typeof runAdmission>){
  if(!(await tx.doc(RunIndex)).runs[admission.id])return false;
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
    return [[s.id,{id:s.id,status:s.status,deployments,error:s.error}]];
  }));
  return {id,status,current,limit,pauseSeq,error,cleanupPending:run.cleanupPending,stopReason,candidateSubmissions,modelSubmissions,
    ...(progress&&{progress:{completed:progress.completed,total:progress.total,startedAt:progress.startedAt,
      promotion:progress.promotion,timingsMs:progress.timingsMs,activeCount:Object.keys(progress.active??{}).length}}),
    ...(run.strategies&&{strategies})};
}

export function streamRun(res:ServerResponse,watch:DocumentWatch<RunRecordData>,params:URLSearchParams){
  res.writeHead(200,{'Content-Type':'text/event-stream','Cache-Control':'no-cache','X-Accel-Buffering':'no'});
  let version=0,paused=false,latest:ReturnType<typeof runStatus>|undefined;
  function flush(){
    if(paused||!latest||res.destroyed)return;
    const data=latest;
    latest=undefined;
    paused=!res.write('data: '+JSON.stringify({...data,version:++version})+'\n\n');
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
