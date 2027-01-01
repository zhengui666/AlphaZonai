import {type Search,type Basis,validTitle,validSource,request,invalidInput} from './study-input.ts';
import {factorOperator,readyFactor} from './factor-library.ts';
import {basisSummary,selectionHistory,studyIndex} from './study-basis.ts';
import {availableParallelism,freemem} from 'node:os';
import {readFileSync} from 'node:fs';
import {hash,randomUUID} from 'node:crypto';
import {searchLiterature} from './literature.ts';
import {sharedReplay} from './shared-replay.ts';
import {TurnQueue} from './provider-timings.ts';
import {portfolioDates,researchWindow,windowError,holdoutGroups,developmentWindow,signalsOnly} from './windows.ts';
import {isDeepStrictEqual} from 'node:util';
import {z,type JSONType} from 'zod';
import {json,type Ask} from './agent.ts';

import type {ModelChoice} from './model-settings.ts';
import {type Factor,archivePapers,annotatedReading,paperId,readingList,checkResearch,linkResearch} from './papers.ts';
import {verdict,selection,branches,nativeFactor,parentDiagnosis,diagnosticChoice,openPlan,studyLiterature} from './output-contract.ts';
import {tableRecord,workflowJob,type Context,type JobId,type Store,type Tx} from './store.ts';
import {compareReceipts,controlMask,type Comparison} from './comparison.ts';
import {targetSummary,type TargetSummary,callTarget,type ReceiverSettings,type StudyReceipt} from './strategy.ts';

export type Workers={nautilusSettings:()=>Promise<ReceiverSettings>};
export type FactorSkill=`factor-${ReturnType<typeof factorOperator>}`;
function generationSkill({parents,feedback}:{parents?:string[];feedback?:string[]}){
  const operator=factorOperator(parents,feedback);
  return {operator,skill:`factor-${operator}`} as const;
}
type Round={
  factor:string;replay?:string;baselineReplay?:string;comparison?:Comparison;
  diagnosis?:string;decision?:'improve'|'keep'|'stop';selectedFactor?:string;topic?:string;
};
export type StudyRecord={
  verdict?:z.infer<typeof verdict>;fingerprint?:string;reusedReplay?:string;rankWeights?:number[];search?:Search;branchIds?:string[];validationIds?:string[];selectedReplay?:string;holdoutReplay?:string;
  validationIssues?:Record<string,string>;
  basis?:Basis;pairedObservation?:boolean;
  holdoutControlIds?:string[];holdoutMeasured?:ReturnType<typeof measured>;
  holdoutComparisons?:Record<string,{roles:string[],measured?:ReturnType<typeof measured>,
    comparison?:Omit<Comparison,'daily'>&{pairedDays:number},error?:string}>;
  split?:ReturnType<typeof portfolioDates>;branchHypothesis?:string;literatureLimit?:number;skippedGroups?:{branches:number[];reason:string}[];
  id:string;action:'generate'|'import'|'replay'|'research';task?:JobId<null>;createdAt:number;researchEnd:string;config:Record<string,JSONType>;
  status:'generating'|'ready'|'backtesting'|'completed'|'blocked'|'failed';error?:string;blockedCallId?:string;
  researchId?:string;query?:string;generations?:number;rounds?:Round[];fixedGenerations?:boolean;
  environment?:Omit<TargetSummary,'dates'>;fromReplay?:string;repairOf?:string;failedReplay?:string;
  detail?:{type:string;line:number;field?:string;index:number};
  literature?:Awaited<ReturnType<typeof searchLiterature>>;
  newPaperIds?:string[];followupPaperIds?:string[];
  hypothesis?:string;references?:z.infer<typeof nativeFactor>['references'];
  plan?:string;synthesis?:string;diagnosis?:string;followupQuery?:string;followupError?:string;
  operator?:ReturnType<typeof factorOperator>|'import';skill?:FactorSkill;
  parents?:string[];feedback?:string[];generation?:number;
  brief?:string;title?:string;source?:string;factors?:string[];target?:string;start?:string;end?:string;execute?:boolean;
  retrospective?:boolean;receipt?:StudyReceipt;
};
export type StudySummary=Omit<StudyRecord,'brief'|'source'|'receipt'|'literature'|'plan'|'synthesis'>;
export const StudyRecord=tableRecord<StudyRecord,StudyRecord|null>({table:'studies',initial:item=>{
  if(!item)throw Error('STUDY_NOT_FOUND');
  return item;
}});
export function getStudy(tx:Tx,id:string):StudyRecord|undefined{
  const row=tx.db.prepare('SELECT data FROM studies WHERE id=?').get(id);
  return row&&JSON.parse(String(row.data));
}
export function listStudies(tx:Tx,limit=-1,before=Number.MAX_SAFE_INTEGER,query=''):StudySummary[]{
  const filter=query?" AND instr(lower(coalesce(json_extract(data,'$.title'),'')||' '||coalesce(json_extract(data,'$.query'),'')||' '||id),lower(?))>0":'';
  return tx.db.prepare('SELECT data AS item FROM study_index WHERE seq<?'+filter+' ORDER BY seq DESC LIMIT ?')
    .all(before,...(query?[query]:[]),limit).map(row=>{
      const item:StudySummary=JSON.parse(String(row.item));
      for(const round of item.rounds??[])delete round.comparison;
      delete item.holdoutComparisons;
      delete item.holdoutMeasured;
      return item;
    });
}
export function portfolioLibrary(tx:Tx){
  const studies=listStudies(tx);
  const titles=new Map(studies.map(s=>[s.id,s.title]));
  const searches=new Map(studies.filter(s=>s.search).map(s=>[s.id,s]));
  const portfolios=new Map<string,ReturnType<typeof group>>();
  function group(signals:{id:string;weight:number;title?:string}[]){
    return {signals,runs:[] as ReturnType<typeof summary>[]};
  }
  function summary(s:StudySummary){
    const {id,target,start,end,status,execute,createdAt,retrospective,researchId}=s;
    const root=researchId?searches.get(researchId):undefined;
    const role=root?.holdoutReplay===id?'holdout':root?.holdoutControlIds?.includes(id)?'control':
      root?.validationIds?.includes(id)?'validation':undefined;
    const account=execute&&status==='completed'?getStudy(tx,id)?.receipt?.metrics.study.sessions:undefined;
    return {id,target,start,end,status,execute,createdAt,retrospective,researchId,role,account:account&&{
      sessions:account.sessions,latestBalance:account.latestBalance,invalidSessions:account.invalidSessions,
      netPnl:account.netPnl,annualizedSharpe:account.annualizedSharpe,maxDrawdown:account.maxDrawdown,
      benchmark:account.performanceBenchmark,
    }};
  }
  for(const s of studies){
    if(s.action!=='replay'||!s.factors||s.factors.length<2||s.pairedObservation)continue;
    const signals=s.factors.map((id,i)=>({id,weight:s.rankWeights?.[i]??1,title:titles.get(id)}))
      .sort((a,b)=>a.id.localeCompare(b.id));
    const key=JSON.stringify(signals.map(({id,weight})=>[id,weight]));
    if(!portfolios.has(key))portfolios.set(key,group(signals));
    portfolios.get(key)!.runs.push(summary(s));
  }
  return [...portfolios.values()];
}
function destination(settings:ReceiverSettings,id:string){
  const target=settings.targets.find(t=>t.id===id&&t.kind==='local'&&t.roles.includes('backtest'));
  return target&&{python:settings.python,target};
}
type StudyModels={lead:ModelChoice;research:ModelChoice;coder:ModelChoice;diagnostician?:ModelChoice};
type Input={id:string;portfolio?:boolean;dates?:string[];models?:StudyModels;destination?:NonNullable<ReturnType<typeof destination>>;
  selectionHistory?:ReturnType<typeof selectionHistory>;contextReplays?:ReturnType<typeof contextReplay>[]};

async function nextFactor(tx:Tx,root:StudyRecord){
  const rounds=root.rounds!,previous=rounds.at(-1);
  const id=randomUUID();
  const lineage=previous?{parents:[previous.selectedFactor??previous.factor],
    feedback:previous.baselineReplay?[previous.replay!,previous.baselineReplay]:[previous.replay!],
    diagnosis:previous.diagnosis}:{};
  rounds.push({factor:id});
  root.status='generating';
  await tx.edit(StudyRecord,id,{action:'generate',id,task:root.task,researchId:root.id,createdAt:Date.now(),
    config:root.config,brief:root.brief,query:root.query,literatureLimit:root.literatureLimit,generation:rounds.length,
    researchEnd:previous?(await tx.edit(StudyRecord,previous.replay!,null)).end!:root.start!,status:'generating',
    ...lineage,...generationSkill(lineage)});
}
function activeId(root:StudyRecord){
  const current=root.rounds?.at(-1);
  return current?.baselineReplay??current?.replay??current?.factor??root.id;
}

function feedback({factors,start,end,target,retrospective,receipt}:StudyRecord,parents?:string[]){
  const {factor:rawFactor,rank,icSamples,costs:rawCosts,sessions,coverage,execution}=receipt!.metrics.study;
  const factor={...rawFactor};
  // Keep the full order ledger in the receipt. Feedback needs totals and examples.
  const costs=rawCosts&&{...rawCosts};
  if(costs){
    delete costs.equityFillTimes;
    delete costs.optionFillTimes;
    delete costs.binaryFillTimes;
    if(Array.isArray(costs.incompleteOrders)){
      costs.incompleteOrderExamples=costs.incompleteOrders.slice(0,3);
      delete costs.incompleteOrders;
    }
  }
  for(const [key,rows] of Object.entries(factor)){
    if(key.endsWith('_audit_prefix')&&Array.isArray(rows)&&rows.length>3)
      (factor as Record<string,unknown>)[key]=rows.slice(0,3);
  }
  delete (factor as Record<string,unknown>).picks;
  const paired=factor.pairedObservation as Record<string,unknown>|undefined;
  if(paired){
    const {daily,...summary}=paired;
    factor.pairedObservation=summary;
  }
  const {daily,...summary}=sessions??{};
  const report={start,end,target,nautilus:receipt!.nautilus,retrospective,factor:diagnosticTable(factor) as Record<string,unknown>,rank,icSamples,costs,coverage,execution,
    factorCount:factors!.length,parentIndices:parents?.flatMap((id,i)=>factors!.includes(id)?[i]:[]),
    sessions:sessions&&{...summary,invalidSessions:sessions.invalidSessions.length}};
  // Legacy receipts also include midpoint marks inside individual rank examples.
  if(rank?.midpoint || costs?.pnl?.midpoint!=null)
    return JSON.parse(JSON.stringify(report,(key,value)=>key==='midpoint'?undefined:value)) as typeof report;
  return report;
}

function measured(receipt:StudyReceipt){
  const {factor,rank,costs,sessions}=receipt.metrics.study;
  return {nautilus:receipt.nautilus,decisions:factor?.decisions,selected:factor?.selected,scored:rank.scored,priced:rank.priced,
    selectedMeasured:rank.selectedMeasured,askToBid:rank.askToBid,bidToAsk:rank.bidToAsk,
    filledOrders:receipt.metrics.filledOrders,status:costs?.status,netPnl:sessions?.netPnl??costs?.pnl?.net,
    invalidSessions:sessions?.invalidSessions.length,sessions:sessions?.sessions,zeroTradeDays:sessions?.zeroTradeDays,
    maxDrawdown:sessions?.maxDrawdown};
}

function contextReplay(replay:StudyRecord,read:ReturnType<typeof studyIndex>){
  const {id,start,end,researchId,target,execute,rankWeights}=replay;
  const {daily,...pair}=replay.receipt!.metrics.study.factor?.pairedObservation as Record<string,unknown>??{};
  const round=researchId?read(researchId)?.rounds?.find(r=>r.replay===id||r.baselineReplay===id):undefined;
  const factors=replay.factors!.map(id=>{
    const definition=read(id);
    return {id,title:definition?.title,hypothesis:definition?.hypothesis};
  });
  return {id,start,end,researchId,target,execute,factors,rankWeights,
    role:round&&(round.replay===id?'candidate':'baseline'),
    measured:{...measured(replay.receipt!),pairedObservation:replay.pairedObservation?pair:undefined},
    diagnosis:round?.replay===id?round.diagnosis:undefined};
}

// Keep compact tables intact. A custom per-event report can be much larger
// than the model context. Keep the table in the receipt and label excerpts.
function diagnosticTable(value:unknown):unknown{
  if(!value||typeof value!=='object')return value;
  const list=Array.isArray(value);
  if(list&&value.length>3&&JSON.stringify(value).length>8192)
    return {rowCount:value.length,firstRows:value.slice(0,3).map(diagnosticTable)};
  const rows=list?value:Object.values(value);
  if(rows.length>=8&&rows.every(r=>r&&typeof r==='object'&&!Array.isArray(r)
      &&Object.values(r).every(v=>v===null||typeof v!=='object'))){
    const columns=[...new Set(rows.flatMap(r=>Object.keys(r)))];
    if(list&&rows.some(r=>!isDeepStrictEqual(Object.keys(r),columns)))return value;
    const size=JSON.stringify(value).length;
    // Even a single digit and separator per cell must fit. Avoid expanding sparse maps.
    if(columns.length&&columns.length*rows.length*2<size){
      const cells=rows.map(r=>columns.map(k=>Object.hasOwn(r,k)?r[k]:[]));
      const table=list?{columns,rows:cells}:{columns,byKey:Object.fromEntries(Object.keys(value).map((k,i)=>[k,cells[i]]))};
      if(JSON.stringify(table).length<size)return table;
    }
  }
  return list?value.map(diagnosticTable):Object.fromEntries(Object.entries(value).map(([k,v])=>[k,diagnosticTable(v)]));
}

async function addReplay(tx:Tx,plan:StudyRecord,factorId:string,dates?:string[]){
  const id=randomUUID(),factor=await tx.edit(StudyRecord,factorId,null);
  const window=researchWindow(plan.start!,plan.end!,plan.generations!,plan.rounds!.length-1,dates);
  await tx.edit(StudyRecord,id,{id,task:plan.task,action:'replay',researchId:plan.id,environment:plan.environment,
    createdAt:Date.now(),status:'backtesting',target:plan.target,config:plan.config,execute:plan.execute,
    factors:[factor.id],researchEnd:factor.researchEnd,...window});
  plan.status='backtesting';
  return id;
}

const iso=(date:string)=>new Date(date).toISOString();

const tooFewPositive='Too few profitable blocks.';
const blockEvidence=z.object({
  blocks:z.array(z.object({activeDays:z.int().nonnegative()})).length(3),
  positiveBlocks:z.int().min(0).max(3),
});

// Apply only the task's explicit constraints to the native receipt.
function stabilityIssue(sessions:unknown,rule:Search['stability']){
  if(!rule)return;
  const result=z.object({stability:blockEvidence}).safeParse(sessions);
  if(!result.success)return 'Missing chronological block evidence.';
  const {blocks,positiveBlocks}=result.data.stability;
  if(blocks.some(b=>b.activeDays<rule.minActiveDaysPerBlock))return 'Insufficient active dates per block.';
  if(positiveBlocks<rule.minPositiveBlocks)return tooFewPositive;
}

export function holdoutIssue(sessions:StudyReceipt['metrics']['study']['sessions'],rule:Search['stability']){
  const reason=stabilityIssue(sessions,rule);
  if(reason)return {outcome:reason===tooFewPositive?'fail' as const:'insufficient' as const,reason};
  if(!rule?.holdoutProfit)return;
  const evidence=sessions?.stability?.[rule.holdoutProfit];
  if(evidence===undefined)return {outcome:'insufficient' as const,reason:'Missing native holdout profit evidence.'};
  if(!evidence)return {outcome:'fail' as const,reason:rule.holdoutProfit==='positiveNet'
    ?'Nonpositive holdout net P&L.':'Nonpositive holdout net P&L after removing the best day.'};
}

function replaySlots(){
  const configured=Number(process.env.ALPHA_BACKTEST_CONCURRENCY);
  if(Number.isSafeInteger(configured)&&configured>0)return configured;
  let available=process.availableMemory();
  // In cgroup v2, availableMemory subtracts even reclaimable catalog pages.
  if(process.platform==='linux'&&process.constrainedMemory()){
    try{
      const stats=readFileSync('/sys/fs/cgroup/memory.stat','utf8');
      const inactive=Number(stats.match(/^inactive_file (\d+)$/m)?.[1]??0);
      available=Math.min(freemem(),process.constrainedMemory(),available+inactive);
    }catch{/* Keep the OS estimate on nonstandard cgroup mounts. */}
  }
  return Math.max(1,Math.min(4,availableParallelism(),Math.floor(available/(3*1024**3))));
}

export function createStudyTask(workers:Workers,ask:Ask,receive=callTarget,search=searchLiterature){
  const concurrency=replaySlots();
  const queue:TurnQueue & {screen?:TurnQueue}=new TurnQueue(concurrency);
  const shared=sharedReplay<StudyReceipt>();
  const limited:typeof receive=async(settings,target,request,signal)=>{
    // Reserve independent capacity for locally configured small screening profiles.
    const slots=Number(process.env.ALPHA_SCREEN_CONCURRENCY);
    const screen=target.startsWith('screen-')&&Number.isSafeInteger(slots)&&slots>0;
    const lane=screen?(queue.screen??=new TurnQueue(slots)):queue;
    const release=await lane.acquire(target,screen?slots:concurrency,signal);
    try{return await receive(settings,target,request,signal);}finally{release();}
  };
  const task:ReturnType<typeof workflowJob<Input,{phase:'run';diagnose?:boolean},null>>=workflowJob<Input,{phase:'run';diagnose?:boolean},null>({
    name:'alphazonai.study',initial:()=>({phase:'run'}),
    abort:({input,state},api,ctx)=>api.commit(async tx=>{
      const root=await tx.edit(StudyRecord,input.id,null);
      const failure={status:'failed',error:'STUDY_ABORTED'};
      Object.assign(root,failure);
      if(root.rounds&&!state.checkpoint.diagnose)Object.assign(await tx.edit(StudyRecord,activeId(root),null),failure);
      return {status:'terminal',outcome:{status:'aborted'}};
    },ctx),
    phases:{run:async({input,state},api,ctx)=>{
      const root=(await api.snapshot(StudyRecord,input.id,ctx))!;
      const development=root.action==='research'?developmentWindow(root.start!,root.split?.validationStart??root.end!,root.generations!,input.dates):undefined;
      // Catalog-wide counts can include future instruments. Only describe the interface.
      const {nameCount,revision,catalogDigest,engineDigest,...interfaceFields}=root.environment??{};
      const environment=root.environment&&interfaceFields;
      if(root.search){
        const {search:spec,split}=root;
        const contract={brief:root.brief,objective:spec.objective,stability:spec.stability,constraints:spec.constraints,
          config:root.config,environment,execute:root.execute,marketContext:input.destination?.target.marketContext,
          holdoutControls:spec.holdoutControls,selectionHistory:input.selectionHistory};
        const wait=(on:string[])=>({status:'waiting',checkpoint:{phase:'run'},on,policy:'allSettled'} as const);
        const finish={status:'terminal',outcome:{status:'completed',result:null}} as const;
        try{
          if(!root.branchIds){
            // Share the same reading assignment across branches and restarts.
            let shared=root.literature as Factor['papers'];
            if(!shared){
              const docs=await search(root.query!,api.signal,root.start!,undefined,false,root.literatureLimit);
              shared=await api.transaction(async tx=>{
                const papers=(await archivePapers(tx,docs)).map(({factors,...p})=>p);
                (await tx.edit(StudyRecord,root.id,null)).literature=papers;
                return papers;
              });
            }
            const reading=studyLiterature.parse(json(await ask(api,ctx,'study:literature',
              JSON.stringify({...contract,query:root.query,researchEnd:root.start,literature:readingList(shared)}),
              {ownerId:root.id,model:input.models!.research})));
            const annotated=annotatedReading(shared,reading.notes);
            const plan=branches.parse(json(await ask(api,ctx,'study:branches',JSON.stringify({...contract,
              development,contextReplays:input.contextReplays,synthesis:reading.synthesis,literature:annotated,count:spec.branches}),
              {ownerId:root.id,model:input.models!.lead})));
            if(new Set(plan.hypotheses).size!==spec.branches||plan.hypotheses.length!==spec.branches)
              throw Error('STUDY_BRANCHES_INVALID');
            return await api.commit(async tx=>{
              const parent=await tx.edit(StudyRecord,root.id,null),jobs=[];
              parent.branchIds=[];
              parent.synthesis=reading.synthesis;
              await linkResearch(tx,root.id,{...reading,papers:shared,references:[],title:'',source:'',hypothesis:''});
              for(const branchHypothesis of plan.hypotheses){
                const id=randomUUID();
                const job=await tx.enqueue(task,{...input,id,portfolio:true},root.task);
                jobs.push(job);
                parent.branchIds.push(id);
                const child=await tx.edit(StudyRecord,id,{...root,id,task:job,researchId:root.id,createdAt:Date.now(),
                  search:undefined,split:undefined,basis:undefined,branchHypothesis,rounds:[],end:split!.validationStart,
                  brief:JSON.stringify({brief:root.brief,objective:spec.objective,constraints:spec.constraints,branchHypothesis})});
                delete child.literature;
                await nextFactor(tx,child);
                const first=await tx.edit(StudyRecord,child.rounds![0].factor,null);
                first.synthesis=reading.synthesis;
                first.newPaperIds=[];
                first.literature=shared.map(p=>({...p,notes:p.notes??reading.notes.find(n=>n.paperId===p.id)}));
              }
              return wait(jobs);
            },ctx);
          }
          async function replay(tx:Tx,factors:string[],start:string,end:string,rankWeights?:number[]){
            const id=randomUUID(),job=await tx.enqueue(task,{id,portfolio:true,destination:input.destination},root.task);
            await tx.edit(StudyRecord,id,{id,action:'replay',task:job,researchId:root.id,createdAt:Date.now(),
              environment:root.environment,config:root.config,status:'backtesting',target:root.target,execute:root.execute,
              factors,rankWeights,researchEnd:start,start,end});
            return {id,job};
          }
          if(!root.validationIds){
            return await api.commit(async tx=>{
              const parent=await tx.edit(StudyRecord,root.id,null);
              const weights=new Map<string,number>();
              const ids:string[]=[],seen=new Set<string>(),byBranch=new Map<number,string>();
              for(const [index,key] of root.branchIds!.entries()){
                const branch=getStudy(tx,key);
                const id=branch?.status==='completed'&&branch.rounds?.at(-1)?.selectedFactor;
                if(!id)continue;
                const code=getStudy(tx,id)!.source!.trim();
                if(!seen.has(code)){
                  ids.push(id);seen.add(code);byBranch.set(index+1,id);
                  if(spec.rankWeights)weights.set(id,spec.rankWeights[index]);
                }
              }
              const extra:string[][]=[];
              for(const branches of spec.additionalGroups??[]){
                const group=branches.map(n=>byBranch.get(n));
                if(group.every((v):v is string=>!!v))extra.push(group);
                else (parent.skippedGroups??=[]).push({branches,reason:'Missing or duplicate retained factor'});
              }
              if(ids.length<2){
                parent.status='completed';
                parent.diagnosis='Insufficient distinct retained factors for a portfolio.';
                return finish;
              }
              const groups=[ids,...ids.map(id=>[id])];
              if(ids.length>2)for(const id of ids)groups.push(ids.filter(x=>x!==id));
              const known=new Set(groups.map(group=>group.join(',')));
              for(const group of extra){
                const key=group.join(',');
                if(!known.has(key)){groups.push(group);known.add(key);}
              }
              const runs=[];
              for(const group of groups)runs.push(await replay(tx,group,split!.validationStart,split!.holdoutStart,
                spec.rankWeights?group.map(k=>weights.get(k)!):undefined));
              parent.validationIds=runs.map(r=>r.id);
              parent.status='backtesting';
              return wait(runs.map(r=>r.job));
            },ctx);
          }
          if(!root.holdoutReplay){
            const branchNumbers=new Map(root.branchIds.map((id,i)=>[id,i+1]));
            const reports=await api.transaction(tx=>root.validationIds!.map(key=>{
              const r=getStudy(tx,key)!;
              const members=r.factors!.map(k=>getStudy(tx,k)!);
              const titles=members.map(f=>f.title),branches=members.map(f=>branchNumbers.get(f.researchId!));
              if(!r.receipt)return {titles,branches,error:r.error??'failed',ineligible:'Missing receipt.',costs:undefined,sessions:undefined};
              const f=feedback(r);
              // A losing single is still a valid control if coverage is adequate.
              const rule=spec.stability;
              const issue=root.execute&&f.costs?.status==='no_fills'&&!f.sessions?.invalidSessions?'No validation fills.':
                root.execute&&(!f.sessions||f.sessions.invalidSessions||f.costs?.status!=='reconciled')
                ?'Unreconciled or invalid validation account.'
                :stabilityIssue(f.sessions,rule&&titles.length===1?{...rule,minPositiveBlocks:0}:rule);
              return {titles,branches,rankWeights:r.rankWeights,...f,
                ...(issue?{ineligible:issue}:{})};
            }));
            if(spec.stability?.beatSinglesBy){
              const mask=await controlMask(input.destination!.python,spec.stability.beatSinglesBy,reports.map(r=>({
                count:r.titles.length,sessions:r.sessions,status:r.costs?.status,ineligible:r.ineligible,
              })),api.signal);
              for(const [i,r] of reports.entries()){
                if(r.titles.length>1&&!mask[i]&&!r.ineligible)r.ineligible='Did not establish superiority to all single controls.';
              }
            }
            const abstain=spec.stability&&!reports.some(r=>r.titles.length>1&&!('error' in r)&&
              !r.ineligible&&r.sessions?.invalidSessions===0&&r.costs?.status==='reconciled');
            const decision=abstain?{selected:-1,reason:'No reconciled combination satisfied the block and control constraints.'}:selection.parse(json(await ask(api,ctx,'study:selection',JSON.stringify({...contract,reports}),
              {ownerId:root.id,model:input.models!.diagnostician!})));
            return await api.commit(async tx=>{
              const parent=await tx.edit(StudyRecord,root.id,null);
              parent.diagnosis=decision.reason;
              for(const [i,report] of reports.entries()){
                if(report.ineligible)(parent.validationIssues??={})[root.validationIds![i]]=report.ineligible;
              }
              if(decision.selected===-1){parent.status='completed';return finish;}
              const selected=getStudy(tx,root.validationIds![decision.selected]??'');
              const study=selected?.receipt?.metrics.study;
              if(!study||reports[decision.selected]?.ineligible||!selected?.factors||selected.factors.length<2||
                (root.execute&&(!study.sessions||study.sessions.invalidSessions.length||study.costs?.status!=='reconciled')))
                throw Error('STUDY_SELECTION_INVALID');
              parent.selectedReplay=selected.id;
              const run=await replay(tx,selected.factors,split!.holdoutStart,root.end!,selected.rankWeights);
              parent.holdoutReplay=run.id;
              const jobs=[run.job];
              if(spec.holdoutControls?.length){
                parent.holdoutControlIds=[];
                for(const group of holdoutGroups(selected.factors,selected.rankWeights,spec.holdoutControls)){
                  const control=await replay(tx,group.factors,split!.holdoutStart,root.end!,group.rankWeights);
                  parent.holdoutControlIds.push(control.id);
                  jobs.push(control.job);
                }
              }
              return wait(jobs);
            },ctx);
          }
          const result=await api.snapshot(StudyRecord,root.holdoutReplay);
          if(!result?.receipt)throw Error('STUDY_HOLDOUT_FAILED');
          const comparisons:NonNullable<StudyRecord['holdoutComparisons']>=root.holdoutComparisons??{};
          if(root.holdoutControlIds?.length&&!root.holdoutComparisons){
            const groups=holdoutGroups(result.factors!,result.rankWeights,spec.holdoutControls!);
            for(const [i,id] of root.holdoutControlIds.entries()){
              const {roles}=groups[i];
              const control=await api.snapshot(StudyRecord,id);
              if(!control?.receipt){
                comparisons[id]={roles,error:control?.error??'STUDY_HOLDOUT_CONTROL_FAILED'};
                continue;
              }
              try{
                const {daily,...summary}=await compareReceipts(input.destination!.python,control.receipt,result.receipt,api.signal);
                comparisons[id]={roles,measured:measured(control.receipt),comparison:{...summary,pairedDays:daily.length}};
              }catch(e){
                if(api.signal.aborted)throw e;
                comparisons[id]={roles,error:e instanceof Error?e.message:'STUDY_COMPARISON_FAILED'};
              }
            }
            await api.transaction(async tx=>{(await tx.edit(StudyRecord,root.id,null)).holdoutComparisons=comparisons;});
          }
          const controls=root.holdoutControlIds?.map(id=>({id,...comparisons[id]}));
          const metrics=result.receipt.metrics.study;
          const history=await api.transaction(tx=>selectionHistory(result,studyIndex(tx)));
          const invalid=root.execute&&(!metrics.sessions||metrics.sessions.invalidSessions.length||metrics.costs?.status!=='reconciled');
          const issue=holdoutIssue(metrics.sessions,spec.stability);
          const assessment=invalid?{outcome:'insufficient' as const,reason:metrics.costs?.status==='no_fills'&&!metrics.sessions?.invalidSessions.length
            ?'No holdout fills.':'Unreconciled or invalid holdout account.'}:
            issue??
            verdict.parse(json(await ask(api,ctx,'study:verdict',JSON.stringify({...contract,selectionHistory:history,holdout:feedback(result),
              ...(controls&&{holdoutReplay:result.id,factors:result.factors,rankWeights:result.rankWeights,controls})}),
              {ownerId:root.id,model:input.models!.diagnostician!})));
          return await api.commit(async tx=>{
            const parent=await tx.edit(StudyRecord,root.id,null);
            parent.status='completed';
            parent.holdoutMeasured=measured(result.receipt!);
            parent.verdict=assessment;
            return finish;
          },ctx);
        }catch(e){
          if(api.signal.aborted)throw e;
          const message=e instanceof Error&&/^STUDY_[A-Z_]+$/.test(e.message)?e.message:'STUDY_SEARCH_FAILED';
          return api.commit(async tx=>{
            Object.assign(await tx.edit(StudyRecord,root.id,null),{status:'failed',error:message});
            return {status:'terminal',outcome:{status:'failed',error:{message}}};
          },ctx);
        }
      }
      let id=state.checkpoint.diagnose?root.id:activeId(root);
      const market={fixedGenerations:root.fixedGenerations,target:root.target,marketContext:input.destination?.target.marketContext,environment,
        execute:root.execute,initialCutoff:root.researchEnd,development,selectionHistory:input.selectionHistory,contextReplays:input.contextReplays};
      const current=root.rounds?.at(-1),previous=root.rounds?.at(-2);
      let conclusion:Partial<Round>|undefined;
      let update:Partial<StudyRecord>,research:Factor|undefined;
      try{
        const record=root.id===id?root:(await api.snapshot(StudyRecord,id,ctx))!;
        const {config,researchEnd}=record;
        if(record.action==='research'){
          const round=current!;
          const candidate=(await api.snapshot(StudyRecord,round.replay!))!;
          const baseline=round.baselineReplay?await api.snapshot(StudyRecord,round.baselineReplay):undefined;
          if(!candidate.receipt||baseline&&!baseline.receipt){
            const failed=!candidate.receipt?candidate:baseline!;
            id=failed.id;
            throw Object.assign(Error(failed.error??'STRATEGY_BACKTEST_FAILED'),{detail:failed.detail});
          }
          const comparison=baseline?await compareReceipts(input.destination!.python,baseline.receipt!,candidate.receipt!,api.signal):undefined;
          const reports=await api.transaction(tx=>{
            const read=studyIndex(tx);
            return (baseline?[candidate,baseline]:[candidate]).map(replay=>{
              const {hypothesis,title}=read(replay.factors![0])!;
              return {...feedback(replay),role:replay===candidate?'candidate':'baseline',title,hypothesis,
                selectionHistory:selectionHistory(replay,read)};
            });
          });
          const {daily,...comparisonSummary}=comparison??{};
          const continuation={researchEnd:candidate.end,feedback:reports,canInspect:true,
            comparison:comparison&&{...comparisonSummary,days:daily?.length},final:root.rounds!.length===root.generations};
          const diagnose=async(extra?:{question:string;sources:Record<string,string|null>})=>{
            const turn=extra?{...continuation,canInspect:false,...extra}:continuation;
            const prompt=JSON.stringify({...market,brief:root.brief,query:root.query,plan:root.plan,config,...turn});
            const key='study:diagnosis:'+candidate.id+(extra?':source':'');
            return diagnosticChoice.parse(json(await ask(api,ctx,key,prompt,
              {ownerId:root.id,model:input.models!.diagnostician!,generation:root.rounds!.length,continuation:turn})));
          };
          let result=await diagnose();
          const {inspect}=result;
          if(inspect&&inspect!=='none'){
            const sources=await api.transaction(tx=>{
              const answer:Record<string,string|null>={};
              if(inspect!=='baseline')answer.candidate=getStudy(tx,candidate.factors![0])?.source??null;
              if(inspect!=='candidate'&&baseline)answer.baseline=getStudy(tx,baseline.factors![0])?.source??null;
              return answer;
            });
            result=await diagnose({question:result.diagnosis,sources});
          }
          const {diagnosis,topic,action}=result;
          if(!diagnosis.trim())throw Error('STUDY_DIAGNOSIS_INVALID');
          conclusion={comparison,diagnosis,topic,decision:action,
            selectedFactor:action==='stop'?undefined:action==='keep'&&baseline?baseline.factors![0]:round.factor};
          update={diagnosis};
        }else if(record.action==='generate'){
          const lineage=record.parents&&await api.transaction(tx=>({
            generation:record.generation,
            previousDecision:previous?.decision,previousRetained:previous?.selectedFactor,
            parents:record.parents!.map(key=>{
              const {title,source,hypothesis,generation=1}=getStudy(tx,key)!;
              return {title,source,hypothesis,generation};
            }),
            feedback:record.feedback?.map(key=>{
              const report=feedback(getStudy(tx,key)!,record.parents);
              return {...report,role:previous&&(key===previous.replay?'candidate':'baseline')};
            }),
          }));
          const models=input.models!;
          const owner=(model:ModelChoice)=>({ownerId:id,model});
          const {query,brief}=record;
          if(!query)throw Error('STUDY_QUERY_REQUIRED');
          let {diagnosis,followupQuery,followupError,followupPaperIds,literature}=record;
          const supplement=(topic:string)=>{
            const keywords=query.toLowerCase().replace(/\boptions\b/g,'option').match(/[a-z0-9]+/g)??[];
            const prefix=root.environment?.optionStructure?['option']:[];
            const term=[...new Set([...prefix,...keywords,...topic.split(' ')])].join(' ');
            return search(term,api.signal,researchEnd,undefined,topic).then(
              docs=>({term,docs}),error=>({term,error}));
          };
          // A previous round's public topic is already known. Overlap both lookups
          // while preserving the primary reading checkpoint and publication cutoff.
          let pending:ReturnType<typeof supplement>|undefined;
          if(!literature){
            const primary=search(query,api.signal,researchEnd,undefined,false,record.literatureLimit);
            if(previous?.topic&&diagnosis&&!followupQuery)pending=supplement(previous.topic);
            literature=await primary;
            await api.transaction(async tx=>{
              (await tx.edit(StudyRecord,id,null)).literature=literature;
              await archivePapers(tx,literature!);
            });
          }
          let topic=previous?.topic;
          if(lineage?.feedback?.length&&!diagnosis){
            const prior=JSON.stringify({...market,query,brief,config,researchEnd,parents:lineage.parents,feedback:lineage.feedback});
            const result=parentDiagnosis.strip().parse(json(await ask(api,ctx,'study:diagnosis',prior,owner(models.diagnostician!))));
            diagnosis=result.diagnosis.trim();
            if(!diagnosis)throw Error('STUDY_DIAGNOSIS_INVALID');
            topic=result.topic;
          }
          if(topic&&!followupQuery){
            const result=await (pending??supplement(topic));
            followupQuery=result.term;
            if('docs' in result){
              followupPaperIds=result.docs.map(paperId);
              literature=[...literature,...result.docs];
            }else{
              const e=result.error;
              if(api.signal.aborted||!(e instanceof Error)||e.message!=='STUDY_LITERATURE_UNAVAILABLE')throw e;
              followupError=e.message;
            }
          }
          const papers=await api.transaction(async tx=>{
            const item=await tx.edit(StudyRecord,id,null);
            if(item.newPaperIds)return item.literature as NonNullable<Factor['papers']>;
            const rows=await archivePapers(tx,literature!);
            // Resume with the same reading assignment even if a parallel study added notes.
            item.newPaperIds=rows.filter(p=>!p.notes).map(p=>p.id);
            const docs=rows.map(({factors,...doc})=>doc);
            Object.assign(item,{literature:docs,diagnosis,followupQuery,followupError,followupPaperIds});
            return docs;
          });
          const evaluation=root.rounds&&researchWindow(root.start!,root.end!,root.generations!,root.rounds.length-1,input.dates);
          const window={researchEnd,evaluation,diagnosis,followupQuery,followupError,followupPaperIds};
          const context={...market,brief,config,query,...window};
          let plan=root.plan;
          const repair=record.repairOf?await api.snapshot(StudyRecord,record.repairOf):undefined;
          const reading={plan,literature:readingList(papers)};
          const {notes,synthesis}=record.synthesis&&!repair?{notes:[],synthesis:record.synthesis}:repair?{notes:[],synthesis:repair.synthesis}:
            studyLiterature.parse(json(await ask(api,ctx,'study:literature',
              JSON.stringify({...context,...reading}),{...owner(models.research),generation:record.generation,
                continuation:root.rounds&&{...reading,...window}})));
          const annotated=repair?readingList(papers):annotatedReading(papers,notes);
          if(!plan){
            const canConclude=root.action==='research'&&!root.fixedGenerations;
            const scope=JSON.stringify({synthesis,literature:annotated,...context,generations:root.generations,canConclude});
            const choice=openPlan.partial({next:true}).parse(json(await ask(api,ctx,'study:plan',scope,owner(models.lead))));
            plan=choice.plan;
            if(canConclude&&choice.next==='conclude')return await api.commit(async tx=>{
              await linkResearch(tx,id,{papers,notes,references:[],title:'',source:'',hypothesis:''});
              const stopped=await tx.edit(StudyRecord,id,null),parent=await tx.edit(StudyRecord,root.id,null);
              Object.assign(stopped,{status:'completed',synthesis,diagnosis:plan,
                literature:papers.map(p=>({...p,notes:p.notes??notes.find(n=>n.paperId===p.id)}))});
              Object.assign(parent,{status:'completed',plan,diagnosis:plan});
              Object.assign(parent.rounds!.at(-1)!,{decision:'stop',diagnosis:plan});
              return {status:'terminal',outcome:{status:'completed',result:null}};
            },ctx);
            await api.transaction(async tx=>{(await tx.edit(StudyRecord,root.id,null)).plan=plan;});
          }
          const continuation={...window,synthesis,literature:annotated,...lineage,
            repair:repair&&{title:repair.title,source:repair.source,hypothesis:repair.hypothesis,
              references:repair.references,error:record.detail}};
          const prompt=JSON.stringify({...market,config,query,...continuation,brief,plan});
          const reply=await ask(api,ctx,'study:factor',prompt,{...owner(models.coder),skill:record.skill,
            generation:record.generation,continuation:repair?{repair:continuation.repair}:continuation});
          const answer={...nativeFactor.parse(json(reply)),notes};
          // A code correction cannot redefine the experiment or change its citations.
          if(repair)Object.assign(answer,{title:repair.title,hypothesis:repair.hypothesis,references:repair.references});
          const {title,source,hypothesis,references}=answer;
          if(!validTitle(title)||!validSource(source))throw Error('STUDY_FACTOR_INVALID');
          checkResearch(papers,answer);
          research={...answer,papers};
          update={status:'ready',synthesis,title:title.trim(),source,hypothesis,references,
            literature:papers.map(p=>({...p,notes:p.notes??notes.find(n=>n.paperId===p.id)}))};
        }else{
          const factors=await api.transaction(tx=>record.factors!.map(id=>{
            const factor=getStudy(tx,id)!;
            return {id,title:factor.title!,source:factor.source!};
          }));
          const settings=await workers.nautilusSettings();
          if(!isDeepStrictEqual(destination(settings,record.target!),input.destination))throw Error('STRATEGY_TARGET_CHANGED');
          const payload={start:iso(record.start!),end:iso(record.end!),
            research_end:iso(researchEnd),...(record.environment?{profileRevision:record.environment.revision}:{}),study:{config,execute:record.execute!,factors,...(record.rankWeights?{rankWeights:record.rankWeights}:{}),
              ...(input.portfolio?{windowed:true}:{}),...(record.pairedObservation?{pairedObservation:true}:{}),
              ...(record.retrospective?{retrospective:true}:{})}};
          const env=record.environment;
          let fingerprint:string|undefined,prior:StudyRecord|undefined;
          if(record.researchId&&env?.catalogDigest&&env.engineDigest){
            const current=await targetSummary(settings,record.target!);
            if(current.revision!==env.revision||current.catalogDigest!==env.catalogDigest||current.engineDigest!==env.engineDigest)
              throw Error('STRATEGY_TARGET_CHANGED');
            const sources=factors.map(f=>f.source);
            fingerprint=hash('sha256',JSON.stringify([input.destination,env,payload.start,payload.end,
              payload.research_end,{...payload.study,factors:sources}]),'hex');
            prior=await api.transaction(tx=>{
              const row=tx.db.prepare("SELECT id FROM study_index WHERE json_extract(data,'$.fingerprint')=? LIMIT 1").get(fingerprint!);
              return row?getStudy(tx,String(row.id)):undefined;
            });
          }
          const run=(signal:AbortSignal)=>limited(settings,record.target!,{id,...payload},signal);
          const {owner,value}=prior?.receipt?{owner:prior.id,value:prior.receipt}:
            fingerprint?await shared(fingerprint,id,api.signal,run):{owner:id,value:await run(api.signal)};
          update={status:'completed',receipt:owner===id?value:{...value,id},fingerprint,reusedReplay:owner===id?undefined:owner};
        }
      }catch(e){
        if(api.signal.aborted)throw e;
        const error=e instanceof Error&&/^((STUDY|STRATEGY|MODEL)_[A-Z_]+|SANDBOX_UNAVAILABLE|CODEX_BINARY_UNAVAILABLE)$/.test(e.message)?e.message:
          root.status==='generating'?'STUDY_FACTOR_INVALID':'STRATEGY_BACKTEST_FAILED';
        update={status:'failed',error,detail:error==='STRATEGY_FACTOR_ERROR'?(e as StudyRecord).detail:undefined};
      }
      return api.commit(async tx=>{
        if(research)await linkResearch(tx,id,research);
        Object.assign(await tx.edit(StudyRecord,id,null),update);
        if(root.rounds){
          const plan=await tx.edit(StudyRecord,input.id,null),rounds=plan.rounds!;
          const round=rounds.at(-1)!;
          const running={status:'running',checkpoint:{phase:'run'}} as const;
          if(conclusion){
            Object.assign(round,conclusion);
            if(rounds.length===plan.generations||(!plan.fixedGenerations&&round.decision==='stop'))plan.status='completed';
            else {
              await nextFactor(tx,plan);
              return running;
            }
          }else if(update.status==='failed'){
            const factor=await tx.edit(StudyRecord,round.factor,null);
            if(update.detail&&id===round.replay&&!factor.repairOf){
              const revision=randomUUID();
              await tx.edit(StudyRecord,revision,{...factor,id:revision,createdAt:Date.now(),status:'generating',
                repairOf:factor.id,failedReplay:id,detail:update.detail,title:undefined,source:undefined,
                references:undefined,hypothesis:undefined,newPaperIds:[]});
              round.factor=revision;
              delete round.replay;
              // A paired baseline is already persisted and can be reused by fingerprint.
              delete round.baselineReplay;
              plan.status='generating';
              return running;
            }
            Object.assign(plan,update);
          }else if(update.status==='ready'){
            round.replay=await addReplay(tx,plan,id,input.dates);
            // Schedule both replays atomically only on pinned immutable inputs.
            // Each child owns a separate sandbox and can resume independently.
            if(previous&&concurrency>1&&plan.environment?.catalogDigest&&plan.environment.engineDigest){
              round.baselineReplay=await addReplay(tx,plan,previous.selectedFactor??previous.factor,input.dates);
              const jobs=[];
              for(const replayId of [round.replay,round.baselineReplay]){
                const job=await tx.enqueue(task,{id:replayId,destination:input.destination,portfolio:input.portfolio},plan.task);
                (await tx.edit(StudyRecord,replayId,null)).task=job;
                jobs.push(job);
              }
              return {status:'waiting',checkpoint:{phase:'run',diagnose:true},on:jobs,policy:'allSettled'};
            }
            return running;
          }else if(previous&&!round.baselineReplay){
            round.baselineReplay=await addReplay(tx,plan,previous.selectedFactor??previous.factor,input.dates);
            return running;
          }else{
            plan.status='generating';
            return {status:'running',checkpoint:{phase:'run',diagnose:true}};
          }
        }
        if(update.status==='failed')return {status:'terminal',outcome:{status:'failed',error:{message:update.error!}}};
        return {status:'terminal',outcome:{status:'completed',result:null}};
      },ctx);
    }},
  });
  return task;
}

type Admission={describe?:typeof targetSummary;root:Pick<Store,'commit'>;ctx:Context;raw:unknown;settings:ReceiverSettings;
  models:(diagnose:boolean)=>Promise<StudyModels>;Study:ReturnType<typeof createStudyTask>};
const failure=(status:number,code:string)=>({status,body:{code}});
export async function submitStudy({root,ctx,raw,settings,models,Study,describe=targetSummary}:Admission){
  const parsed=request.safeParse(raw);
  if(!parsed.success)return {status:400,body:invalidInput(parsed.error)};
  const data=parsed.data,{id}=data;
  if((data.action==='replay'&&data.rankWeights&&data.rankWeights.length!==data.factors.length)||
    (data.action==='research'&&data.search?.rankWeights&&data.search.rankWeights.length!==data.search.branches))
    return failure(400,'STUDY_CONFIG_MISMATCH');
  function prior(tx:Tx){
    const item=getStudy(tx,id);
    if(!item)return;
    // Compare optional request fields even when omitted on retry.
    const defaults={basis:undefined,pairedObservation:false,literatureLimit:undefined,rankWeights:undefined,search:undefined,retrospective:false,parents:undefined,feedback:undefined,fromReplay:undefined,fixedGenerations:false,
      ...(data.action==='generate'&&{target:undefined,execute:undefined})};
    return isDeepStrictEqual({...defaults,...item},{...item,...defaults,...data})?
      {status:200,body:{id,status:item.status}}:failure(409,'STUDY_ID_CONFLICT');
  }
  const existing=await root.commit(prior,ctx);
  if(existing)return existing;
  const local='target' in data&&data.target?destination(settings,data.target):undefined;
  let dates:string[]|undefined,environment:StudyRecord['environment'];
  if('target' in data&&data.target){
    if(!local)return failure(404,'STRATEGY_TARGET_MISSING');
    const summary=await describe(settings,data.target);
    if(summary?.error)return failure(400,summary.error);
    if(summary){
      if(data.action==='generate'){
        if(data.execute&&signalsOnly(summary))return failure(400,'STRATEGY_PLAN_INVALID');
      }else{
        const issue=windowError(summary,data.start,data.end,data.execute,data.action==='research'?data.generations:undefined);
        if(issue)return failure(400,issue);
      }
      ({dates,...environment}=summary);
    }else if(data.action==='research'){
      try{researchWindow(data.start,data.end,data.generations);}catch{return failure(400,'STUDY_RESEARCH_DATES');}
    }
  }
  let split:StudyRecord['split'];
  if(data.action==='replay'&&data.pairedObservation&&
    (data.execute||data.rankWeights||data.factors.length!==2||environment?.observationOnly||!environment?.inputs.includes('QuoteTick')))
    return failure(400,'STRATEGY_PLAN_INVALID');
  if(data.action==='research'&&data.search){
    if(environment?.observationOnly||!environment?.inputs.includes('QuoteTick')||data.search.stability&&!data.execute)
      return failure(400,'STRATEGY_PLAN_INVALID');
    try{split=portfolioDates(data.start,data.end,dates??[],data.generations,data.search);}
    catch{return failure(400,'STUDY_RESEARCH_DATES');}
  }
  const selected=data.action==='generate'||data.action==='research'
    ?await models(data.action==='research'||!!data.feedback?.length):undefined;
  return root.commit(async tx=>{
    const duplicate=prior(tx);
    if(duplicate)return duplicate;
    const createdAt=Date.now();
    let item:StudyRecord;
    if(data.action==='import'){
      await tx.edit(StudyRecord,id,{...data,operator:'import',createdAt,generation:1,status:'ready'});
      return {status:201,body:{id,status:'ready'}};
    }
    const read=studyIndex(tx);
    if(data.basis?.selectedBy?.some(key=>read(key)?.action!=='replay'))return failure(400,'STUDY_BASIS_INVALID');
    let contextReplays:Input['contextReplays'];
    if(data.action!=='replay'&&data.basis?.contextReplays?.length){
      contextReplays=[];
      for(const key of data.basis.contextReplays){
        const replay=getStudy(tx,key);
        if(replay?.action!=='replay'||replay.status!=='completed'||!replay.receipt)return failure(400,'STUDY_BASIS_INVALID');
        const cutoff=data.action==='generate'?data.researchEnd:data.start;
        if(replay.end!>cutoff||basisSummary(replay,read).end>cutoff)return failure(400,'STUDY_LINEAGE_DATES');
        contextReplays.push(contextReplay(replay,read));
      }
    }
    if(data.action==='research'){
      item={...data,environment,createdAt,status:'generating',researchEnd:data.start,rounds:[]};
      item.task=await tx.enqueue(Study,{id,models:selected,destination:local,dates,contextReplays,selectionHistory:selectionHistory(item,read)});
      if(data.search)item.split=split;
      else await nextFactor(tx,item);
    }else if(data.action==='generate'){
      let generation=1;
      for(const key of data.parents??[]){
        const parent=getStudy(tx,key);
        if(!parent||!readyFactor(parent))return failure(409,'STUDY_FACTOR_NOT_READY');
        if(!isDeepStrictEqual(parent.config,data.config))return failure(409,'STUDY_CONFIG_MISMATCH');
        if(basisSummary(parent,read).end>data.researchEnd)return failure(400,'STUDY_LINEAGE_DATES');
        generation=Math.max(generation,(parent.generation??1)+1);
      }
      for(const key of data.feedback??[]){
        const replay=getStudy(tx,key);
        if(replay?.action!=='replay'||replay.status!=='completed'||!replay.receipt||
          !replay.factors!.some(f=>data.parents?.includes(f)))return failure(409,'STUDY_FEEDBACK_INVALID');
        if(replay.end!>data.researchEnd||basisSummary(replay,read).end>data.researchEnd)return failure(400,'STUDY_LINEAGE_DATES');
      }
      item={...data,...generationSkill(data),environment,generation,createdAt,status:'generating'};
      item.task=await tx.enqueue(Study,{id,models:selected,destination:local,contextReplays,selectionHistory:selectionHistory(item,read)});
    }else{
      if(data.fromReplay&&getStudy(tx,data.fromReplay)?.action!=='replay')return failure(400,'STUDY_FEEDBACK_INVALID');
      const factors=data.factors.map(id=>getStudy(tx,id));
      if(factors.some(f=>!readyFactor(f)))return failure(409,'STUDY_FACTOR_NOT_READY');
      const config=factors[0]!.config;
      if(factors.some(f=>!isDeepStrictEqual(f!.config,config)))return failure(409,'STUDY_CONFIG_MISMATCH');
      const researchEnd=factors.map(f=>f!.researchEnd).sort().at(-1)!;
      if(data.start>=data.end||(!data.retrospective&&data.start<researchEnd))return failure(400,'STUDY_REPLAY_DATES');
      const task=await tx.enqueue(Study,{id,destination:local});
      item={...data,environment,config,researchEnd,task,createdAt,status:'backtesting'};
    }
    await tx.edit(StudyRecord,id,item);
    return {status:202,body:{id,status:item.status}};
  },ctx);
}
