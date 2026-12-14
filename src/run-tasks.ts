import {workflowJob,type JobId,type JobOutcome,type JobRuntime,type Tx} from './store.ts';
import type {Coverage,Driver,Workers} from './driver.ts';
import {Calls,WorkflowError,leadPrompt,readLead,formatCorrections,type Ask,type LeadBranch} from './agent.ts';
import {initialCandidate,createCandidateTask,createPromotionTask,type CandidateInput,type PromotionDecision} from './candidate.ts';
import {candidateConfig,generationPlan,libraryParent,parentModes,type ParentSource} from './planning.ts';
import {availableModes} from './design-feasibility.ts';
import {select,type Candidate,type FrozenSelection} from './method.ts';
import {interruptResearchCalls} from './provider-timings.ts';
import {resolveLibraryParents} from './factor-parents.ts';
import {FactorRecord,type FactorEntry} from './factor-library.ts';
import {discoverFactors,pinDiscoveredFactors,type DiscoveredFactor} from './factor-discovery.ts';
import {benchmarkParents,incrementalEvidence,researchExamples,splitBenchmarkWindow,type ModeBenchmark} from './factor-benchmark.ts';
import {researchPromptContext} from './research-context.ts';
import {leaderChecks,recordedScores} from './evolution.ts';
import {freezeLocalFactors,visibleFactors,leadSearches,resolveSources,type PublicSearchEntry} from './research-tools.ts';
import {RunRecord,closeRun,terminal as isTerminal,confirmCleanup,editRun,indexRun,runParallel,finishTiming,finishLeadTiming,markExposure,registerWindow,
  type RunConfig,type DiscoveryControl,type Lead,type Feedback,type Shortlist,type RunRecordData} from './run-state.ts';
import {contenders,failures,feedback,freezeSelection,insufficientData,preparedContext,reachedPlateau,saveResults,validateShortlist} from './run-results.ts';

type GenInput={config:CandidateInput['config'];plan:Omit<CandidateInput,'config'|'feedback'|'sources'>[];
  feedback:Feedback|null;sources?:Lead['sources'];queuedAt:number};
type Dispatch={phase:'dispatch';children:JobId<Candidate>[];pending:JobId<Candidate>[]};
type Round={
  g:number;parents:ParentSource[];elite:Candidate[];library:ParentSource[];feedback:Feedback|null;
  history:(number|null)[];dataContext:Partial<RunConfig>;terminalAfterPlateau?:boolean;
};
type Discover=Round & {phase:'discover';lead?:Lead;entries?:PublicSearchEntry[];parentDefinitions?:FactorEntry[]};
type Boundary=Round & {phase:'boundary';lead?:Lead};
type Plan=Round & {phase:'lead';lead?:Lead;branches:LeadBranch[];briefs:Lead['briefs'];components?:Lead['components'];attempt:number;correction?:string;sourceIds:string[]};
type Measured=Round & {lead:Lead;terminal:boolean;rows:Candidate[];selection:FrozenSelection;shortlist:Shortlist;benchmarks:ModeBenchmark[]};
type Promote=Measured & {phase:'promote';pending:Record<string,JobId<PromotionDecision>>;reviews:Record<string,PromotionDecision>};
type RunState={phase:'prepare'}|Discover|Boundary|Plan|
  (Round & {phase:'benchmark';lead:Lead;terminal:boolean;child:JobId<JobId<Candidate>[]>})|
  (Measured & {phase:'prepareConfirmation'})|(Measured & {phase:'validate'})|Promote|
  (Measured & {phase:'settle'})|{phase:'finish';error?:string;stopReason?:string};
const next=(checkpoint:RunState)=>({status:'running' as const,checkpoint});
const finish=(stopReason:string)=>next({phase:'finish',stopReason});
const fail=(error:string)=>error==='MODEL_BUDGET_EXHAUSTED'?finish(error):next({phase:'finish',error});
const parentsOf=(st:Round)=>[...st.parents,...st.library];

function interimRows(rows:Candidate[],reviews:Record<string,PromotionDecision>){
  return rows.map(row=>{
    const result=reviews[row.id];
    return result?{...row,promotion:result.promotion,reviews:[...row.reviews,...result.reviews]}:row;
  });
}

async function pause(tx:Tx,run:RunRecordData,checkpoint:Boundary){
  run.pauseSeq=(run.pauseSeq??0)+1;
  run.waitingFor=run.id+':'+run.pauseSeq;
  run.status='paused';
  await indexRun(tx,run);
  return {status:'sleeping' as const,checkpoint,waitingFor:run.waitingFor};
}

function checkDefinition(driver:Driver,c:RunConfig,signal:AbortSignal){
  const check=driver.preflight;
  return check&&((entry:Pick<DiscoveredFactor,'inputs'|'evaluationMode'|'code'>)=>check(entry.code,c,signal,entry.evaluationMode,entry.inputs));
}

async function discoveryControls(driver:Driver,c:RunConfig,signal:AbortSignal,report:(error:unknown)=>void){
  const controls:DiscoveryControl[]=[];
  if(!driver.compare||!c.discoveryWindow||c.direction.trim())return controls;
  for(const mode of availableModes(c)){
    let result;
    try{result=await driver.compare([],{...c,benchmarkWindow:c.discoveryWindow},signal,mode);}
    catch(error){signal.throwIfAborted();report(error);continue;}
    for(const item of result.standalone){
      const raw=item.rawSelectionScores;
      if(item.kind!=='control'||raw?.rank_ic==null||raw.ic==null)continue;
      const rows=item.coverage?.supportedSamples??item.coverage?.samples;
      controls.push({mode,id:item.id,...(item.diagnostic&&{formula:item.formula}),rawRankIC:raw.rank_ic,rawIC:raw.ic,...(typeof rows==='number'&&{rows})});
    }
  }
  return controls;
}

export function createRunTasks(workers:Workers,driver:Driver,ask:Ask){
  const CandidateTask=createCandidateTask(driver,ask);
  const PromotionTask=createPromotionTask(driver,ask);
  async function finalize(id:string,api:JobRuntime<RunState,null>,outcome:JobOutcome<null>,stopReason?:string){
    const pending=await api.transaction(async tx=>{
      const run=await editRun(tx,id);
      if(!isTerminal(run.status)){
        if(stopReason)run.stopReason=stopReason;
        await closeRun(tx,run,outcome,api.now(),!!driver.release);
      }
      return run.cleanupPending;
    });
    let cleaned=false;
    if(pending){
      try{await driver.release?.(id);cleaned=true;}
      catch(error){api.report(error);}
    }
    await api.commit(async tx=>{
      if(cleaned)await confirmCleanup(tx,id);
      return {status:'terminal',outcome};
    });
  }
  const Gen=workflowJob<GenInput,Dispatch,JobId<Candidate>[]>({
    name:'alphazonai.generation',
    initial:()=>({phase:'dispatch',children:[],pending:[]}),
    abort:(_task,api,ctx)=>api.commit(()=>({status:'terminal',outcome:{status:'aborted'}}),ctx),
    phases:{
      dispatch:(task,api,ctx)=>api.commit(async tx=>{
        const {plan,config,feedback,sources,queuedAt}=task.input;
        const run=await editRun(tx,config.id);
        const progress=run.progress!;
        const parallel=runParallel(run,run.input.rules.parallel)??plan.length;
        const children=[...task.state.checkpoint.children],pending:JobId<Candidate>[]=[];
        for(const childId of task.state.checkpoint.pending){
          const child=(await tx.job(childId))!;
          if(child.state.status!=='terminal'){pending.push(childId);continue;}
          const {id}=child.input as CandidateInput;
          if(child.state.outcome.status!=='completed')interruptResearchCalls(progress.modelCalls,id);
          if(progress.active)delete progress.active[id];
        }
        progress.completed=children.length-pending.length;
        while(children.length<plan.length&&pending.length<parallel){
          const child=await tx.enqueue(CandidateTask,{...plan[children.length],config,feedback,...(sources&&{sources}),queuedAt},api.taskId);
          children.push(child);
          pending.push(child);
          run.candidateSubmissions++;
        }
        if(pending.length)return {status:'waiting',checkpoint:{phase:'dispatch',children,pending},on:pending,
          policy:children.length===plan.length?'allSettled':'any'};
        return {status:'terminal',outcome:{status:'completed',result:children}};
      },ctx),
    },
  });

  const Run=workflowJob<RunConfig,RunState,null>({
    name:'alphazonai.run',initial:()=>({phase:'prepare'}),
    onStop:async(tx,{id})=>{
      const run=await editRun(tx,id);
      run.status='stopping';
      await indexRun(tx,run);
    },
    abort:(task,api)=>finalize(task.input.id,api,{status:'aborted'}),
    phases:{
      prepare:async(task,api,ctx)=>{
        const c=task.input;
        let coverage:Coverage,metadata:Coverage|undefined,windows:ReturnType<typeof splitBenchmarkWindow>;
        try{
          metadata=await driver.describe?.(c,api.signal);
          windows=metadata?.queryWindow&&splitBenchmarkWindow(metadata.queryWindow);
          coverage=await driver.prepare(windows?{...c,benchmarkPhase:'discovery',benchmarkWindow:windows.discovery}:c,api.signal);
        }catch(error){
          api.signal.throwIfAborted();
          return api.commit(()=>fail(error instanceof Error?error.message:'PREPARATION_FAILED'),ctx);
        }
        const problem=insufficientData(coverage,c.evaluationMode);
        const dataContext:Partial<RunConfig>={...preparedContext(c,coverage),...(windows&&{
          start:windows.discovery.startNs,end:windows.discovery.endExclusiveNs,benchmarkPhase:'discovery',discoveryWindow:windows.discovery,confirmationStartNs:windows.confirmation.startNs})};
        const requested=c.parentRevisionIds??[];
        const entries=problem?[]:await Promise.all(requested.map(id=>api.snapshot(FactorRecord,id,ctx)));
        const config={...c,...dataContext};
        if(!problem)dataContext.discoveryControls=await discoveryControls(driver,config,api.signal,error=>api.report(error));
        const {eligible,skipped,modesById}=await resolveLibraryParents(entries,requested,config,checkDefinition(driver,config,api.signal),api.signal);
        const library=eligible.map(entry=>libraryParent(entry,modesById[entry.id]));
        return api.commit(async tx=>{
          const run=await editRun(tx,c.id);
          run.coverage=metadata??coverage;
          if(windows){run.benchmarkWindows=windows;run.discoveryCoverage=coverage;}
          else if(metadata?.queryWindow)run.benchmarkWindows={discovery:metadata.queryWindow,confirmationFailure:'NO_HOLDOUT'};
          if(problem)return finish(problem);
          if(run.benchmarkWindows)run.discoveryExposure=await registerWindow(tx,c.id,'discovery',run.benchmarkWindows.discovery,coverage.provenance?.queryDigest);
          if(requested.length)run.parentSelection={requested,eligible:library.map(parent=>parent.id),skipped};
          if(c.localFactorSearch)await freezeLocalFactors(tx,c.id,windows?.confirmation.startNs);
          const st:Round={g:0,parents:[],elite:[],history:[],feedback:null,dataContext,library};
          return c.localFactorSearch||c.factorSources||eligible.length?
            next({...st,phase:'discover',parentDefinitions:eligible}):next({...st,phase:'boundary'});
        },ctx);
      },
      discover:async(task,api,ctx)=>{
        const {entries=[],parentDefinitions,...st}=task.state.checkpoint;
        const c={...task.input,...st.dataContext};
        const run=(await api.snapshot(RunRecord,c.id,ctx,true))!;
        const previous=run.factorLibrary;
        const localEntries=!previous&&c.localFactorSearch?await visibleFactors(api,ctx,c.id):[];
        const modesById=Object.fromEntries(st.library.map(parent=>[parent.id,parentModes(parent)]));
        const library=await discoverFactors({runId:c.id,localEntries,readRevision:id=>api.snapshot(FactorRecord,id,ctx),direction:c.direction,fieldCatalog:c.fieldCatalog,
          preflightFacts:c.preflightFacts,evaluationMode:c.evaluationMode,sources:c.factorSources,
          findings:entries.flatMap(entry=>entry.findings),previous,confirmationStartNs:run.benchmarkWindows?.confirmation?.startNs,
          signal:api.signal,python:(await workers.nautilusSettings()).python,check:checkDefinition(driver,c,api.signal),
          ...(parentDefinitions&&{parents:{entries:parentDefinitions,modesById,scope:{start:task.input.start,end:task.input.end,
            horizon:c.horizon,scheduled:!!c.labelClockNs,decisionIntervalSeconds:c.decisionIntervalSeconds}}})});
        return api.commit(async tx=>{
          const record=await editRun(tx,c.id);
          const pinned=await pinDiscoveredFactors(tx,library);
          record.factorLibrary=pinned;
          const retained=st.library.filter(parent=>pinned.selected.some(f=>f.canDerive&&f.requestedParentIds?.includes(parent.id)));
          if(record.parentSelection){
            record.parentSelection.eligible=retained.map(p=>p.id);
            for(const p of st.library)if(!retained.includes(p))record.parentSelection.skipped.push({id:p.id,code:'SOURCE_INCOMPLETE',reason:'No independent usable definition.'});
          }
          if(entries.length)(record.webSearches??=[]).push(...entries.map(entry=>entry.record));
          return next({...st,phase:'boundary',library:retained});
        },ctx);
      },
      boundary:(task,api,ctx)=>api.commit(async tx=>{
        const st=task.state.checkpoint;
        const c={...task.input,...st.dataContext};
        const run=await editRun(tx,c.id);
        if(run.status==='pausing')return pause(tx,run,st);
        if(run.modelSubmissions>=c.rules.maxModelCalls)return finish('MODEL_BUDGET_EXHAUSTED');
        const budget=c.rules.maxCandidates-run.candidateSubmissions;
        if(budget<=0)return finish('CANDIDATE_BUDGET_EXHAUSTED');
        const terminal=!!st.terminalAfterPlateau||st.g+1>=c.rules.generations;
        const plan=generationPlan(c,st.g,st.parents,st.library,run.factorLibrary?.selected,terminal,budget);
        run.status='running';run.current=st.g;
        await indexRun(tx,run);
        const {lead}=st;
        // A search can make a previously irrelevant local parent eligible for a new branch.
        if(!lead||plan.some(branch=>!lead.briefs[branch.id])){
          if(!lead)run.progress={completed:0,total:plan.length,startedAt:api.now(),timingsMs:{}};
          run.progress!.leadStartedAt=run.progress!.startedAt;
          const branches=plan.map(({id,role,mode,operation,inheritedMode})=>({id,role,mode,operation,inheritedMode}));
          return next({...st,phase:'lead',branches,briefs:lead?.briefs??{},attempt:0,sourceIds:lead?.sources?.map(s=>s.id)??[]});
        }
        const branches=plan.map(item=>({...item,brief:lead.briefs[item.id]}));
        const final=terminal||plan.length>=budget;
        if(final){
          // Each full design costs at least one Research, Coder and Reviewer request.
          // Leave one final review per affordable branch, up to the selection cap.
          const available=c.rules.maxModelCalls-run.modelSubmissions;
          const prior=st.g?Math.min(available,c.rules.parents,contenders(run.generations).length):0;
          if(prior)run.progress!.priorContenders=prior;
          run.progress!.promotionReserve=Math.min(prior+Math.min(branches.length,Math.floor((available-prior)/4)),c.rules.parents);
        }
        const child=await tx.enqueue(Gen,{config:candidateConfig(c),plan:branches,feedback:st.feedback,
          ...(lead.sources&&{sources:lead.sources}),queuedAt:api.now()},api.taskId);
        run.progress!.total=branches.length;
        return {status:'waiting',checkpoint:{...st,phase:'benchmark',child,lead,terminal:final},on:[child],policy:'allSettled'};
      },ctx),
      lead:async(task,api,ctx)=>{
        const {branches,briefs,components,sourceIds,attempt,correction,...st}=task.state.checkpoint;
        const c={...task.input,...st.dataContext,...(st.lead&&{webResearch:false})};
        const run=(await api.snapshot(RunRecord,c.id,ctx,true))!;
        const examples=researchExamples(run.factorLibrary,run.benchmarkWindows?.confirmation,c,run.webSearches?.at(-1)?.urls);
        const searches=run.webSearches?.map(({query,provider,found})=>({query,provider,found}))??[];
        const missing=branches.filter(branch=>!briefs[branch.id]);
        let reply:ReturnType<typeof readLead>|undefined,issue:string|undefined;
        try{
          const key='lead:'+st.g+(st.lead?':additional':'')+(attempt?':format:'+attempt:'');
          const prompt=leadPrompt(c,driver,missing,st.feedback,examples,searches,correction);
          const answer=await ask(api,ctx,key,prompt,'lead',{runId:c.id,generation:st.g,localFactorSearch:c.localFactorSearch,
            ...(c.webResearch&&{publicSearch:{confirmationStartNs:c.confirmationStartNs}})});
          reply=readLead(answer,missing);
        }catch(error){
          api.signal.throwIfAborted();
          if(!(error instanceof WorkflowError)){api.report(error);return api.commit(()=>fail('MODEL_UNANSWERED'),ctx);}
          if(error.message!=='MODEL_FORMAT'&&error.message!=='MODEL_EMPTY')return api.commit(()=>fail(error.message),ctx);
          issue=error.detail??'Reply with a JSON object containing briefs.';
        }
        return api.commit(async tx=>{
          const sessionId=(await tx.edit(Calls,api.taskId)).byKey.lead;
          const ids=[...sourceIds,...reply?.sourceIds??[]];
          const sources=ids.length&&sessionId?(await resolveSources(tx,sessionId,ids))?.sources:undefined;
          const invalidSource=ids.length&&!sources;
          const accepted=invalidSource?briefs:{...briefs,...reply?.briefs};
          const shared={...st.lead?.components,...components,...(!invalidSource&&reply?.components)};
          const omitted=branches.filter(branch=>!accepted[branch.id]);
          if(omitted.length||invalidSource){
            if(attempt>=formatCorrections)return fail('MODEL_FORMAT');
            const correction=invalidSource?'Only cite source IDs from your search results.':issue??'Missing hypotheses for '+omitted.map(branch=>branch.id).join(', ')+'.';
            return next({...st,phase:'lead',branches,briefs:accepted,components:shared,attempt:attempt+1,sourceIds:invalidSource?sourceIds:ids,correction});
          }
          const lead:Lead={briefs:accepted,...(Object.keys(shared).length&&{components:shared}),...(sessionId&&{sessionId}),...(sources&&{sources})};
          const entries=c.webResearch&&sessionId?await leadSearches(tx,sessionId):[];
          finishLeadTiming((await editRun(tx,c.id)).progress,api.now());
          return entries.length?next({...st,phase:'discover',lead,entries}):next({...st,phase:'boundary',lead});
        },ctx);
      },
      benchmark:async(task,api,ctx)=>{
        const {child,...st}=task.state.checkpoint;
        const [generation]=await api.outcomes([child],ctx);
        if(generation.status!=='completed')return api.commit(()=>fail('GENERATION_FAILED'),ctx);
        const c={...task.input,...st.dataContext};
        const run=(await api.snapshot(RunRecord,c.id,ctx,true))!;
        const windows:Partial<NonNullable<RunRecordData['benchmarkWindows']>>=run.benchmarkWindows??{};
        const rows=await api.transaction(tx=>Promise.all(generation.result.map(async id=>{
          const child=(await tx.job(id))!;
          const row:Candidate=child.state.outcome?.status==='completed'?child.state.outcome.result:
            {...initialCandidate(child.input as CandidateInput),failure:'CANDIDATE_INTERRUPTED'};
          const componentBranchIds=st.lead.components?.[row.id];
          return componentBranchIds?{...row,componentBranchIds}:row;
        })));
        const frozen=await freezeSelection(driver,c,rows,run.factorLibrary?.selected??[],parentsOf(st),windows,api.signal,st.terminal,run.generations);
        return api.commit(async tx=>{
          const measured={...st,...frozen};
          if(!st.terminal||failures(frozen.rows).fatal)return next({...measured,phase:'settle'});
          (await editRun(tx,c.id)).confirmationShortlist=frozen.shortlist;
          if(frozen.shortlist.length&&windows.confirmation&&!windows.confirmationFailure)return next({...measured,phase:'prepareConfirmation'});
          return next({...measured,phase:'validate'});
        },ctx);
      },
      prepareConfirmation:async(task,api,ctx)=>{
        const c=task.input;
        const run=(await api.snapshot(RunRecord,c.id,ctx,true))!;
        const window=run.benchmarkWindows!.confirmation!;
        let coverage:Coverage|undefined,problem:string|undefined;
        try{
          coverage=await driver.prepare({...c,benchmarkPhase:'confirmation',benchmarkWindow:window},api.signal);
          problem=insufficientData(coverage,c.evaluationMode);
        }catch(error){
          api.signal.throwIfAborted();
          problem=error instanceof Error?error.message:'BENCHMARK_PREPARATION_FAILED';
        }
        return api.commit(async tx=>{
          const record=await editRun(tx,c.id);
          if(problem)record.benchmarkWindows!.confirmationFailure=problem;
          if(coverage)record.confirmationCoverage=coverage;
          if(!problem)await markExposure(tx,record,window);
          return next({...task.state.checkpoint,phase:'validate'});
        },ctx);
      },
      validate:async(task,api,ctx)=>{
        const st=task.state.checkpoint,c=task.input;
        const run=(await api.snapshot(RunRecord,c.id,ctx,true))!;
        const config:RunConfig={...c,...preparedContext(c,run.confirmationCoverage??{}),benchmarkPhase:'confirmation'};
        const readParallel=async()=>runParallel((await api.snapshot(RunRecord,c.id,ctx,true))!,c.rules.parallel);
        const rows:Candidate[]=[],benchmarks:ModeBenchmark[]=[];
        const left=new Map(st.rows.map(row=>[row.id,row]));
        const validate=async(batch:Candidate[],groups:ModeBenchmark[],parents:ParentSource[])=>{
          const result=await validateShortlist(driver,config,batch,run.factorLibrary?.selected??[],parents,
            run.benchmarkWindows??{},api.signal,groups,st.shortlist,readParallel);
          rows.push(...result.rows);
          benchmarks.push(...result.benchmarks);
        };
        // A finalist can also be a later candidate's baseline. Keep the original comparison sets separate.
        for(const g of run.generations){
          const batch=g.rows.flatMap(r=>left.has(r.id)?[left.get(r.id)!]:[]);
          if(!batch.length)continue;
          const parents=new Set(batch.flatMap(row=>row.parents));
          await validate(batch,g.benchmarks??[],[...st.library,...run.generations.flatMap(p=>p.rows.filter(r=>parents.has(r.id)))]);
          for(const row of batch)left.delete(row.id);
        }
        await validate([...left.values()],st.benchmarks,parentsOf(st));
        return api.commit(()=>next({...st,rows,benchmarks,phase:'promote',pending:{},reviews:{}}),ctx);
      },
      promote:(task,api,ctx)=>api.commit(async tx=>{
        const {pending:before,reviews:completed,...st}=task.state.checkpoint;
        const c={...task.input,...st.dataContext};
        const run=await editRun(tx,c.id);
        const reviews={...completed},pending:Promote['pending']={};
        for(const [id,taskId] of Object.entries(before)){
          const child=(await tx.job(taskId))!;
          if(child.state.status!=='terminal')pending[id]=taskId;
          else reviews[id]=child.state.outcome.status==='completed'?child.state.outcome.result as PromotionDecision:
            {reviews:[],promotion:{status:'unconfirmed',detail:'PROMOTION_INTERRUPTED'}};
        }
        const rows=interimRows(st.rows,reviews);
        const retained=select(rows,[],c.rules,driver.keys,false,st.selection).positive;
        const unchecked=retained.filter(row=>!row.promotion&&!(row.id in pending));
        const inFlight=Object.keys(pending).length;
        if(!inFlight&&!Object.keys(reviews).length)
          run.progress!.promotionReserve=Math.min(unchecked.length,c.rules.maxModelCalls-run.modelSubmissions);
        const slots=Math.max(0,(runParallel(run,c.rules.parallel)??rows.length)-inFlight);
        const baselines=run.factorLibrary?.selected??[],parents=parentsOf(st);
        for(const row of unchecked.slice(0,slots)){
          const {id,revisions,coverage,confirmation}=row;
          const revision=revisions.at(-1)!;
          const ids=benchmarkParents(row,baselines);
          const group=st.benchmarks.find(b=>b.required?.[id]);
          const definitions=ids.map(id=>{
            const def=baselines.find(b=>b.id===id)??parents.find(p=>p.id===id)?.revisions.at(-1)??row.revisions.find(r=>r.revisionId===id)
              ??run.generations.flatMap(g=>g.rows).find(r=>r.id===id)?.revisions.at(-1);
            return def&&{id,name:def.name,formula:def.formula,code:def.code,inputs:def.inputs,evaluationMode:def.evaluationMode};
          });
          const increment=group&&row.benchmark&&{parents:definitions,assessment:row.benchmark,windows:run.benchmarkWindows,
            ...incrementalEvidence(row,group,ids)};
          const prediction={...recordedScores(row),coverage,confirmation,...leaderChecks(st.benchmarks,row),discoveryQuality:row.discoveryBenchmark?.quality,
            previousOverlaps:run.exposure&&{time:run.exposure.overlaps.length,
              sameQuery:run.exposure.overlaps.filter(item=>item.query==='same').length}};
          pending[id]=await tx.enqueue(PromotionTask,{id,revision,context:researchPromptContext(c,revision.evaluationMode,false),
            ...(increment&&{increment}),prediction,target:{runId:c.id,generation:st.g,candidateId:id}},api.taskId);
        }
        const waiting=Object.values(pending);
        const count=Object.keys(reviews).length;
        const total=count+inFlight+unchecked.length;
        if(total)run.progress!.promotion={completed:count,total};
        if(waiting.length)return {status:'waiting',checkpoint:{...st,phase:'promote',reviews,pending},on:waiting,
          policy:unchecked.length>slots?'any':'allSettled'};
        return next({...st,phase:'settle',rows});
      },ctx),
      settle:(task,api,ctx)=>api.commit(async tx=>{
        const st=task.state.checkpoint,c=task.input;
        const run=await editRun(tx,c.id);
        const sel=select(st.rows,st.terminal?[]:st.elite,c.rules,driver.keys,!st.terminal,st.selection);
        const sample=feedback(sel,c.seed+st.g*65537,st.benchmarks);
        const {fatal,...diagnosis}=failures(st.rows,st.shortlist);
        finishTiming(run.progress,api.now());
        const {startedAt,timingsMs,modelCalls}=run.progress!;
        await saveResults(tx,run,{index:st.g,lead:st.lead,startedAt,timingsMs,...(modelCalls&&{modelCalls}),
          exploratory:!st.terminal,keys:[...driver.keys],rows:st.rows,...diagnosis,feedback:sample,
          selection:st.selection,reasons:sel.reasons,parents:sel.parents.map(row=>row.id),elites:st.terminal?sel.elites.map(row=>row.id):[],
          ...(st.benchmarks.length&&{benchmarks:st.benchmarks}),...(st.terminal&&{confirmationShortlist:st.shortlist})});
        delete run.progress!.modelCalls;
        delete run.progress!.promotionReserve;
        delete run.progress!.priorContenders;
        if(fatal)return fail(fatal);
        if((!st.terminal&&run.modelSubmissions>=c.rules.maxModelCalls)||st.rows.some(row=>
          row.failure==='MODEL_BUDGET_EXHAUSTED'||row.promotion?.detail==='MODEL_BUDGET_EXHAUSTED'))return finish('MODEL_BUDGET_EXHAUSTED');
        if(st.terminal){
          if(st.terminalAfterPlateau)return finish('plateau');
          if(run.candidateSubmissions>=c.rules.maxCandidates)return finish('CANDIDATE_BUDGET_EXHAUSTED');
          return finish('limit');
        }
        const mean=sel.elites.length?sel.elites.reduce((sum,row)=>sum+(row.selectionScores??row.scores)![driver.keys[0]]!,0)/sel.elites.length:null;
        const history=[...st.history,mean];
        const plateau=reachedPlateau(history,c.rules);
        return next({phase:'boundary',g:st.g+1,parents:sel.parents,elite:sel.elites,feedback:sample,history,
          dataContext:st.dataContext,library:st.library,...(plateau&&{terminalAfterPlateau:true})});
      },ctx),
      finish:(task,api)=>{
        const {error,stopReason}=task.state.checkpoint;
        return finalize(task.input.id,api,error?{status:'failed',error:{message:error}}:{status:'completed',result:null},stopReason);
      },
    },
  });
  return {Run,Gen,CandidateTask,PromotionTask};
}
