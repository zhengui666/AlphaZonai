import type {JSONType as JsonValue} from 'zod';
import {spawn} from 'node:child_process';
import {readFileSync} from 'node:fs';
import {rm} from 'node:fs/promises';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {metrics, type EvaluationMode, type FactorInputs, type Scores} from './method.ts';
import type {ReceiverSettings} from './strategy.ts';
import {ScoreResources,batchWorkingSet,scoreWorkingSet,prepareWorkingSet,type SnapshotShape} from './score-resources.ts';
import {TimeSeriesBatches} from './score-batches.ts';
import {TurnQueue} from './provider-timings.ts';
import type {BenchmarkFactor,BenchmarkResult,BenchmarkReceipt,Window} from './factor-benchmark.ts';
import type {DecisionRoster} from './research-context.ts';

export type FieldCatalog = {native:string[];index:string[];derived:string[];aliases:Record<string,string>};
export type LabelStats = {
  targetField:string|null; clock:'observations'|'decisions'|'next_release'; horizonMinutes:number;maxAgeSeconds:number|null;
  rows?:number;validRows:number;coverage:number|null;maxGapSeconds:number|null;p50GapSeconds:number|null;p95GapSeconds:number|null;
  p95QuoteEventAgeSeconds?:number|null;p95TargetQuoteEventAgeSeconds?:number|null;p95SourceAgeSeconds?:number|null;
};
export type PreflightFacts={
  supportedModes:EvaluationMode[];completeFields:string[];
  modes:Partial<Record<EvaluationMode,{status:'supported'|'insufficient'|'unknown';detail?:string;longestSeries?:number;validDecisions?:number}>>;
};
export type Coverage=SnapshotShape & {
  warmupSeconds?:number;warmupRows?:number;inputStartNs?:string;
  medianPositiveNativeGapSeconds?:number|null;
  provenance?:{runtime:string;nautilus:string;dataClass:string;timezone:string;order:string;queryDigest:string};
  instruments?:number;instrumentExamples?:string[];columns?:string[];targetField?:string|null;
  startNs?:string;endExclusiveNs?:string;fieldUnits?:Record<string,string>;queryWindow?:Window;
  snapshotId?:string;preparedBenchmarkReceipt?:BenchmarkReceipt;preflightFacts?:PreflightFacts|null;
  fieldCatalog?:Partial<Record<EvaluationMode,FieldCatalog>>;labelStats?:Partial<Record<EvaluationMode,LabelStats>>;
};
export type DriverConfig=SnapshotShape & {
  id:string;rules:{parallel?:number;nanLimit:number};horizon:number;
  catalog?:string;data?:object;fieldUnits?:Record<string,string>;start?:string|number;end?:string|number;evaluationMode?:EvaluationMode;
  targetField?:string|null;instrumentField?:string|null;decisionIntervalSeconds?:number;maxQuoteAgeSeconds?:number;
  maxLabelAgeSeconds?:number;warmupSeconds?:number;labelClockNs?:string[];decisionRoster?:DecisionRoster;
  benchmarkPhase?:'discovery'|'confirmation'|'evaluation';benchmarkWindow?:Window;
  fieldCatalog?:Coverage['fieldCatalog'];provenance?:Coverage['provenance'];snapshotId?:string;preflightFacts?:PreflightFacts|null;preparedBenchmarkReceipt?:BenchmarkReceipt;
  benchmarkComparisons?:'all';fixedReturnControlLag?:number;directions?:Record<string,number>;
};
export type FactorResult={
  failure?:string;detail?:string;coverage?:Record<string,JsonValue>;scores?:Scores;selectionScores?:Scores;
  plan?:{fields:string[];nativeFields:string[];eventFields:string[];operators:string[]};
};
export type EventReport={
  condition:{targetField:string;horizon:number;dropThreshold:number;cooldown:boolean};eligibleRows:number;hits:number;matured:number;missing:number;up:number;flat:number;
  upRate:number|null;meanReturn:number|null;overlapping:number;suppressed:number;
};
type PreflightTiming=(stage:'preflightWait'|'preflight')=>Promise<void>;
type FactorCheck=(code:string,config:DriverConfig,signal:AbortSignal,evaluationMode:EvaluationMode,inputs?:FactorInputs,timing?:PreflightTiming)=>Promise<FactorResult>;
export type Driver = {
  keys:readonly string[];
  contract:string;
  operatorContract?:string;
  sparseContract?:string;
  describe?:(config:DriverConfig,signal:AbortSignal)=>Promise<Coverage>;
  prepare:(config:DriverConfig,signal:AbortSignal)=>Promise<Coverage>;
  preflight?:FactorCheck;
  score:FactorCheck;
  event?:(config:DriverConfig,options:{dropThreshold:number;cooldown:boolean},signal:AbortSignal)=>Promise<EventReport>;
  compare?:(factors:BenchmarkFactor[],config:DriverConfig,signal:AbortSignal,evaluationMode:EvaluationMode)=>Promise<BenchmarkResult>;
  setParallel?:(id:string,parallel?:number)=>void;
  release?:(id:string)=>Promise<void>;
};
export type Workers={stateDir:string;nautilusSettings:()=>Promise<ReceiverSettings>};
const causalOperators=readFileSync(new URL('../skills/cogalpha/causal-operators.md',import.meta.url),'utf8').trim();
const bridge=fileURLToPath(new URL('../quant/bridge.py',import.meta.url));
const preflightWorker=fileURLToPath(new URL('../quant/preflight.py',import.meta.url));
const localScores=new ScoreResources();
function python<T>(executable:string,phase:string,directory:string,body:unknown,signal:AbortSignal) {
  signal.throwIfAborted();
  return new Promise<T>((resolve,reject)=>{
    const args=phase==='preflight'?[preflightWorker,directory]:[bridge,phase,directory];
    const proc=spawn(executable,args,{
      signal,env:{...(['prepare','describe'].includes(phase)?process.env:{PATH:process.env.PATH}),LANG:'C.UTF-8',OPENBLAS_NUM_THREADS:'1',OMP_NUM_THREADS:'1'},stdio:['pipe','pipe','pipe']});
    let out='', err='';
    let processError:Error|undefined;
    proc.stdout.on('data',d=>{out+=d;});
    proc.stderr.on('data',d=>{err=(err+d).slice(-8192);});
    proc.stdin.on('error',()=>{});
    // Abort emits 'error' before the child exits. Return its reservation on close.
    proc.on('error',e=>{processError=e;});
    proc.on('close',(n,termSignal)=>{
      if(processError){reject(processError);return;}
      let result;
      try{result=JSON.parse(out);}catch{}
      if(n===0&&result&&typeof result==='object'&&!Array.isArray(result)){resolve(result);return;}
      if(['prepare','describe','event'].includes(phase)&&typeof result?.error==='string'){
        reject(new Error(result.error));return;
      }
      reject(new Error(err.includes('SANDBOX_UNAVAILABLE')?'SANDBOX_UNAVAILABLE':
        err.includes('BENCHMARK_SNAPSHOT_MISMATCH')?'BENCHMARK_SNAPSHOT_MISMATCH':
        termSignal==='SIGKILL'||err.includes('MemoryError')?'EVALUATOR_RESOURCE':'QUANT_WORKER_FAILED'));
    });
    proc.stdin.end(JSON.stringify(body));
  });
}
const sparseFactorExample=`def factor(df):
    prior = lag(df.close, 1)
    warmup = cumsum(1) < 2
    volume_known = isfinite(df.volume)
    low_volume = volume_known & (df.volume <= 0)
    prices_known = isfinite(df.close) & isfinite(prior)
    abstain = warmup | low_volume
    value = (df.close - prior).where(prices_known & volume_known & ~abstain)
    return pd.DataFrame({"factor": value, "abstain": abstain})`;
const MiB=1024**2;
export function nautilusDriver(workers:Workers):Driver {
  const snapshotDir=(c:DriverConfig)=>join(workers.stateDir,c.id,c.benchmarkPhase??'');
  const batches=new TimeSeriesBatches(localScores,python);
  const peaks=new Map<string,number>();
  const check=(phase:'preflight'|'score'):FactorCheck=>async(code,c,signal,evaluationMode,inputs,timing)=>{
    if(!evaluationMode)throw Error('EVALUATION_MODE_REQUIRED');
    const directory=snapshotDir(c);
    const settings=await workers.nautilusSettings();
    const body={code,nanLimit:c.rules.nanLimit,evaluationMode,inputs,horizon:c.horizon,...(phase==='preflight'&&{preflightFacts:c.preflightFacts,fieldCatalog:c.fieldCatalog})};
    if(phase==='score'&&evaluationMode==='time_series'&&c.snapshotId)
      return batches.submit(directory,settings.python,{...c,snapshotId:c.snapshotId},{...body,evaluationMode},signal);
    const quick=phase==='preflight'&&c.preflightFacts?.supportedModes.includes(evaluationMode)&&
      (inputs?.minHistory??1)===1&&inputs?.windowSeconds===undefined&&inputs?.maxAgeSeconds===undefined&&
      (inputs?.fields??[]).every(field=>c.preflightFacts!.completeFields.includes(field));
    const memory=!quick&&phase==='preflight'&&evaluationMode==='time_series'?await batchWorkingSet(directory,c):null;
    const bytes=quick?256*MiB:memory?memory.sharedBytes+memory.workerBytes:await scoreWorkingSet(directory,c,evaluationMode==='cross_sectional');
    if(phase==='preflight')await timing?.('preflightWait');
    return localScores.run(bytes,signal,async()=>{
      if(phase==='preflight')await timing?.('preflight');
      return python<FactorResult>(settings.python,phase,directory,body,signal);
    });
  };
  // Preparation reads a variable-size catalog. Only one reader may materialize a new snapshot at a time.
  return {
    keys:metrics,
    operatorContract:'Use per-stream row lags, differences, changes, cumulative sums, rolling mean/sum/std/min/max, arithmetic and observed conditions. lag_seconds(x, 300) uses the exact same-stream value 300 seconds earlier, missing without that timestamp. local_minute("America/New_York") returns the active clock minute of day in a literal IANA zone. Only simultaneous decision rows support cs_rank, cs_sum, cs_mean and cs_count. No future data, arbitrary loops, resampling, or elapsed-time rolling.',
    contract:causalOperators+'\nReturn the natural sign. Declare native fields only. minHistory includes the current observation; windowSeconds and maxAgeSeconds are input eligibility rules. Use {} when no declaration is needed.',
    sparseContract:'A known excluded row can abstain even when a different input is missing. Unknown prerequisites alone never justify abstention. Example:\n'+sparseFactorExample,
    describe:async(c,s)=>python<Coverage>((await workers.nautilusSettings()).python,'describe',snapshotDir(c),
      {start:c.start,end:c.end,data:c.data},s),
    prepare:async(c,s)=>prepareSnapshot(c.benchmarkPhase,s,async()=>{
      const {catalog,start,end,data,horizon,targetField,instrumentField,fieldUnits,
        decisionIntervalSeconds,maxQuoteAgeSeconds,maxLabelAgeSeconds,warmupSeconds,labelClockNs,decisionRoster,benchmarkPhase,benchmarkWindow,fixedReturnControlLag}=c;
      // An explicit quote clock adds midpoint diagnostics only during preparation.
      const evaluationMode=c.evaluationMode==='time_series'&&decisionIntervalSeconds?undefined:c.evaluationMode;
      const query=data as {identifiers?:string[];data_cls?:string}|undefined;
      const streams=Array.isArray(query?.identifiers)?query.identifiers.length:undefined;
      const panel=evaluationMode!=='time_series';
      const duration=benchmarkWindow?Number(benchmarkWindow.endExclusiveNs)-Number(benchmarkWindow.startNs):[start,end];
      const key=JSON.stringify([catalog,query?.data_cls??'Bar',streams,panel,duration,decisionIntervalSeconds,warmupSeconds,labelClockNs?.length]);
      const bytes=prepareWorkingSet(c,panel,streams,peaks.get(key));
      return localScores.run(bytes,s,async()=>{
        const {preparePeakBytes,...coverage}=await python<Coverage & {preparePeakBytes?:number}>(
          (await workers.nautilusSettings()).python,'prepare',snapshotDir(c),
          {catalog,start,end,data,horizon,targetField,instrumentField,fieldUnits,evaluationMode,
            decisionIntervalSeconds,maxQuoteAgeSeconds,maxLabelAgeSeconds,warmupSeconds,labelClockNs,decisionRoster,benchmarkPhase,benchmarkWindow,fixedReturnControlLag},s);
        if(preparePeakBytes){
          if(peaks.size>=64)peaks.delete(peaks.keys().next().value!);
          peaks.set(key,preparePeakBytes);
        }
        return coverage;
      },'prepare');
    }),
    event:async(c,options,s)=>{
      const directory=snapshotDir(c);
      return localScores.run(await scoreWorkingSet(directory,c,false),s,async()=>
        python<EventReport>((await workers.nautilusSettings()).python,'event',directory,
          {...options,targetField:c.targetField,horizon:c.horizon},s));
    },
    preflight:check('preflight'),
    score:check('score'),
    compare:async(factors,c,signal,evaluationMode)=>{
      const directory=snapshotDir(c);
      const [settings,bytes]=await Promise.all([workers.nautilusSettings(),scoreWorkingSet(directory,c,evaluationMode==='cross_sectional')]);
      const body={factors,dataClass:c.provenance?.dataClass,fieldUnits:c.fieldUnits,evaluationMode,nanLimit:c.rules.nanLimit,targetField:c.targetField,benchmarkWindow:c.benchmarkWindow,snapshotId:c.snapshotId,
        horizon:c.horizon,decisionIntervalSeconds:c.decisionIntervalSeconds,maxQuoteAgeSeconds:c.maxQuoteAgeSeconds,maxLabelAgeSeconds:c.maxLabelAgeSeconds,
        warmupSeconds:c.warmupSeconds,labelClockNs:c.labelClockNs,decisionRoster:c.decisionRoster,
        benchmarkComparisons:c.benchmarkComparisons,fixedReturnControlLag:c.fixedReturnControlLag,preparedBenchmarkReceipt:c.preparedBenchmarkReceipt,benchmarkPhase:c.benchmarkPhase,directions:c.directions};
      return localScores.run(bytes,signal,()=>python<BenchmarkResult>(settings.python,'compare',directory,body,signal));
    },
    setParallel:(id,limit)=>batches.setParallel(id,limit),
    release:async id=>{
      batches.forget(id);
      // This directory is private to the evaluator. The durable measurements live in SQLite.
      if(!/^[A-Za-z0-9_-]+$/.test(id))throw Error('INVALID_SNAPSHOT_ID');
      for(const name of ['features.parquet','labels.parquet','decisions.parquet','decision_labels.parquet','features.tmp','labels.tmp','decisions.tmp','decision_labels.tmp'])
        await rm(join(workers.stateDir,id,name),{force:true});
      for(const phase of ['score-cache','discovery','confirmation','evaluation'])await rm(join(workers.stateDir,id,phase),{recursive:true,force:true});
    },
  };
}

// Rotate preparation phases so a batch of measurements cannot starve active research.
const preparations=new TurnQueue();
async function prepareSnapshot<T>(phase:DriverConfig['benchmarkPhase'],signal:AbortSignal,work:()=>Promise<T>){
  const release=await preparations.acquire(phase??'discovery',1,signal);
  try{return await work();}finally{release();}
}
