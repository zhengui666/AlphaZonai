import {defineDoc,defineDocFamily,defineSignal,type ConversationId,type TaskId,type TaskOutcome,type Tx} from '@earendil-works/pi-durable';
import {obj,str} from '@earendil-works/pi-schema';
import type {JsonValue} from '@earendil-works/chord/json';
import type {Candidate,CandidateTimings,EvaluationMode,Rules,FrozenSelection} from './method.ts';
import type {ModelChoice,ResearchProfiles} from './model-settings.ts';
import type {Coverage} from './driver.ts';
import type {FactorLibrary,FactorSources} from './factor-discovery.ts';
import type {ModeBenchmark,Window} from './factor-benchmark.ts';
import type {ResearchSearch,WebSearch} from './public-research.ts';
import type {StrategyRecord} from './strategy-tasks.ts';
import {interruptResearchCalls,type ResearchCall} from './provider-timings.ts';

export type RunInput={
  start:number|string;end:number|string;horizon:number;seed:number;direction:string;
  rules:Rules;webResearch:boolean;localFactorSearch:boolean;parentRevisionIds?:string[];
  decisionIntervalSeconds?:number;maxQuoteAgeSeconds?:number;maxLabelAgeSeconds?:number;
  data:{data_cls?:string;identifiers?:string[]}&Record<string,JsonValue>;
  evaluationMode?:EvaluationMode;benchmarkComparisons?:'all';fixedReturnControlLag?:number;
  instrumentField?:string;targetField?:string;fieldUnits?:Record<string,string>;
};
export type RunConfig=RunInput & ModelChoice & {
  id:string;preset:string;catalog:string;profiles:ResearchProfiles;factorSources?:FactorSources;
  benchmarkPhase?:'discovery'|'confirmation';discoveryWindow?:Window;dataSource?:{data_cls:string;identifiers?:unknown[];instrumentOrBarTypeCount?:number};
  featureColumns?:string[];preflightFacts?:Coverage['preflightFacts'];fieldCatalog?:Coverage['fieldCatalog'];
  confirmationStartNs?:string;labelStats?:Coverage['labelStats'];snapshotId?:string;preparedBenchmarkReceipt?:Coverage['preparedBenchmarkReceipt'];
  rows?:number;maxInstrumentRows?:number;decisionRows?:number;instruments?:number;labelRows?:number;
  decisionLabelRows?:number;instrumentExamples?:string[];
};

export type RunProgress={
  completed:number;total:number;startedAt:number;leadStartedAt?:number;
  timingsMs:{leadPlanning?:number;wall?:number};modelCalls?:Record<string,ResearchCall>;
  active?:Record<string,{stage:Exclude<keyof CandidateTimings,'queue'>;since:number;timingsMs:CandidateTimings}>;
  promotionReserve?:number;
  promotion?:{completed:number;total:number};
};
export type Lead={briefs:Record<string,string>;sessionId?:ConversationId;sources?:{id:string;title:string;url?:string}[]};
export type Shortlist={id:string;revisionId:string;direction?:1|-1}[];
type Example=Pick<Candidate,'id'|'direction'|'failure'|'detail'|'scores'|'reviews'|'discoveryBenchmark'>&{revisionId?:string;hypothesis?:string;formula?:string;reason?:string};
export type Feedback={sample:{positive:Example[];negative:Example[];unscored:Example[]}};
export type GenerationRecord={
  index:number;lead:Lead;startedAt:number;timingsMs:RunProgress['timingsMs'];modelCalls?:Record<string,ResearchCall>;
  exploratory:boolean;keys:string[];rows:Candidate[];parents:string[];elites:string[];
  selection:FrozenSelection;reasons:Record<string,string>;feedback:Feedback;
  benchmarks?:ModeBenchmark[];confirmationShortlist?:Shortlist;
  failures:Record<string,number>;firstFailure?:{code:string;stage:string;candidateId:string};
};
type Status='queued'|'running'|'pausing'|'paused'|'stopped'|'completed'|'failed';
export type RunRecordData=ModelChoice & {
  id:string;task:TaskId<null>;admission:Record<string,JsonValue>;preset:string;profiles:ResearchProfiles;
  input:RunInput;status:Status;created:string;current:number;generations:GenerationRecord[];limit:number;
  parallelOverride?:number|null;pauseSeq?:number;waitingFor?:string;progress?:RunProgress;
  error?:string;stopReason?:string;cleanupPending?:boolean;
  coverage?:Coverage;benchmarkWindows?:{discovery:Window;confirmation?:Window;confirmationFailure?:string};
  discoveryCoverage?:Coverage;confirmationCoverage?:Coverage;factorLibrary?:FactorLibrary;
  parentSelection?:{requested:string[];eligible:string[];skipped:{id:string;reason:string;code:string}[]};
  researchSearches?:ResearchSearch[];webSearches?:WebSearch[];confirmationShortlist?:Shortlist;
  strategies?:Record<string,StrategyRecord>;modelSubmissions:number;candidateSubmissions:number;
  exposure?:{window:Window;priorRuns:string[]};measurements?:{distinctImplementations:number;admitted:number;passed:number};
};
export type RunSummary=Pick<RunRecordData,'id'|'preset'|'status'|'created'|'current'|'cleanupPending'|'error'|'stopReason'>&{direction:string;hasStrategies?:boolean};
const checkpointWhen=(_value:unknown,_ops:unknown,info:{deltasSinceBase:number})=>info.deltasSinceBase>=255;
export const RunIndex=defineDoc<{runs:Record<string,RunSummary>}>({
  kind:'alpha.run.index',version:1,scope:'session',initial:()=>({runs:{}}),checkpointWhen,
});
export const RunRecord=defineDocFamily<RunRecordData,RunRecordData|null>({
  kind:'alpha.run',version:1,scope:'session',family:true,checkpointWhen,
  initial:record=>{if(!record)throw Error('RUN_MISSING');return record;},
});
export const Resume=defineSignal({name:'alpha.resume',version:1,schema:obj({action:str()})});

export async function indexRun(tx:Tx,record:RunRecordData){
  const {id,preset,status,created,current,input,cleanupPending,error,stopReason}=record;
  (await tx.doc(RunIndex)).runs[id]={id,preset,status,created,current,direction:input.direction,...(record.strategies&&{hasStrategies:true}),...(error&&{error}),...(stopReason&&{stopReason}),...(cleanupPending&&{cleanupPending})};
}
export async function createRun(tx:Tx,record:RunRecordData){
  if(Object.hasOwn((await tx.doc(RunIndex)).runs,record.id))throw Error('RUN_ID_CONFLICT');
  await tx.doc(RunRecord,record.id,record);
  await indexRun(tx,record);
}
export function editRun(tx:Tx,id:string):Promise<RunRecordData>{
  return tx.doc(RunRecord,id,null);
}
export function runParallel(run:Pick<RunRecordData,'parallelOverride'>,fallback?:number){
  return run.parallelOverride===null?undefined:run.parallelOverride??fallback;
}
export function terminal(status:Status){
  return status==='stopped'||status==='completed'||status==='failed';
}
async function controllable(tx:Tx,id:string){
  const summary=(await tx.doc(RunIndex)).runs[id];
  if(!summary||terminal(summary.status))return;
  const run=await editRun(tx,id);
  const task=await tx.task(run.task);
  if(task&&!task.abortRequested&&task.state.status!=='terminal'&&task.state.status!=='completing')return run;
}
export async function setRunParallel(tx:Tx,id:string,parallel:number|null){
  if(parallel!==null&&(!Number.isSafeInteger(parallel)||parallel<1))throw Error('BAD_REQUEST');
  const run=await controllable(tx,id);
  if(!run)return false;
  run.parallelOverride=parallel;
  return true;
}
export async function controlRun(tx:Tx,id:string,command:'pause'|'resume',expectedPauseSeq?:number){
  const run=await controllable(tx,id);
  if(!run)return false;
  if(command==='pause'){
    if(run.status==='paused'||run.status==='pausing')return true;
    run.status='pausing';
  }else{
    if(expectedPauseSeq!==undefined&&expectedPauseSeq!==(run.pauseSeq??0))return false;
    if(run.status==='paused'){
      if(!run.waitingFor||await tx.signal(run.task,Resume,run.waitingFor,{action:'resume'})!=='delivered')return false;
      delete run.waitingFor;
    }else if(run.status!=='pausing')return true;
    run.status='running';
  }
  await indexRun(tx,run);
  return true;
}
export function finishLeadTiming(progress:RunProgress|undefined,now:number){
  if(progress?.leadStartedAt==null)return;
  progress.timingsMs.leadPlanning=Math.max(0,now-progress.leadStartedAt);
  delete progress.leadStartedAt;
}
export function finishTiming(progress:RunProgress|undefined,now:number){
  if(!progress)return;
  interruptResearchCalls(progress.modelCalls);
  finishLeadTiming(progress,now);
  progress.timingsMs.wall??=Math.max(0,now-progress.startedAt);
  delete progress.active;
}
export async function closeRun(tx:Tx,run:RunRecordData,outcome:TaskOutcome<null>,now:number,cleanupPending=false){
  finishTiming(run.progress,now);
  delete run.waitingFor;
  if(outcome.status==='completed')run.status='completed';
  else if(outcome.status==='aborted')run.status='stopped';
  else{
    run.status='failed';
    run.error=outcome.status==='failed'?outcome.error.message:'TASK_'+outcome.status.toUpperCase();
  }
  if(cleanupPending)run.cleanupPending=true;
  await indexRun(tx,run);
  return {status:'terminal' as const,outcome};
}

// A fault or an orphan can bypass every application phase, including abort.
export async function reconcileRuns(tx:Tx,id?:string){
  const {runs}=await tx.doc(RunIndex);
  const cleanup:string[]=[];
  for(const key of id?[id]:Object.keys(runs)){
    const summary=runs[key];
    if(!summary)continue;
    if(summary.cleanupPending){cleanup.push(key);continue;}
    if(terminal(summary.status))continue;
    const run=await editRun(tx,key);
    const task=await tx.task(run.task);
    if(task&&task.state.status!=='terminal')continue;
    await closeRun(tx,run,(task?.state.outcome as TaskOutcome<null>|undefined)??{status:'orphaned',reason:'Task missing'},task?.endedAt??Date.now(),true);
    cleanup.push(key);
  }
  return cleanup;
}
export async function confirmCleanup(tx:Tx,id:string){
  const run=await editRun(tx,id);
  delete run.cleanupPending;
  await indexRun(tx,run);
}

// Only disclose that another run examined overlapping data. Its results must not enter the Lead context.
const Exposures=defineDoc<{windows:Record<string,Window & {queryDigest?:string}>}>({
  kind:'alpha.confirmations',version:1,scope:'session',initial:()=>({windows:{}}),checkpointWhen,
});
export async function markExposure(tx:Tx,run:RunRecordData,window:Window){
  const {windows}=await tx.doc(Exposures);
  const queryDigest=run.confirmationCoverage?.provenance?.queryDigest;
  const priorRuns=Object.keys(windows).filter(id=>id!==run.id&&windows[id].queryDigest===queryDigest
    &&BigInt(windows[id].startNs)<BigInt(window.endExclusiveNs)
    &&BigInt(windows[id].endExclusiveNs)>BigInt(window.startNs));
  windows[run.id]={...window,...(queryDigest&&{queryDigest})};
  run.exposure={window,priorRuns};
}
