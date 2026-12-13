import {tableRecord,workflowJob,type PhaseHandler,type JobRuntime} from './store.ts';
import type {Context} from './store.ts';
import {ScoreResourceError} from './score-resources.ts';
import type {Driver,FactorResult} from './driver.ts';
import {askParsed,Calls,invalidReply,WorkflowError,type Ask} from './agent.ts';
import {designPrompt,implementationPrompt,promotionPrompt,readDesign,readImplementation,readReview,
  reviewPrompt,sameInputs,type CandidateInput,type Design,type InputChange,type Objection} from './candidate-prompts.ts';
import {availableModes,designFeasibility} from './design-feasibility.ts';
import {operatorFor,recordedScores,revisionLineage} from './evolution.ts';
import {evaluationScope,localDefinition,saveLibraryRevision,setLibraryEvaluation} from './factor-library.ts';
import {orientScores,type Candidate,type CandidateTimings,type Revision} from './method.ts';
import type {ResearchCallTarget} from './provider-timings.ts';
import {resolveSources} from './research-tools.ts';
import {editRun,runParallel,type RunProgress} from './run-state.ts';

export type {CandidateInput};
export function initialCandidate({id,role,mode,operation,ancestors,brief,parentFallback,baselineId}:CandidateInput):Candidate{
  return {id,parents:ancestors.map(parent=>parent.id),role:role.name,mode,operation,...(parentFallback&&{parentFallback}),
    ...(baselineId&&{baselineId}),...(brief?.trim()&&{brief:brief.trim()}),reviews:[],revisions:[]};
}

type Activity=NonNullable<RunProgress['active']>[string];
function elapsed({stage,since,timingsMs}:Activity,now:number):CandidateTimings{
  return {...timingsMs,[stage]:(timingsMs[stage]??0)+Math.max(0,now-since)};
}
function finish(progress:RunProgress,id:string,now:number,scored:boolean){
  const current=progress.active?.[id];
  if(current)delete progress.active![id];
  progress.completed++;
  if(!scored){
    progress.unscored=(progress.unscored??0)+1;
    if(progress.promotionReserve)progress.promotionReserve=Math.min(progress.promotionReserve,
      (progress.priorContenders??0)+progress.total-progress.unscored);
  }
  return current?elapsed(current,now):{};
}

type Cycle={row:Candidate;tag:'crossover'|'final';key:string;used:number};
type Draft=Cycle&{phase:'design';duplicateOf?:string;objection?:Objection;prior?:unknown;implementationIssue?:Objection};
type Code=Cycle&{phase:'code';design:Design;fix?:true;issue?:Objection};
type Check=Cycle&{design:Design;inputChange?:InputChange};
type State=Draft|Code|(Check&{phase:'preflight'})|(Check&{phase:'review';plan?:FactorResult['plan'];evidence?:FactorResult;unread?:string[]})|(Check&{phase:'score'});
type Runtime=JobRuntime<State,Candidate>;
type Assessment=FactorResult & Pick<Candidate,'rawScores'|'direction'|'rawSelectionScores'>;
type Transition={next?:State;assessment?:Assessment};
const DesignOwner=tableRecord<{id:string},string>({table:'candidate_designs',initial:id=>({id})});
function designKey(runId:string,generation:number,row:Candidate,design:Design){
  const {mode,clock,fields,expectedDirection,baselineId}=design.evaluationPlan;
  const text=design.formula.trim();
  const formula=/["']/.test(text)?text:text.replace(/\s+/g,' ').replace(/ *([(),+*/-]) */g,'$1');
  return JSON.stringify([runId,generation,mode,clock,fields.toSorted(),expectedDirection,
    baselineId,row.parents.toSorted(),!!design.sparse,formula]);
}
const codeFailures=new Set(['FACTOR_INPUT','FACTOR_ENTRY','FACTOR_RUNTIME','UNSUPPORTED_FACTOR','OUTPUT_ALIGNMENT','LOOKAHEAD','NON_FINITE','MISSING_VALUES']);
const done=<T>(result:T)=>({status:'terminal' as const,outcome:{status:'completed' as const,result}});

function fail(row:Candidate,{failure,detail,coverage}:Assessment):Transition{
  Object.assign(row,{failure,...(detail&&{detail}),...(coverage&&{coverage})});
  return {};
}
function addedUnread({before,after}:InputChange,native:string[]){
  return after.fields?.filter(f=>!before.fields?.includes(f)&&!native.includes(f));
}
function unchanged(current:Revision,proposed:Revision){
  return current.code.trim()===proposed.code.trim()&&sameInputs(current.inputs,proposed.inputs)
    &&current.hypothesis===proposed.hypothesis&&current.formula===proposed.formula
    &&current.evaluationPlan?.expectedDirection===proposed.evaluationPlan?.expectedDirection;
}
function evaluateError(error:unknown):Assessment{
  if(error instanceof ScoreResourceError)return {failure:error.message,coverage:error.coverage};
  const reason=error instanceof Error?error.message:'EVALUATION_FAILED';
  const failure=['SANDBOX_UNAVAILABLE','QUANT_WORKER_FAILED','EVALUATOR_RESOURCE','EVALUATOR_TIMEOUT'].includes(reason)?reason:'EVALUATION_FAILED';
  return {failure,detail:reason};
}

async function advance(driver:Driver,ask:Ask,input:CandidateInput,state:State,api:Runtime,ctx:Context,parallel?:number):Promise<Transition>{
  const {row,key,tag,used}=state,{config,id,ancestors,benchmarkParents}=input;
  const current=row.revisions.at(-1)!;
  const target={runId:config.id,generation:Number(id.split('.')[0]),candidateId:id};
  const cycle={row,key,tag,used};
  const limited=(failure:string,reason:string,assessment?:Assessment)=>fail(row,{...assessment,failure,
    detail:reason+' Candidate repair limit ('+config.rules.repairs+') reached.'});
  const redesign=(reason:string,prior:unknown,implementationIssue?:Objection,failure='DESIGN_UNSUPPORTED'):Transition=>{
    if(used>=config.rules.repairs)return limited(failure,reason);
    return {next:{phase:'design',row,tag,key:tag+':logic_improvement:'+used,used:used+1,objection:{reason},prior,
      ...(implementationIssue&&{implementationIssue})}};
  };
  function append(nextCycle:Cycle,design:Design,code:string,inputs:Revision['inputs'],inputChange?:InputChange):Transition{
    const {evaluationPlan,sparse,...idea}=design;
    const stage=nextCycle.key;
    const proposal={...idea,stage,code,inputs,evaluationPlan,evaluationMode:evaluationPlan.mode,
      ...revisionLineage(row,operatorFor(stage,row.operation),ancestors,config.id)};
    if(current&&unchanged(current,proposal)){
      const finding=row.reviews.findLast(r=>!r.pass);
      return fail(row,{failure:finding?.stage.includes('judge')?'LOGIC':'CODE_QUALITY',
        detail:(finding?.reason??'')+' The revision made no change to the design, code or inputs.'});
    }
    row.revisions.push(proposal);
    return {next:{...nextCycle,design,phase:driver.preflight?'preflight':'review',...(inputChange&&{inputChange})}};
  }
  if(state.phase==='design'){
    const matched=benchmarkParents?.length;
    const modes=availableModes(config,current?.evaluationMode??input.inheritedMode).filter(mode=>
      !matched||benchmarkParents!.some(b=>b.evaluationMode===mode));
    if(!modes.length)return fail(row,{failure:'DESIGN_UNSUPPORTED',detail:'No eligible evaluation mode for this branch.'});
    const mutation=key==='mutation'?current:undefined;
    const prompt=await designPrompt(input,driver,key,modes,state.objection,state.prior,mutation);
    const answer=await askParsed(id+':'+key+':research',(request,correction)=>
      ask(api,ctx,request,prompt+correction,'research',{...target,
        ...(config.localFactorSearch&&{localFactorSearch:true}),...(input.sources&&{sources:input.sources}),
        ...(config.webResearch&&{publicSearch:{confirmationStartNs:config.confirmationStartNs}})}),
      async reply=>{
        const design=readDesign(reply,modes,Boolean(matched));
        if('idea' in design&&design.idea.sourceIds?.length){
          const ids=design.idea.sourceIds;
          let sources;
          await api.commit(async (tx):Promise<undefined>=>{
            const cid=(await tx.edit(Calls,api.taskId)).byKey.research;
            if(cid)sources=await resolveSources(tx,cid,ids);
          },ctx);
          if(!sources)invalidReply('sourceIds must match references returned to this branch.');
          Object.assign(design.idea,sources);
        }
        return design;
      });
    if('unsupported' in answer){
      if(state.duplicateOf)row.duplicateOf=state.duplicateOf;
      return fail(row,{failure:state.duplicateOf?'DUPLICATE_DESIGN':'DESIGN_UNSUPPORTED',detail:answer.unsupported});
    }
    const {idea,mode,fields,expectedDirection}=answer;
    const baselineId=benchmarkParents?.find(b=>b.evaluationMode===mode)?.id??input.baselineId;
    const feasible=designFeasibility(config,mode,fields,baselineId,expectedDirection);
    if('reason' in feasible){
      const prior={...idea,mode,fields,expectedDirection};
      if(state.objection?.reason===feasible.reason)return fail(row,{failure:'DESIGN_UNSUPPORTED',detail:feasible.reason});
      return redesign(feasible.reason,prior);
    }
    if(baselineId)row.baselineId=baselineId;
    return {next:{phase:'code',...cycle,design:{...idea,evaluationPlan:feasible.plan},...(state.implementationIssue&&{issue:state.implementationIssue})}};
  }

  const {design}=state;
  if(state.phase==='code'){
    const previous=state.fix?current:undefined;
    const prompt=await implementationPrompt(input,driver,design,state.issue,previous);
    const answer=await askParsed(id+':'+key,(request,correction)=>
      ask(api,ctx,request,prompt+correction,'coder',target),
      reply=>readImplementation(reply,design,previous));
    if('unsupported' in answer)return redesign(answer.unsupported,design);
    return append(cycle,design,answer.code,answer.inputs,answer.inputChange);
  }

  const check={...cycle,design,...(state.inputChange&&{inputChange:state.inputChange})};
  function fix(issue:Objection,assessment:Assessment,runtime=false):Transition{
    if(used>=config.rules.repairs)return limited(assessment.failure!,issue.reason,assessment);
    return {next:{phase:'code',row,tag,key:tag+':'+(runtime?'runtime_repair':'code_repair')+':'+used,
      used:used+1,design,issue,fix:true}};
  }
  if(state.phase==='review'){
    const {evidence}=state;
    const label=tag+':'+(evidence?'eligibility_':'');
    const prompt=reviewPrompt(input,current,state.plan,state.inputChange,evidence,state.unread);
    let verdict;
    try{
      verdict=await askParsed(id+':'+label+'review:'+used,(request,correction)=>
        ask(api,ctx,request,prompt+correction,'reviewer',target),readReview);
    }catch(error){
      if(api.signal.aborted||!evidence||!(error instanceof WorkflowError)||error.message==='MODEL_BUDGET_EXHAUSTED')throw error;
      fail(row,evidence);
      return {assessment:evidence};
    }
    const {logic,codeQuality,counterexample,inputCorrection,missingUnit}=verdict;
    row.reviews.push({stage:label+'code_quality:'+used,...codeQuality,revisionId:current.revisionId},
      {stage:label+'judge:'+used,...logic,revisionId:current.revisionId});
    const field=missingUnit&&(config.fieldCatalog?.[current.evaluationMode]?.aliases[missingUnit]??missingUnit);
    if((!logic.pass||!codeQuality.pass)&&field&&config.featureColumns?.includes(field)&&!Object.hasOwn(config.fieldUnits??{},field)){
      const assessment={failure:'DATA_UNIT_UNKNOWN',detail:'Missing unit for '+field+'.'};
      return {...fail(row,assessment),assessment};
    }
    const issue={reason:codeQuality.reason,...(counterexample&&{counterexample})};
    if(!logic.pass)return {...redesign(logic.reason,design,codeQuality.pass?undefined:issue,'LOGIC'),assessment:{failure:'LOGIC',detail:logic.reason}};
    if(evidence&&!inputCorrection)return {...fail(row,evidence),assessment:evidence};
    if(!codeQuality.pass){
      const assessment=evidence??{failure:'CODE_QUALITY',detail:codeQuality.reason};
      if(inputCorrection&&used<config.rules.repairs){
        const change={before:current.inputs,after:inputCorrection,reason:codeQuality.reason};
        const native=state.plan?.nativeFields??config.featureColumns;
        const unread=native&&addedUnread(change,native);
        if(unread?.length)return {next:{...state,used:used+1,unread}};
        const repair={row,tag,key:tag+':code_repair:'+used,used:used+1};
        return {...append(repair,design,current.code,inputCorrection,change),assessment};
      }
      return {...fix(issue,assessment),assessment};
    }
    return {next:{...check,phase:'score'}};
  }

  const preflight=state.phase==='preflight';
  let result:Assessment;
  try{
    const operation=preflight?driver.preflight!:driver.score;
    const c=preflight?config:{...config,rules:{...config.rules,parallel}};
    result=await operation(current.code,c,api.signal,current.evaluationMode,current.inputs,
      preflight?async stage=>{await track(api,ctx,input,stage);}:undefined);
  }catch(error){
    if(api.signal.aborted)throw error;
    result=evaluateError(error);
  }
  if(preflight&&result.plan&&state.inputChange&&!result.failure){
    const extra=addedUnread(state.inputChange,result.plan.nativeFields);
    if(extra?.length)result={failure:'FACTOR_INPUT',detail:'Added fields are not read by this implementation — '+extra.join(', ')};
  }
  if(result.failure){
    if(result.failure==='INSUFFICIENT_INPUT_COVERAGE'&&used<config.rules.repairs)
      return {next:{...check,phase:'review',evidence:result}};
    if(!codeFailures.has(result.failure))return {...fail(row,result),assessment:result};
    const reason=[result.failure,result.detail,result.coverage&&JSON.stringify(result.coverage)].filter(Boolean).join(' · ');
    row.reviews.push({stage:tag+':'+state.phase+':'+used,pass:false,reason,revisionId:current.revisionId});
    return {...fix({reason},result,true),assessment:result};
  }
  if(preflight)return {next:{...check,phase:'review',...(result.plan&&{plan:result.plan})}};
  if(result.scores){
    const expected=design.evaluationPlan.expectedDirection;
    const sign=expected==='positive'?1:expected==='negative'?-1:undefined;
    Object.assign(result,orientScores(result.scores,sign,result.selectionScores));
  }
  if(tag==='crossover'&&input.operation==='crossover_mutation'){
    current.crossoverDirection=result.direction;
    return {next:{phase:'design',row,tag:'final',key:'mutation',used},assessment:result};
  }
  Object.assign(row,result);
  return {assessment:result};
}

async function track(api:Runtime,ctx:Context,input:CandidateInput,stage:Activity['stage']){
  let parallel=input.config.rules.parallel;
  await api.commit(async (tx):Promise<undefined>=>{
    const run=await editRun(tx,input.config.id);
    parallel=runParallel(run,parallel);
    const active=run.progress!.active??={};
    const prior=active[input.id];
    if(prior?.stage===stage)return;
    const since=api.now();
    const timingsMs=prior?elapsed(prior,since):input.queuedAt===undefined?{}:{queue:Math.max(0,since-input.queuedAt)};
    active[input.id]={stage,since,timingsMs};
  },ctx);
  return parallel;
}

export function createCandidateTask(driver:Driver,ask:Ask){
  const step:PhaseHandler<CandidateInput,State,State,Candidate>=async(task,api,ctx)=>{
    const input=task.input,{id,config}=input;
    const state=structuredClone(task.state.checkpoint);
    const {phase,row}=state,previous=row.revisions.at(-1),from=row.revisions.length;
    const stage=phase==='score'?'factorScoring':phase==='preflight'||phase==='review'?phase:state.used?'repair':'generation';
    const parallel=await track(api,ctx,input,stage);
    let transition:Transition;
    try{transition=await advance(driver,ask,input,state,api,ctx,parallel);}
    catch(error){
      if(api.signal.aborted)throw error;
      if(!(error instanceof WorkflowError))api.report(error);
      const failure=error instanceof WorkflowError?error.message:'CANDIDATE_FAILED';
      const detail=error instanceof WorkflowError?error.detail:undefined;
      transition=fail(row,{failure,detail:phase+(detail?' — '+detail:'')});
      if(phase==='review')transition.assessment={failure,detail:row.detail};
    }
    const {next,assessment}=transition;
    await api.commit(async tx=>{
      const run=await editRun(tx,config.id);
      if(row.revisions.length>from){
        const end=run.benchmarkWindows?.confirmation?.endExclusiveNs??run.coverage?.endExclusiveNs;
        await saveLibraryRevision(tx,localDefinition(config.id,row,from,end));
      }
      if(previous&&assessment){
        const {coverage,failure,detail}=assessment;
        await setLibraryEvaluation(tx,previous.libraryId!,failure?'failed':'evaluated',{runId:config.id,scope:evaluationScope(config,previous),
          ...recordedScores(assessment),...(coverage&&{coverage}),...(failure&&{failure}),...(detail&&{detail})});
        // The subsequent mutation must differ from the measured crossover, even within one branch.
        if(phase==='score'&&next?.key==='mutation'){
          const key=designKey(config.id,run.current,row,state.design);
          (await tx.edit(DesignOwner,key,id)).id=previous.revisionId!;
        }
      }
      if(phase==='design'&&next?.phase==='code'){
        const key=designKey(config.id,run.current,row,next.design);
        const owner=await tx.edit(DesignOwner,key,id);
        if(owner.id!==id){
          const reason='Same design as '+owner.id+'. Change one calculation within the brief. If the formula is prescribed, return unsupported.';
          if(!state.duplicateOf&&state.used<config.rules.repairs){
            return {status:'running',checkpoint:{phase:'design',row,tag:state.tag,duplicateOf:owner.id,
              key:state.tag+':logic_improvement:'+state.used,used:state.used+1,objection:{reason},prior:next.design}};
          }
          row.duplicateOf=owner.id;
          fail(row,{failure:'DUPLICATE_DESIGN',detail:'Same design as '+owner.id+'.'});
        }else return {status:'running',checkpoint:next};
      }else if(next)return {status:'running',checkpoint:next};
      row.timingsMs=finish(run.progress!,id,api.now(),!!row.scores);
      const {research,coder,reviewer}=(await tx.edit(Calls,api.taskId)).byKey;
      row.sessions={...(research&&{research}),...(coder&&{coder}),...(reviewer&&{reviewer})};
      return done(row);
    },ctx);
  };
  return workflowJob<CandidateInput,State,Candidate>({
    name:'alphazonai.candidate',
    initial:input=>{
      const crossover=input.operation.startsWith('crossover');
      return {phase:'design',row:initialCandidate(input),tag:crossover?'crossover':'final',
        key:crossover?'crossover':input.operation==='mutation'?'mutation':'generation',used:0};
    },
    abort:(task,api,ctx)=>api.commit(async tx=>{
      const run=await editRun(tx,task.input.config.id);
      const result={...task.state.checkpoint.row,failure:'CANDIDATE_INTERRUPTED',timingsMs:finish(run.progress!,task.input.id,api.now(),false)};
      return {status:'terminal',outcome:{status:'aborted',result}};
    },ctx),
    phases:{design:step,code:step,preflight:step,review:step,score:step},
  });
}

export type PromotionDecision={promotion:NonNullable<Candidate['promotion']>;reviews:Candidate['reviews']};
type PromotionInput={id:string;revision:Revision;context:string;target:ResearchCallTarget;increment?:unknown;prediction?:unknown};
export function createPromotionTask(_driver:Driver,ask:Ask){
  return workflowJob<PromotionInput,{phase:'confirm'},PromotionDecision>({
    name:'alphazonai.confirm_promotion',initial:()=>({phase:'confirm'}),
    abort:(_task,api,ctx)=>api.commit(()=>({status:'terminal',outcome:{status:'aborted'}}),ctx),
    phases:{confirm:async(task,api,ctx)=>{
      const {id,revision,context,target,prediction,increment}=task.input;
      const prompt=promotionPrompt(context,revision,prediction,increment);
      let decision:PromotionDecision;
      try{
        const verdict=await askParsed(id+':promotion',(key,correction)=>
          ask(api,ctx,key,prompt+correction,'reviewer',target),readReview);
        const reviews=[{stage:'promotion:code_quality',...verdict.codeQuality,revisionId:revision.revisionId},
          {stage:'promotion:judge',...verdict.logic,revisionId:revision.revisionId}];
        const objections=reviews.filter(review=>!review.pass).map(review=>review.reason);
        decision={reviews,promotion:objections.length?{status:'rejected',detail:objections.join(' · ')}:{status:'confirmed'}};
      }catch(error){
        if(api.signal.aborted)throw error;
        if(!(error instanceof WorkflowError))api.report(error);
        const detail=error instanceof WorkflowError?[error.message,error.detail].filter(Boolean).join(' — '):'PROMOTION_UNCONFIRMED';
        decision={reviews:[],promotion:{status:'unconfirmed',detail}};
      }
      return api.commit(async tx=>{
        const reviewer=(await tx.edit(Calls,api.taskId)).byKey.reviewer;
        if(reviewer)decision.promotion.sessionId=reviewer;
        return done(decision);
      },ctx);
    }},
  });
}
