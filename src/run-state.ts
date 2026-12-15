import {tableRecord,type JobId,type JobOutcome,type Tx} from './store.ts';
import type {JSONType as JsonValue} from 'zod';
import type {Candidate,CandidateTimings,EvaluationMode,Rules,FrozenSelection} from './method.ts';
import type {ModelChoice,ResearchProfiles} from './model-settings.ts';
import type {Coverage} from './driver.ts';
import type {FactorLibrary,FactorSources} from './factor-discovery.ts';
import type {ModeBenchmark,Window} from './factor-benchmark.ts';
import type {ResearchSearch,WebSearch} from './public-research.ts';
import type {StrategyRecord} from './strategy-tasks.ts';
import type {DecisionRoster,researchDataSource} from './research-context.ts';
import {interruptResearchCalls,type ResearchCall} from './provider-timings.ts';

export type RunInput={
  start:number|string;end:number|string;horizon:number;seed:number;direction:string;
  rules:Rules;webResearch:boolean;localFactorSearch:boolean;parentRevisionIds?:string[];
  decisionIntervalSeconds?:number;maxQuoteAgeSeconds?:number;maxLabelAgeSeconds?:number;warmupSeconds?:number;labelClockNs?:string[];decisionRoster?:DecisionRoster;
  data:{data_cls?:string;identifiers?:string[]}&Record<string,JsonValue>;
  evaluationMode?:EvaluationMode;benchmarkComparisons?:'all';fixedReturnControlLag?:number;
  instrumentField?:string;targetField?:string;fieldUnits?:Record<string,string>;
};
export type DiscoveryControl={mode:EvaluationMode;id:string;rawRankIC:number;rawIC:number;formula?:string;rows?:number};
export type RunConfig=RunInput & ModelChoice & {
  id:string;preset:string;catalog:string;profiles:ResearchProfiles;factorSources?:FactorSources;
  benchmarkPhase?:'discovery'|'confirmation';discoveryWindow?:Window;dataSource?:ReturnType<typeof researchDataSource>;
  featureColumns?:string[];preflightFacts?:Coverage['preflightFacts'];fieldCatalog?:Coverage['fieldCatalog'];
  medianPositiveNativeGapSeconds?:number|null;discoveryControls?:DiscoveryControl[];confirmationStartNs?:string;labelStats?:Coverage['labelStats'];snapshotId?:string;preparedBenchmarkReceipt?:Coverage['preparedBenchmarkReceipt'];
  rows?:number;maxInstrumentRows?:number;decisionRows?:number;instruments?:number;labelRows?:number;
  warmupRows?:number;inputStartNs?:string;
  decisionLabelRows?:number;instrumentExamples?:string[];
};

export type RunProgress={
  completed:number;total:number;startedAt:number;leadStartedAt?:number;
  timingsMs:{leadPlanning?:number;wall?:number};modelCalls?:Record<string,ResearchCall>;
  active?:Record<string,{stage:Exclude<keyof CandidateTimings,'queue'>;since:number;timingsMs:CandidateTimings}>;
  promotionReserve?:number;priorContenders?:number;unscored?:number;
  promotion?:{completed:number;total:number};
};
export type Lead={briefs:Record<string,string>;components?:Record<string,string[]>;sessionId?:string;sources?:{id:string;title:string;url?:string}[]};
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
type Status='stopping'|'blocked'|'queued'|'running'|'pausing'|'paused'|'stopped'|'completed'|'failed';
export type RunRecordData=ModelChoice & {
  id:string;task:JobId<null>;admission:Record<string,JsonValue>;preset:string;profiles:ResearchProfiles;
  input:RunInput;status:Status;created:string;current:number;generations:GenerationRecord[];limit:number;
  parallelOverride?:number|null;pauseSeq?:number;waitingFor?:string;progress?:RunProgress;
  error?:string;stopReason?:string;cleanupPending?:boolean;
  coverage?:Coverage;benchmarkWindows?:{discovery:Window;confirmation?:Window;confirmationFailure?:string};
  discoveryCoverage?:Coverage;confirmationCoverage?:Coverage;factorLibrary?:FactorLibrary;
  parentSelection?:{requested:string[];eligible:string[];skipped:{id:string;reason:string;code:string}[]};
  researchSearches?:ResearchSearch[];webSearches?:WebSearch[];confirmationShortlist?:Shortlist;
  blockedCallId?:string;blockedReason?:string;modelAttempts?:number;possibleDuplicateCharges?:number;usageComplete?:boolean;
  strategies?:Record<string,StrategyRecord>;modelSubmissions:number;candidateSubmissions:number;
  exposure?:Exposure;discoveryExposure?:Exposure;measurements?:{distinctImplementations:number;admitted:number;passed:number};
};
export type RunSummary=Pick<RunRecordData,'id'|'preset'|'status'|'created'|'current'|'cleanupPending'|'error'|'stopReason'>&{direction:string;hasStrategies?:boolean};
export const RunIndex=tableRecord<{runs:Record<string,RunSummary>}>({
  table:'run_index',initial:()=>({runs:{}}),
});
export const RunRecord=tableRecord<RunRecordData,RunRecordData|null>({
  table:'runs',
  initial:record=>{if(!record)throw Error('RUN_MISSING');return record;},
});

export async function indexRun(tx:Tx,record:RunRecordData){
  const {id,preset,status,created,current,input,cleanupPending,error,stopReason}=record;
  (await tx.edit(RunIndex)).runs[id]={id,preset,status,created,current,direction:input.direction,...(record.strategies&&{hasStrategies:true}),...(error&&{error}),...(stopReason&&{stopReason}),...(cleanupPending&&{cleanupPending})};
}
export async function createRun(tx:Tx,record:RunRecordData){
  if(Object.hasOwn((await tx.edit(RunIndex)).runs,record.id))throw Error('RUN_ID_CONFLICT');
  await tx.edit(RunRecord,record.id,record);
  await indexRun(tx,record);
}
export function editRun(tx:Tx,id:string):Promise<RunRecordData>{
  return tx.edit(RunRecord,id,null);
}
export function runParallel(run:Pick<RunRecordData,'parallelOverride'>,fallback?:number){
  return run.parallelOverride===null?undefined:run.parallelOverride??fallback;
}
export function terminal(status:Status){
  return status==='stopped'||status==='completed'||status==='failed';
}
async function controllable(tx:Tx,id:string){
  const summary=(await tx.edit(RunIndex)).runs[id];
  if(!summary||terminal(summary.status))return;
  const run=await editRun(tx,id);
  const task=await tx.job(run.task);
  if(task&&!task.abortRequested&&task.state.status!=='terminal')return run;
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
  if(!run||run.status==='blocked')return false;
  if(command==='pause'){
    if(run.status==='paused'||run.status==='pausing')return true;
    run.status='pausing';
  }else{
    if(expectedPauseSeq!==undefined&&expectedPauseSeq!==(run.pauseSeq??0))return false;
    if(run.status==='paused'){
      if(!run.waitingFor||!tx.resumePause(run.task,run.waitingFor))return false;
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
export async function closeRun(tx:Tx,run:RunRecordData,outcome:JobOutcome<null>,now:number,cleanupPending=false){
  finishTiming(run.progress,now);
  delete run.waitingFor;
  delete run.blockedReason;
  delete run.blockedCallId;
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
  const {runs}=await tx.edit(RunIndex);
  const cleanup:string[]=[];
  for(const key of id?[id]:Object.keys(runs)){
    const summary=runs[key];
    if(!summary)continue;
    if(!summary.cleanupPending&&terminal(summary.status))continue;
    const run=await editRun(tx,key);
    const task=await tx.job(run.task);
    if(task&&task.state.status!=='terminal')continue;
    if(summary.cleanupPending){cleanup.push(key);continue;}
    await closeRun(tx,run,(task?.state.outcome as JobOutcome<null>|undefined)??{status:'orphaned',reason:'Task missing'},task?.endedAt??Date.now(),true);
    cleanup.push(key);
  }
  return cleanup;
}
export async function confirmCleanup(tx:Tx,id:string){
  const run=await editRun(tx,id);
  delete run.cleanupPending;
  await indexRun(tx,run);
}

type Phase='discovery'|'confirmation'|'evaluation';
export type Exposure={window:Window;priorRuns:string[];history:'local';overlaps:{
  id:string;phase:Phase;query:'same'|'different'|'unknown';startNs:string;endExclusiveNs:string
}[]};
type ExposureWindow=Window & {queryDigest?:string;phase?:Phase;owner?:string};

// Store time intersections only. Never feed prior scores back into research.
export async function registerWindow(tx:Tx,id:string,phase:Phase,window:Window,queryDigest?:string):Promise<Exposure>{
  const start=BigInt(window.startNs),end=BigInt(window.endExclusiveNs);
  // Filter on inclusive bounds so the exclusive end can be one past the last int64 nanosecond.
  const windows=tx.db.prepare(`SELECT id,data FROM exposures
    WHERE CAST(data->>'$.startNs' AS INTEGER)<=CAST(? AS INTEGER)
      AND CAST(data->>'$.endExclusiveNs' AS INTEGER)>=CAST(? AS INTEGER) ORDER BY rowid`)
    .iterate(String(end-1n),String(start+1n));
  const overlaps:Exposure['overlaps']=[];
  const priorRuns:string[]=[];
  for(const row of windows){
    const other:ExposureWindow=JSON.parse(String(row.data));
    const owner=other.owner??String(row.id);
    const previous=other.phase??'confirmation';
    if(owner===id&&(phase==='evaluation')===(previous==='evaluation'))continue;
    const startNs=BigInt(other.startNs)>start?other.startNs:window.startNs;
    const endExclusiveNs=BigInt(other.endExclusiveNs)<end?other.endExclusiveNs:window.endExclusiveNs;
    if(BigInt(startNs)>=BigInt(endExclusiveNs))continue;
    const query=!queryDigest||!other.queryDigest?'unknown':queryDigest===other.queryDigest?'same':'different';
    overlaps.push({id:owner,phase:previous,query,startNs,endExclusiveNs});
    if(previous==='confirmation'&&query==='same')priorRuns.push(owner);
  }
  tx.db.prepare(`INSERT INTO exposures(id,data) VALUES (?,?)
    ON CONFLICT(id) DO UPDATE SET data=excluded.data,revision=revision+1 WHERE data<>excluded.data`)
    .run(phase==='confirmation'?id:phase+':'+id,JSON.stringify({...window,phase,owner:id,...(queryDigest&&{queryDigest})}));
  return {window,history:'local',overlaps,priorRuns};
}
export async function markExposure(tx:Tx,run:RunRecordData,window:Window){
  run.exposure=await registerWindow(tx,run.id,'confirmation',window,run.confirmationCoverage?.provenance?.queryDigest);
}
