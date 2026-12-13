import {ScoreResourceError} from './score-resources.ts';
import {createHash} from 'node:crypto';
import type {Coverage,Driver,FactorResult} from './driver.ts';
import {orientScores,predictiveKeys,rng,select,shuffle,signedSupport,type Candidate,type EvaluationMode} from './method.ts';
import {benchmarkGeneration,benchmarkParents,discoveryQuality,needsComparison,improvementVerdict,incrementalEvidence,type ModeBenchmark} from './factor-benchmark.ts';
import {independentSources,type DiscoveredFactor} from './factor-discovery.ts';
import {revisionId} from './evolution.ts';
import type {ParentSource} from './planning.ts';
import type {Feedback,GenerationRecord,RunConfig,RunRecordData,Shortlist} from './run-state.ts';
import {saveLibraryBenchmark,saveLibraryConfirmation,setLibraryEvaluation} from './factor-library.ts';
import type {Tx} from './store.ts';
import {researchDataSource} from './research-context.ts';

type Windows=Partial<NonNullable<RunRecordData['benchmarkWindows']>>;
export function insufficientData(coverage:Coverage,mode?:EvaluationMode){
  if(coverage.rows===0)return 'NO_RESEARCH_OBSERVATIONS';
  const modes:EvaluationMode[]=mode?[mode]:['time_series','cross_sectional'];
  if(modes.every(m=>(m==='time_series'?coverage.labelRows:coverage.decisionLabelRows)===0))return 'NO_RESEARCH_LABELS';
  if(modes.every(m=>coverage.preflightFacts?.modes[m]?.status==='insufficient'||
    coverage.fieldCatalog&&!coverage.fieldCatalog[m]||
    (m==='time_series'?coverage.labelRows:coverage.decisionLabelRows)===0))return 'INSUFFICIENT_SUPPORT';
}

export function preparedContext(config:RunConfig,coverage:Coverage):Partial<RunConfig>{
  const {columns,fieldUnits,targetField,fieldCatalog,instrumentExamples,queryWindow,startNs,endExclusiveNs,...numbers}=coverage;
  return {...numbers,...(columns&&{featureColumns:columns}),...(fieldCatalog&&{fieldCatalog}),
    ...(targetField&&{targetField}),...(fieldUnits&&{fieldUnits:{...fieldUnits,...config.fieldUnits}}),
    ...(config.webResearch&&instrumentExamples&&{instrumentExamples}),dataSource:researchDataSource(config.data)};
}

function failureStage(code:string){
  if(code==='MODEL_BUDGET_EXHAUSTED')return;
  if(code.startsWith('MODEL_'))return 'model';
  if(/^(EVALUATOR_|EVALUATION_FAILED|SANDBOX_|QUANT_WORKER_|SNAPSHOT_|BENCHMARK_PREPARATION_FAILED)/.test(code))return 'evaluation';
  if(code==='CANDIDATE_FAILED'||code==='CANDIDATE_INTERRUPTED')return 'candidate';
}

export function failures(rows:Candidate[],shortlist:Shortlist=[]){
  const failures:Record<string,number>={};
  let firstFailure:GenerationRecord['firstFailure'];
  let broken=0,blocked=0;
  const admitted=new Set(shortlist.map(row=>row.id));
  for(const row of rows){
    const check=row.confirmation?.status==='unconfirmed'&&admitted.has(row.id)?row.confirmation.detail:undefined;
    const code=row.failure??(check&&failureStage(check)?check:undefined);
    if(!code)continue;
    failures[code]=(failures[code]??0)+1;
    const stage=failureStage(code);
    if(!stage)continue;
    if(check)blocked++;
    else broken++;
    firstFailure??={candidateId:row.id,stage:check?'confirmation':stage,code};
  }
  const fatal=broken>0&&broken===rows.length-(failures.DUPLICATE_DESIGN??0)||admitted.size>0&&blocked===admitted.size;
  return {failures,...(firstFailure&&{firstFailure}),fatal:fatal?firstFailure?.code:undefined};
}

export function feedback(selection:ReturnType<typeof select>,seed:number,groups:ModeBenchmark[]=[]):Feedback{
  const example=(a:Candidate)=>{
    const {id,direction,failure,detail}=a;
    const revision=a.revisions.at(-1);
    const scores=a.selectionScores??a.scores;
    const reason=selection.reasons[id];
    const group=groups.find(g=>g.required?.[id]);
    const comparisons=group?.discovery.comparisons.filter(p=>p.candidateId===id&&(p.diagnostic||group.required?.[id]?.includes(p.referenceId)))
      .map(({referenceId,status,delta,stability,diagnostic})=>({referenceId,status,rankGain:delta?.rank_ic,stability,diagnostic}));
    return {id,...(revision&&{revisionId:revision.revisionId,hypothesis:revision.hypothesis,formula:revision.formula}),
      ...(failure&&{failure}),...(detail&&{detail}),...(reason&&{reason}),...(direction&&{direction}),...(scores&&{scores}),
      ...(a.discoveryBenchmark&&{discoveryBenchmark:a.discoveryBenchmark}),...(comparisons?.length&&{comparisons}),
      reviews:a.reviews.filter(r=>!r.pass).slice(-1)};
  };
  return {sample:{positive:shuffle(selection.positive,rng(seed)).slice(0,2).map(example),
    negative:selection.negative.map(example),unscored:selection.unscored.map(example)}};
}

function verdict(row:Candidate,baselines:DiscoveredFactor[],ids:string[],groups:ModeBenchmark[],windows:Windows,
  discoveryOnly:boolean,lag?:number){
  const group=groups.find(b=>b.evaluationMode===row.revisions.at(-1)?.evaluationMode);
  const external=baselines.filter(b=>ids.includes(b.id));
  const overlap=windows.confirmation&&external.find(b=>!independentSources(b.provenance,windows.confirmation!.startNs));
  return improvementVerdict(row,overlap??external[0],group,windows,ids,discoveryOnly,lag);
}

export function searchTrials(rows:Candidate[]){
  let trials=0;
  for(const row of rows)for(const revision of row.revisions){
    if(revision.crossoverDirection||row.scores&&revision===row.revisions.at(-1))
      trials+=revision.evaluationPlan?.expectedDirection==='exploratory'?2:1;
  }
  return trials;
}

export function contenders(history:GenerationRecord[]){
  return history.flatMap(g=>{
    const ids=new Set(g.selection.groups.flatMap(group=>group.ordered));
    return g.rows.filter(row=>ids.has(row.id)&&row.discoveryBenchmark?.status==='supported');
  });
}

export async function freezeSelection(driver:Driver,config:RunConfig,candidates:Candidate[],baselines:DiscoveredFactor[],
  parents:ParentSource[],windows:Windows,signal:AbortSignal,terminal:boolean,history:GenerationRecord[]=[]){
  const fatal=failures(candidates).fatal;
  const benchmarks=fatal?[]:await benchmarkGeneration(driver,config,candidates,baselines,parents,'discovery',windows,signal);
  const trials=history.reduce((n,g)=>n+searchTrials(g.rows),searchTrials(candidates));
  const rows=candidates.map(row=>{
    const ids=benchmarkParents(row,baselines);
    if(row.failure||!needsComparison(driver,config,ids))return row;
    const group=benchmarks.find(b=>b.evaluationMode===row.revisions.at(-1)?.evaluationMode);
    const quality=group&&row.scores&&discoveryQuality(row,group,trials);
    const discoveryBenchmark={...verdict(row,baselines,ids,benchmarks,windows,true,config.fixedReturnControlLag),...(quality&&{quality})};
    // Only two positive windows can support the claim. A measured discovery loss is conclusive.
    const benchmark=discoveryBenchmark.status==='supported'?
      {status:'unconfirmed' as const,detail:'confirmation · NOT_MEASURED'}:{status:discoveryBenchmark.status,detail:discoveryBenchmark.detail};
    return {...row,...(config.fixedReturnControlLag&&{fixedControlRequired:true}),discoveryBenchmark,benchmark};
  });
  // Compete across vintages before any holdout read. Parents still have to be beaten,
  // but the ordering objective must be comparable for seeds and descendants.
  const across=terminal&&!fatal&&history.length&&driver.compare;
  const earlier=across?contenders(history):[];
  const pool=[...rows,...earlier];
  const groups=across?[...benchmarks,...history.flatMap(g=>g.benchmarks??[])]:[];
  const ranked=across?pool.map(row=>{
    const group=groups.find(g=>g.required?.[row.id]);
    if(!group||!row.discoveryBenchmark)return row;
    return {...row,discoveryBenchmark:{...row.discoveryBenchmark,quality:discoveryQuality(row,group,trials,true)}};
  }):rows;
  const {selection}=select(ranked,[],config.rules,driver.keys,!terminal);
  const retained=new Set(selection.groups.flatMap(group=>[...group.parents,...group.elites]));
  const order=selection.groups.flatMap(group=>group.ordered);
  if(across){
    const gains=new Map(ranked.map(r=>[r.id,r.discoveryBenchmark?.quality]));
    selection.controlGains=Object.fromEntries(order.flatMap(id=>gains.get(id)?[[id,gains.get(id)!]]:[]));
  }
  for(const row of earlier)if(retained.has(row.id)){
    const group=groups.find(g=>g.required?.[row.id])!;
    rows.push({...row,discoveryBenchmark:{...row.discoveryBenchmark!,quality:discoveryQuality(row,group,trials)}});
  }
  const shortlist=rows.filter(row=>terminal&&retained.has(row.id)&&(!row.discoveryBenchmark||row.discoveryBenchmark.status==='supported'))
    .sort((a,b)=>order.indexOf(a.id)-order.indexOf(b.id))
    .map(row=>({id:row.id,revisionId:revisionId(row),...(row.direction&&{direction:row.direction})}));
  return {benchmarks,rows,selection,shortlist};
}

type Measurement=FactorResult & Pick<Candidate,'rawScores'|'rawSelectionScores'>;
export async function validateShortlist(driver:Driver,config:RunConfig,rows:Candidate[],baselines:DiscoveredFactor[],
  parents:ParentSource[],windows:Windows,signal:AbortSignal,discovered:ModeBenchmark[],shortlist:Shortlist,
  readParallel:()=>Promise<number|undefined>){
  const byId=new Map(shortlist.map(item=>[item.id,item]));
  const valid=windows.confirmation&&!windows.confirmationFailure;
  const admitted=rows.filter(row=>row.revisions.length&&byId.get(row.id)?.revisionId===revisionId(row));
  const benchmarks=valid&&admitted.length?
    await benchmarkGeneration(driver,config,admitted,baselines,parents,'confirmation',windows,signal,discovered):discovered;
  const results=new Map<string,Measurement>();
  const useComparison=(ids:string[])=>needsComparison(driver,config,ids);
  const standalone=valid?admitted.filter(row=>!useComparison(benchmarkParents(row,baselines))):[];
  // The time-series driver coalesces concurrent submissions. Re-read the limit between waves.
  for(let start=0;start<standalone.length;){
    const parallel=await readParallel();
    const wave=standalone.slice(start,start+(parallel??standalone.length));
    await Promise.all(wave.map(async row=>{
      const revision=row.revisions.at(-1)!;
      try{
        results.set(row.id,await driver.score(revision.code,{...config,rules:{...config.rules,parallel}},signal,revision.evaluationMode,revision.inputs));
      }catch(error){
        signal.throwIfAborted();
        results.set(row.id,{failure:error instanceof Error?error.message:'EVALUATION_FAILED',...(error instanceof ScoreResourceError&&{coverage:error.coverage})});
      }
    }));
    start+=wave.length;
  }
  const confirmed=rows.map((row):Candidate=>{
    const entry=byId.get(row.id),revision=row.revisions.at(-1);
    if(!entry||!revision||entry.revisionId!==revisionId(row)||!valid){
      const detail=!entry?'NOT_SHORTLISTED':windows.confirmationFailure??'NO_HOLDOUT';
      return {...row,confirmation:{status:'unconfirmed',detail},
        ...(row.discoveryBenchmark?.status==='supported'&&{benchmark:{status:'unconfirmed',detail}})};
    }
    const ids=benchmarkParents(row,baselines);
    const group=benchmarks.find(b=>b.evaluationMode===revision.evaluationMode);
    const benchmark=row.discoveryBenchmark&&verdict(row,baselines,ids,benchmarks,windows,false,config.fixedReturnControlLag);
    const measured:Measurement|undefined=useComparison(ids)?group?.confirmation?.standalone.find(f=>f.id===row.id):results.get(row.id);
    const raw=measured?.rawScores??measured?.scores;
    const predictive=predictiveKeys(driver.keys);
    const evidence={...row,...(benchmark&&{benchmark})};
    const coverage=measured?.coverage;
    if(!raw||measured?.failure||predictive&&!entry.direction){
      return {...evidence,confirmation:{status:'unconfirmed',...(coverage&&{coverage}),
        detail:measured?.failure??group?.confirmation?.failure??'NO_HOLDOUT_SCORE'}};
    }
    const fixed=orientScores(raw,entry.direction,measured?.rawSelectionScores??measured?.selectionScores);
    const supported=predictive?signedSupport({...fixed,coverage},config.rules.floors[driver.keys.indexOf('rank_ic')]):
      driver.keys.every((key,i)=>raw[key]!==null&&raw[key]!>=config.rules.floors[i]);
    return {...evidence,confirmation:{...fixed,...(coverage&&{coverage}),status:supported?'passed':'failed',
      ...(!supported&&{detail:'DIRECTION_NOT_REPRODUCED'})}};
  });
  return {rows:confirmed,benchmarks};
}

export async function saveResults(tx:Tx,run:RunRecordData,generation:GenerationRecord){
  const selected=new Set([...generation.parents,...generation.elites]);
  for(const row of generation.rows){
    const revision=row.revisions.at(-1);
    const id=revision?.libraryId;
    if(!id)continue;
    if(row.confirmation)await saveLibraryConfirmation(tx,id,run.id,row.confirmation);
    if(row.benchmark){
      const ids=benchmarkParents(row,run.factorLibrary?.selected??[]);
      const group=generation.benchmarks?.find(b=>b.required?.[row.id]);
      await saveLibraryBenchmark(tx,id,run.id,row.baselineId,row.benchmark,group&&incrementalEvidence(row,group,ids));
    }
    if(!generation.exploratory&&row.promotion?.status==='confirmed'&&selected.has(row.id))
      await setLibraryEvaluation(tx,id,'eligible');
    else if(row.promotion&&row.promotion.status!=='confirmed')
      await setLibraryEvaluation(tx,id,row.promotion.status==='rejected'?'failed':'evaluated',undefined,row.promotion.detail);
  }
  const passed=generation.rows.filter(r=>r.confirmation?.status==='passed').length;
  // A finalist keeps its original candidate and revision. Append only new candidates.
  if(!generation.exploratory&&generation.index){
    const final=new Map(generation.rows.map(r=>[r.id,r]));
    for(const previous of run.generations){
      const winners=previous.rows.filter(row=>final.has(row.id));
      if(!winners.length)continue;
      const ids=new Set(winners.map(row=>row.id));
      previous.confirmationShortlist=generation.confirmationShortlist!.filter(s=>ids.has(s.id));
      for(const row of winners){
        Object.assign(row,final.get(row.id));
        final.delete(row.id);
        tx.db.prepare('UPDATE candidates SET data=? WHERE run_id=? AND candidate_id=?').run(JSON.stringify(row),run.id,row.id);
      }
      previous.benchmarks=previous.benchmarks?.map(original=>
        generation.benchmarks?.find(group=>winners.some(row=>original.required?.[row.id]&&group.required?.[row.id]))??original);
      const {rows,...report}=previous;
      tx.db.prepare('UPDATE generations SET data=? WHERE run_id=? AND generation=?').run(JSON.stringify(report),run.id,previous.index);
    }
    generation.rows=[...final.values()];
    if(generation.benchmarks)generation.benchmarks=generation.benchmarks.filter(g=>Object.keys(g.required??{}).some(id=>final.has(id)));
  }
  run.generations.push(generation);
  const implementations=new Set<string>();
  for(const g of run.generations)for(const row of g.rows)for(const revision of row.revisions){
    const fingerprint=createHash('sha256').update(revision.evaluationMode+'\0'+revision.code.trim()).digest('hex');
    implementations.add(fingerprint);
  }
  run.measurements={distinctImplementations:implementations.size,admitted:run.confirmationShortlist?.length??0,
    passed};
}

export function reachedPlateau(history:(number|null)[],rules:RunConfig['rules']){
  const n=rules.plateauWindow;
  const recent=history.slice(-2*n);
  if(!n||recent.length!==2*n||!recent.every(Number.isFinite))return false;
  const avg=(values:(number|null)[])=>values.reduce<number>((sum,v)=>sum+v!,0)/n;
  return avg(recent.slice(n))-avg(recent.slice(0,n))<=rules.plateauDelta;
}
