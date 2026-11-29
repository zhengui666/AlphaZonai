import {AssistantEntry, GenerationTask, hook, configure, defineDoc, defineExtension, defineSignal, defineTask, type ConversationId, type Tx} from '@earendil-works/pi-durable';
import {obj, str} from '@earendil-works/pi-schema';
import {spawn} from 'node:child_process';
import {ScoreResources,scoreWorkingSet} from './score-resources.ts';
import {readFile,rm} from 'node:fs/promises';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {factorInputs, hasScores, metrics, modes, roles, rng, scoringOrder, select, shuffle, type Candidate, type CandidateTimings, type EvaluationMode, type FactorInputs, paper} from './method.ts';
import {providerSpeed,type ServiceTier} from './model-settings.ts';
import {eliteCandidates,loadOperator,operatorFor,revisionLineage} from './evolution.ts';
import {isDeepStrictEqual} from 'node:util';
import {callTarget,planInstructions,validateStrategyPlan,type ReceiverSettings} from './strategy.ts';
import {isEvaluationMode,researchDataSource,researchPromptContext} from './research-context.ts';
import {createPerformanceReview} from './review.ts';
import {reviewInstructions} from './review-analysis.ts';

export const Runs=defineDoc<any>({kind:'alpha.runs',version:1,scope:'conversation',history:'latest',fork:'initial',initial:()=>({runs:{}}),checkpointWhen:()=>true});
const Calls=defineDoc<any>({kind:'alpha.calls',version:1,scope:'task',history:'latest',initial:()=>({byKey:{}}),checkpointWhen:()=>true});
const Request=defineDoc<any>({kind:'alpha.request',version:1,scope:'conversation',history:'latest',fork:'initial',initial:()=>({}),checkpointWhen:()=>true});
export async function setModelSpeed(tx:any,id:any,speed:ServiceTier|null){
  const request=await tx.doc(Request,id);
  request.speed=speed;
}
export const Resume=defineSignal({name:'alpha.resume',version:1,schema:obj({action:str()})});
const owner=(api:any)=>({ownership:{kind:'task' as const,taskId:api.taskId}});
const next=(checkpoint:any)=>({status:'pending' as const,checkpoint});
const done=(result:any)=>({status:'terminal' as const,outcome:{status:'completed' as const,result}});
const abort=(_t:any,a:any,c:any)=>a.commit(()=>({status:'terminal',outcome:{status:'aborted'}}),c);
type FoldWindow={trainStartNs:string;testStartNs:string;testEndNs:string};
type ScoreWindow={startNs:string;endNs:string};
export type Driver = {
  keys:readonly string[];
  contract:string;
  prepare:(config:any,signal:AbortSignal)=>Promise<{rows?:number;instruments?:number;labelRows?:number;decisionRows?:number;decisionLabelRows?:number;columns?:string[];targetField?:string|null;walkForward?:{discoveryEndNs:string;folds:FoldWindow[]}}>;
  score:(code:string,config:any,signal:AbortSignal,evaluationMode?:EvaluationMode,inputs?:FactorInputs,window?:ScoreWindow)=>Promise<any>;
  release?:(id:string)=>Promise<void>;
};
const internalSkill=new URL('../skills/cogalpha/SKILL.md', import.meta.url);
const strategySkill=new URL('../skills/strategy/SKILL.md',import.meta.url);
const bridge=fileURLToPath(new URL('../quant/bridge.py',import.meta.url));
type Workers={stateDir:string;nautilusSettings:()=>Promise<ReceiverSettings>};
const localScores=new ScoreResources();
function python(executable:string,phase:string,directory:string,body:unknown,signal:AbortSignal) {
  signal.throwIfAborted();
  return new Promise<any>((resolve,reject)=>{
    const proc=spawn(executable,[bridge,phase,directory],{
      signal,env:{...(phase==='prepare'?process.env:{PATH:process.env.PATH}),LANG:'C.UTF-8',OPENBLAS_NUM_THREADS:'1',OMP_NUM_THREADS:'1'},stdio:['pipe','pipe','pipe']});
    let out='', err='';
    let processError:Error|undefined;
    proc.stdout.on('data',d=>{out+=d;});
    proc.stderr.on('data',d=>{err=(err+d).slice(-8192);});
    proc.stdin.on('error',()=>{});
    // Abort emits 'error' before the child exits. Return its reservation on close.
    proc.on('error',e=>{processError=e;});
    proc.on('close',n=>{
      if(processError){reject(processError);return;}
      let result;
      try{result=JSON.parse(out);}catch{}
      if(n===0&&result){resolve(result);return;}
      if(phase==='prepare'&&typeof result?.error==='string'){
        reject(new Error(result.error));return;
      }
      reject(new Error(err.includes('SANDBOX_UNAVAILABLE')?'SANDBOX_UNAVAILABLE':'QUANT_WORKER_FAILED'));
    });
    proc.stdin.end(JSON.stringify(body));
  });
}
export function nautilusDriver(workers:Workers):Driver {
  return {
    keys:metrics,contract:`Write a complete Python function factor(df). Keep the input MultiIndex (ts, instrument), including its order and repeated rows. ts is UTC in integer nanoseconds. It marks receipt time for native events and decision time for aligned rows.
Return a numeric Series. If the hypothesis sometimes calls for no signal on usable input, return a DataFrame with columns factor and abstain. On those rows set factor to NaN and abstain to True. Set abstain to False on all other rows, including unexpected missing values.
List required native columns in inputs.fields. Use minHistory for the minimum number of valid observations per series, counting the current one. Use windowSeconds for the lookback in receipt time and maxAgeSeconds for the maximum age of an observation. Counts are positive integers and durations are positive seconds. Use inputs={} when nothing is required.
Only use data available by ts. Account for gaps and read instrument IDs and fields from the supplied frame. Do not use BTC returns as a proxy for the whole market. Keep file access, network calls and orders out of the factor.`,
    prepare:async(c,s)=>python((await workers.nautilusSettings()).python,'prepare',join(workers.stateDir,c.id),c,s),
    score:async(code,c,s,evaluationMode,inputs,window)=>{
      const directory=join(workers.stateDir,c.id);
      const [settings,bytes]=await Promise.all([workers.nautilusSettings(),scoreWorkingSet(directory,c,evaluationMode==='cross_sectional',window?.endNs)]);
      return localScores.run(bytes,s,()=>python(settings.python,'score',directory,{code,nanLimit:c.rules.nanLimit,evaluationMode,inputs,window},s));
    },
    release:async id=>{
      // Only the isolated evaluator uses these per-run inputs. Reports and exports live in Pi.
      for(const name of ['features.parquet','labels.parquet','decisions.parquet','decision_labels.parquet','features.tmp','labels.tmp','decisions.tmp','decision_labels.tmp']){
        await rm(join(workers.stateDir,id,name),{force:true});
      }
      await rm(join(workers.stateDir,id,'walk-forward'),{recursive:true,force:true});
    }
  };
}
class WorkflowError extends Error {}
const researchRoles={
  lead:'Lead\nPlan the Miners’ work. Use their measured scores and Reviewer notes when choosing what to test next.',
  miner:'Miner\nUse the Lead’s brief and the supplied operator to write this branch’s factor. Use the Reviewer’s findings when revising it.',
  reviewer:'Reviewer\nReview the Miner’s revision independently. Check what the code knew at prediction time and whether it implements the hypothesis.'
};
export type Ask=(api:any,ctx:any,id:string,prompt:string,sampling?:number,role?:keyof typeof researchRoles)=>Promise<string>;
const piAsk:Ask=async (api,ctx,id,prompt,sampling,role)=>{
  const skill=id.startsWith('review:')?reviewInstructions:
    (await readFile(id==='strategy:plan'?strategySkill:internalSkill,'utf8')).replace(/^---[\s\S]*?---\s*/, '').trim();
  let cid;
  const parentRequest=await api.snapshot(Request,api.conversationId,ctx);
  await api.commit(async (tx:any)=>{
    const calls=await tx.doc(Calls,api.taskId);
    const key=role??id;
    cid=calls.byKey[key];
    if(!cid){
      const child=await tx.createConversation(owner(api));
      await configure(tx,child.id,{instructions:role?researchRoles[role]+'\n'+skill:skill,tools:[],maxTurns:1});
      cid=calls.byKey[key]=child.id;
    }
    const request=await tx.doc(Request,cid);
    request.maxTokens=id==='strategy:plan'||id.startsWith('review:')?16000:4096;
    request.temperature=sampling??null;
    request.speed=parentRequest?.speed??null;
  },ctx);
  const conversation=await api.conversation(cid,ctx);
  const s=await (await conversation.submit({type:'input',content:prompt,requestId:id},ctx)).wait(ctx);
  if(s.status!=='done'||s.type!=='input')throw new WorkflowError('MODEL_UNANSWERED');
  let e; await api.commit(async (tx:any)=>{e=await tx.entry(AssistantEntry,s.answer);},ctx);
  const answer=e?.model?.[0]?.content?.filter((x:any)=>x.type==='text').map((x:any)=>x.text).join('').trim();
  if(!answer)throw new WorkflowError('MODEL_EMPTY');
  return answer;
};
function json(text:string) {
  try{return JSON.parse(text.replace(/^\s*```(?:json)?\s*/i,'').replace(/\s*```\s*$/,''));}
  catch {throw new WorkflowError('MODEL_FORMAT');}
}
const revision=(v:any,stage:string,withMode:boolean,requested?:EvaluationMode):Candidate['revisions'][number]=>{
  if(!v||!['name','hypothesis','formula','code'].every(k=>typeof v[k]==='string'&&v[k].trim()))throw new WorkflowError('MODEL_FORMAT');
  const mode=v.evaluationMode===undefined?requested:v.evaluationMode;
  if(withMode&&(!isEvaluationMode(mode)||(requested&&requested!==mode)))throw new WorkflowError('MODEL_FORMAT');
  if(v.inputs!==undefined&&!factorInputs.check(v.inputs))throw new WorkflowError('MODEL_FORMAT');
  return {stage,name:v.name,hypothesis:v.hypothesis,formula:v.formula,code:v.code,...(withMode?{evaluationMode:mode}:{}),...(v.inputs&&{inputs:v.inputs})};
};
const revSchema='Return one JSON object with nonempty strings for name, hypothesis, formula and code.';
function generationPlan(c:any,g:number,parents:Candidate[],feedback:any) {
  const random=rng(c.seed+g*7919);
  const active=shuffle(roles,rng(c.seed)).slice(0,13);
  const count=g===0?c.rules.initial:parents.length?c.rules.children:c.rules.initial;
  const hasInjection=g>0&&parents.length>0&&g%c.rules.injectEvery===0;
  return Array.from({length:count+(hasInjection?c.rules.inject:0)},(_,i)=>{
    const p=parents[i%parents.length];
    const second=parents.length>1?parents[(i%parents.length+1+Math.floor(random()*(parents.length-1)))%parents.length]:undefined;
    const operation=(!p||i>=count)?(g===0?'seed':'inject'):second?['mutation','crossover','crossover_mutation'][i%3]:'mutation';
    const sources=operation==='mutation'?[p]:operation.startsWith('crossover')?[p,second!]:[];
    const ancestors=sources.map(({id,revisions})=>({id,revisions:revisions.slice(-1)}));
    return {id:`${g}.${i}`,sampling:(7+Math.floor(random()*6))/10,role:active[i%active.length],mode:modes[Math.floor(random()*modes.length)],operation,ancestors,feedback,config:c};
  });
}
type CandidateTurn={
  row:Candidate;
  askCandidate:(stage:string,prompt:string,sampling?:number)=>Promise<string>;
  draft:(stage:string,material:string,sampling:number,legacyInstruction?:string)=>Promise<void>;
  review:(stage:string,prompt:string)=>Promise<Candidate['reviews'][number]>;
};
type CandidateInput=ReturnType<typeof generationPlan>[number]&{queuedAt?:number;brief?:string};
function initialCandidate({id,role,mode,operation,ancestors,brief}:CandidateInput):Candidate {
  return {id,parents:ancestors.map(parent=>parent.id),role:role.name,mode,operation,...(brief&&{brief}),reviews:[],revisions:[]};
}
type CandidateStep=(turn:CandidateTurn,input:CandidateInput,state:any,signal:AbortSignal)=>
  Promise<ReturnType<typeof next>|ReturnType<typeof done>>;
const factorCodeFailures=new Set(['FACTOR_INPUT','FACTOR_ENTRY','FACTOR_RUNTIME','OUTPUT_ALIGNMENT','LOOKAHEAD','NON_FINITE','MISSING_VALUES']);
type ActiveStage=Exclude<keyof CandidateTimings,'queue'>;
function elapsedTimings(activity:{stage:ActiveStage;since:number;timingsMs:CandidateTimings},now:number):CandidateTimings {
  const {stage,since,timingsMs}=activity;
  return {...timingsMs,[stage]:(timingsMs[stage]??0)+Math.max(0,now-since)};
}

function createCandidateTask(driver:Driver,ask:Ask){
  const runProgress=async(tx:Tx,input:CandidateInput,conversationId:ConversationId)=>
    (await tx.doc(Runs,input.config.docId||conversationId)).runs[input.config.id].progress;
  function finishCandidate(progress:any,id:string,now:number){
    const activity=progress.active?.[id];
    const timingsMs=activity?elapsedTimings(activity,now):{};
    if(activity)delete progress.active[id];
    progress.completed++;
    return timingsMs;
  }
  // Keep the original phase and request keys so in-flight v1 tasks can resume.
  const phase=(timingStage:ActiveStage,advance:CandidateStep)=>
    async (task:any,api:any,ctx:any)=>{
      const state=task.state.checkpoint;
      const input:CandidateInput=task.input;
      const {id,config}=input;
      await api.commit(async(tx:any)=>{
        const progress=await runProgress(tx,input,api.conversationId);
        progress.active??={};
        const active=progress.active, previous=active[id];
        if(previous?.stage===timingStage)return;
        const since=api.now();
        const timingsMs=previous?elapsedTimings(previous,since):
          input.queuedAt===undefined?{}:{queue:Math.max(0,since-input.queuedAt)};
        active[id]={stage:timingStage,since,timingsMs};
      },ctx);
      const row:Candidate=state.row?{...state.row,reviews:[...state.row.reviews],revisions:[...state.row.revisions]}:initialCandidate(input);
      let stage='';
      const askCandidate=(key:string,prompt:string,sampling?:number,role:'miner'|'reviewer'='miner')=>{
        stage=key;
        const retry=state.invalidReplies?.[key]??0;
        const correction=retry?'\nThe previous reply did not match the requested JSON. Include every required field. If the review fails, give the reason.':'';
        const brief=input.brief?`\nBranch ${id} · ${input.role.name}\nLead brief: ${input.brief}`:'';
        const memory=brief&&role==='reviewer'&&!row.reviews.length&&input.feedback?'\nPrevious generation: '+JSON.stringify(input.feedback):'';
        return ask(api,ctx,`${id}:${key}${retry?`:format:${retry}`:''}`,researchPromptContext(config)+brief+memory+'\n'+prompt+correction,sampling,input.brief?role:undefined);
      };
      const draft:CandidateTurn['draft']=async(key,material,sampling,legacyInstruction)=>{
        // Older durable runs use the original evaluation contract.
        const withMode=config.decisionIntervalSeconds!==undefined;
        const previous=state.phase==='repair'?row.revisions.at(-1):undefined;
        const requested=config.evaluationMode??previous?.evaluationMode;
        const modeSchema=withMode?' Set evaluationMode to '+(requested?JSON.stringify(requested):'"time_series" or "cross_sectional" to match the prediction')+'. Keep that mode in repairs.':'';
        const operator=input.brief?operatorFor(key,row.operation):undefined;
        const instruction=operator?await loadOperator(operator):legacyInstruction;
        const reply=await askCandidate(key,[driver.contract,revSchema+modeSchema,instruction,material].filter(Boolean).join('\n'),sampling);
        const revised=revision(json(reply),key,withMode,requested);
        if(operator)Object.assign(revised,revisionLineage(row,operator,input.ancestors));
        if(previous&&state.kind!=='logic_improvement'){
          revised.hypothesis=previous.hypothesis;
          revised.formula=previous.formula;
          if(previous.inputs)revised.inputs=previous.inputs;
        }
        row.revisions.push(revised);
      };
      const review:CandidateTurn['review']=async(key,prompt)=>{
        const current=row.revisions.at(-1)!;
        const reply=json(await askCandidate(key,`${driver.contract}\n${prompt}\nReturn a JSON object with "pass" (boolean) and "reason" (string). If the check fails, name the expression or assumption and explain what goes wrong.\nCandidate: ${JSON.stringify(current)}`,0.8,'reviewer'));
        if(typeof reply?.pass!=='boolean'||typeof reply.reason!=='string'||(!reply.pass&&!reply.reason.trim()))throw new WorkflowError('MODEL_FORMAT');
        const record={stage:key,pass:reply.pass,reason:reply.reason,...(current.revisionId&&{revisionId:current.revisionId})};
        row.reviews.push(record);
        return record;
      };
      let transition;
      try{
        transition=await advance({row,askCandidate,draft,review},input,state,api.signal);
      }catch(e){
        if(api.signal.aborted)throw e;
        const invalid=state.invalidReplies?.[stage]??0;
        const correctable=(state.phase==='check'||state.phase==='repair')&&stage&&e instanceof WorkflowError&&['MODEL_FORMAT','MODEL_EMPTY'].includes(e.message);
        if(correctable&&invalid<config.rules.repairs){
          // A new request key lets Pi correct a malformed answer without replaying it forever.
          transition=next({...state,invalidReplies:{...state.invalidReplies,[stage]:invalid+1}});
        }else{
          if(!(e instanceof WorkflowError))api.report(e);
          transition=done({...row,failure:e instanceof WorkflowError?e.message:'CANDIDATE_FAILED',
            ...(correctable&&{detail:`The response to ${stage} was invalid after ${invalid} format corrections.`})});
        }
      }
      await api.commit(async(tx:any)=>{
        if(transition.status==='terminal'){
          const progress=await runProgress(tx,input,api.conversationId);
          transition.outcome.result.timingsMs=finishCandidate(progress,id,api.now());
          if(input.brief){
            const {miner,reviewer}=(await tx.doc(Calls,api.taskId)).byKey;
            transition.outcome.result.sessions={...(miner&&{miner}),...(reviewer&&{reviewer})};
          }
        }
        return transition;
      },ctx);
    };
  const check=(row:Candidate,tag:string,attempt=0,logicRepairs=0,previousMissing?:number)=>
    next({phase:'check',row,tag,attempt,logicRepairs,...(previousMissing!==undefined&&{previousMissing})});
  return defineTask<any,any,any>({
    name:'alphazonai.candidate',version:1,initial:()=>({phase:'evaluate'}),
    abort:(task,api,ctx)=>api.commit(async tx=>{
      const progress=await runProgress(tx,task.input,api.conversationId);
      const row=task.state.checkpoint.row??initialCandidate(task.input);
      return {status:'terminal',outcome:{status:'aborted',result:{...row,failure:'CANDIDATE_INTERRUPTED',
        timingsMs:finishCandidate(progress,task.input.id,api.now())}}};
    },ctx),
    phases:{
      evaluate:phase('generation',async({row,draft,askCandidate},input)=>{
        const {operation,ancestors,feedback,role,mode,sampling}=input;
        const last=ancestors.map(x=>x.revisions.at(-1));
        if(operation.startsWith('crossover')){
          await draft('crossover',JSON.stringify({parents:last,feedback}),sampling,'Combine a contribution from each parent into one factor.');
          return check(row,'crossover');
        }
        if(operation==='mutation'){
          await draft('mutation',JSON.stringify({parent:last[0],feedback}),sampling,'Change one part of the parent’s calculation, such as its lookback or trigger.');
        }else{
          const guide=await askCandidate('guidance',`${driver.contract}\nRewrite the research idea below for the available data, using the given style. Return JSON {"guidance":"..."}.\n${role.guide}\n${mode}`,sampling);
          const guidance=json(guide)?.guidance;
          if(typeof guidance!=='string')throw new WorkflowError('MODEL_FORMAT');
          await draft('generation',JSON.stringify({lens:role.name,tier:role.tier,guidance,feedback}),sampling,'Write a factor for this research idea. Use the prior results when available.');
        }
        return check(row,'final');
      }),
      check:phase('reviewRepair',async({row,review},_input,state)=>{
        const {tag,attempt}=state;
        const repair=(kind:string,reason:string)=>next({...state,phase:'repair',row,kind,reason});
        const quality=await review(`${tag}:code_quality:${attempt}`,'Check syntax, column access, index alignment and runtime errors. Compare the declared input requirements with the code.');
        if(!quality.pass)return repair('code_repair',quality.reason);
        const logic=await review(`${tag}:judge:${attempt}`,'Trace the prediction through the formula and code. Check whether the inputs, abstentions and evaluation mode fit the hypothesis. Flag circular reasoning or a missing explanation for the predicted relationship.');
        if(!logic.pass)return repair('logic_improvement',logic.reason);
        return next({...state,phase:'score',row});
      }),
      score:phase('factorScoring',async({row},input,state,signal)=>{
        const {tag,attempt}=state;
        let result;
        const current=row.revisions.at(-1)!;
        try{result=await driver.score(current.code,input.config,signal,current.evaluationMode,current.inputs);}
        catch(e){
          if(signal.aborted)throw e;
          return done({...row,failure:e instanceof Error&&e.message==='SANDBOX_UNAVAILABLE'?'SANDBOX_UNAVAILABLE':'EVALUATION_FAILED'});
        }
        if(result.failure){
          if(!factorCodeFailures.has(result.failure))return done({...row,...result});
          const reason=[result.failure,result.detail,result.coverage&&JSON.stringify(result.coverage)].filter(Boolean).join(' · ');
          row.reviews.push({stage:`${tag}:evaluation:${attempt}`,pass:false,reason,...(current.revisionId&&{revisionId:current.revisionId})});
          return next({...state,phase:'repair',row,kind:'runtime_repair',reason,evaluation:result});
        }
        if(tag==='crossover'&&input.operation==='crossover_mutation')return next({phase:'mutate',row});
        return done({...row,...result});
      }),
      repair:phase('reviewRepair',async({row,draft},input,state)=>{
        const {tag,attempt,logicRepairs,kind,reason,evaluation,previousMissing}=state;
        const {repairs,nanLimit}=input.config.rules;
        const logic=kind==='logic_improvement', used=logic?logicRepairs:attempt-logicRepairs;
        const reviewStage=logic?'judge':kind==='code_repair'?'code_quality':'evaluation';
        const repeated=row.reviews.slice(0,-1).some(r=>!r.pass&&r.stage.startsWith(`${tag}:${reviewStage}:`)&&r.reason===reason);
        const missing=evaluation?.failure==='MISSING_VALUES'?evaluation.coverage?.missing:undefined;
        const gain=previousMissing-missing;
        let stop;
        if(Number.isFinite(missing)&&Number.isFinite(previousMissing)&&(gain<=0||gain<0.1*(previousMissing-nanLimit))){
          stop=previousMissing>nanLimit?'The repair did not close 10% of the previous excess over the missing-value limit.':
            'The repair did not reduce missing output enough to form a supported sample.';
        }else if(repeated)stop='The same failure persisted after repair.';
        else if(used>=repairs)stop=`The ${logic?'logic':'code'} repair limit (${repairs}) was reached.`;
        if(stop){
          const failure=logic?'LOGIC':kind==='code_repair'?'CODE_QUALITY':evaluation?.failure??reason.split(' · ')[0];
          return done({...row,...evaluation,failure,detail:`${evaluation?.detail??reason} ${stop}`});
        }
        const instruction=logic?'Revise the hypothesis or formula to answer the Reviewer’s objection. Update the code to match.':
          'Fix the reported error. Keep the hypothesis, formula, required inputs and abstention rule. Leave unavailable values missing.';
        await draft(`${tag}:${kind}:${attempt}`,JSON.stringify({candidate:row.revisions.at(-1),reason}),0.8,instruction);
        return check(row,tag,attempt+1,logicRepairs+Number(logic),logic?undefined:missing??previousMissing);
      }),
      mutate:phase('generation',async({row,draft},input)=>{
        await draft('mutation',`Change the crossover below, keeping at least one parent’s contribution.\n${JSON.stringify(row.revisions.at(-1))}`,input.sampling);
        return check(row,'final');
      })
    }
  });
}
export function createCogAlpha(workers:Workers,driver:Driver=nautilusDriver(workers),ask:Ask=piAsk){
  const release=async(id:string,api:any)=>{
    try{await driver.release?.(id);}catch(e){api.report(e);}
  };
  const CandidateTask=createCandidateTask(driver,ask);
  const Gen=defineTask<any,any,any>({
    name:'alphazonai.generation',version:1,
    initial:()=>({phase:'dispatch',rows:[],ids:[]}),abort,
    phases:{
      // Older generations parked in read with a batch of already-created child IDs.
      read:(task,api,ctx)=>api.commit(()=>next({...task.state.checkpoint,phase:'dispatch'}),ctx),
      dispatch:async (task,api,ctx)=>api.commit(async tx=>{
        const {plan,parallel,docId,id}=task.input;
        const progress=(await tx.doc(Runs,docId||api.conversationId)).runs[id].progress;
        const rows:Candidate[]=[...task.state.checkpoint.rows], pending=[];
        for(const childId of task.state.checkpoint.ids??[]){
          const child=(await tx.task(childId))!;
          if(child.state.status!=='terminal'){pending.push(childId);continue;}
          const item=child.input as CandidateInput, outcome=child.state.outcome;
          const activity=progress.active?.[item.id];
          rows.push((outcome.result as Candidate|undefined)??{
            ...initialCandidate(item),failure:'CANDIDATE_INTERRUPTED',
            ...(activity&&child.endedAt!=null?{timingsMs:elapsedTimings(activity,child.endedAt)}:{})
          });
          if(activity)delete progress.active[item.id];
        }
        progress.completed=rows.length;
        const queuedAt=task.input.queuedAt??task.startedAt;
        for(let i=rows.length+pending.length;i<plan.length&&pending.length<parallel;i++){
          pending.push(await tx.createTask(CandidateTask,{...plan[i],...(queuedAt!=null&&{queuedAt})},owner(api)));
        }
        if(pending.length){
          // Only wake on an individual completion when another candidate still needs a slot.
          const allDispatched=rows.length+pending.length===plan.length;
          return {status:'waiting',checkpoint:{phase:'dispatch',rows,ids:pending},on:pending,policy:allDispatched?'allSettled':'any'};
        }
        const byId=new Map(rows.map(row=>[row.id,row]));
        return done(plan.map((item:CandidateInput)=>byId.get(item.id)));
      },ctx)
    }
  });
  const Run=defineTask<any,any,any>({
    name:'alphazonai.run',version:1,initial:()=>({phase:'prepare'}),
    abort:async(task,api,ctx)=>{
      await release(task.input.id,api);
      return api.commit(async tx=>{
        const run=(await tx.doc(Runs,(task.input.docId||api.conversationId))).runs[task.input.id];
        run.status='stopped';
        if(run.progress)delete run.progress.active;
        return {status:'terminal',outcome:{status:'aborted'}};
      },ctx);
    },
    phases:{
      prepare:async(task,api,ctx)=>{
        let coverage, error;
        try {coverage=await driver.prepare(task.input,api.signal);}
        catch(e:any) {if(api.signal.aborted)throw e; error=e.message;}
        const mode=task.input.evaluationMode;
        const noNativeLabels=mode==='cross_sectional'||coverage?.labelRows===0;
        const noDecisionLabels=mode==='time_series'||!coverage?.decisionLabelRows;
        if(coverage&&noNativeLabels&&noDecisionLabels)error=coverage.rows===0?'NO_RESEARCH_OBSERVATIONS':'NO_RESEARCH_LABELS';
        if(!error&&task.input.walkForwardFolds>0&&coverage?.walkForward?.folds.length!==task.input.walkForwardFolds)error='WALK_FORWARD_WINDOWS_MISSING';
        if(error)await release(task.input.id,api);
        return api.commit(async tx=>{
          const r=(await tx.doc(Runs,(task.input.docId||api.conversationId))).runs[task.input.id];
          r.coverage=coverage??null;
          if(error){r.status='failed';r.error=error;return done(null);}
          const dataContext=coverage?.columns?{featureColumns:coverage.columns,targetField:coverage.targetField??null,
            rows:coverage.rows??null,decisionRows:coverage.decisionRows??null,
            ...(coverage.walkForward&&{discoveryWindow:{startNs:coverage.walkForward.folds[0].trainStartNs,endExclusiveNs:coverage.walkForward.discoveryEndNs}}),
            ...(task.input.decisionIntervalSeconds!==undefined?{instruments:coverage.instruments??null,
              labelRows:coverage.labelRows??null,decisionLabelRows:coverage.decisionLabelRows??null}:{}),
            ...(task.input.data?{dataSource:researchDataSource(task.input.data)}:{})}:{};
          return next({phase:'boundary',g:0,parents:[],elite:[],feedback:null,history:[],dataContext});
        },ctx);
      },
      boundary:async(task,api,ctx)=>api.commit(async tx=>{
        const st=task.state.checkpoint, r=(await tx.doc(Runs,(task.input.docId||api.conversationId))).runs[task.input.id];
        if(r.pause){r.status='paused';r.waitingFor=st.g;return {status:'sleeping',checkpoint:st,signals:[Resume.key(`generation:${st.g}`)]};}
        const config={...task.input,...st.dataContext};
        if(st.dataContext?.dataSource){delete config.catalog;delete config.data;}
        const plan=generationPlan(config,st.g,st.parents,st.feedback);
        r.status='running';r.current=st.g;r.progress={completed:0,total:plan.length};
        if(config.walkForwardFolds!==undefined&&!st.lead){
          const lenses=[...new Map(plan.map(({role})=>[role.name,role])).values()];
          return next({...st,phase:'lead',lenses});
        }
        const branches=st.lead?plan.map(item=>({...item,brief:st.lead.briefs[item.role.name]})):plan;
        const id=await tx.createTask(Gen,{id:config.id,docId:config.docId||api.conversationId,plan:branches,parallel:config.rules.parallel??branches.length,queuedAt:api.now()},owner(api));
        return {status:'waiting',checkpoint:{...st,phase:'settle',child:id},on:[id],policy:'allSettled'};
      },ctx),
      lead:async(task,api,ctx)=>{
        const {lenses,planAttempt=0,...st}=task.state.checkpoint;
        const c={...task.input,...st.dataContext};
        const prompt=researchPromptContext(c)+'\nGive each lens a different one-sentence hypothesis. Which change in the available data predicts higher or lower returns? Use prior scores and review notes to choose the tests. Return JSON {"briefs":{"<lens name>":"<hypothesis>"}}.\n'+
          JSON.stringify({lenses,previousGeneration:st.feedback});
        let briefs;
        try{
          const response=json(await ask(api,ctx,`lead:${st.g}${planAttempt?`:format:${planAttempt}`:''}`,prompt+(planAttempt?'\nInclude every listed lens name in briefs, with a hypothesis for each.':''),0.8,'lead'));
          briefs=Object.fromEntries(lenses.map(({name}:{name:string})=>{
            const brief=response?.briefs?.[name];
            if(typeof brief!=='string'||!brief.trim())throw new WorkflowError('MODEL_FORMAT');
            return [name,brief.trim().slice(0,600)];
          }));
        }catch(e){
          if(api.signal.aborted)throw e;
          if(e instanceof WorkflowError&&['MODEL_FORMAT','MODEL_EMPTY'].includes(e.message)&&planAttempt<c.rules.repairs)
            return api.commit(()=>next({...st,phase:'lead',lenses,planAttempt:planAttempt+1}),ctx);
          if(!(e instanceof WorkflowError))api.report(e);
          return api.commit(()=>next({phase:'finish',error:e instanceof WorkflowError?e.message:'GENERATION_FAILED'}),ctx);
        }
        return api.commit(async tx=>{
          const sessionId=(await tx.doc(Calls,api.taskId)).byKey.lead;
          return next({...st,phase:'boundary',lead:{briefs,...(sessionId&&{sessionId})}});
        },ctx);
      },
      settle:async(task,api,ctx)=>{
        const st=task.state.checkpoint, c={...task.input,...st.dataContext};
        const [out]:any=await api.outcomes([st.child],ctx);
        if(out.status!=='completed'){
          await release(c.id,api);
          return api.commit(async tx=>{
            const r=(await tx.doc(Runs,(c.docId||api.conversationId))).runs[c.id];
            r.status='failed';r.error='GENERATION_FAILED';
            if(r.progress)delete r.progress.active;
            return done(null);
          },ctx);
        }
        const rows:Candidate[]=out.result;
        const sel=select(rows,st.elite,c.rules,driver.keys);
        const rnd=rng(c.seed+st.g*65537);
        const example=(a:Candidate)=>{
          const reviews=a.reviews.slice(-2), rejection=a.reviews.findLast(review=>!review.pass);
          if(rejection&&!reviews.includes(rejection))reviews.unshift(rejection);
          const last=a.revisions.at(-1);
          // Parallel branches exchange short observations; parents carry their full implementations.
          const revision=st.lead&&last?{revisionId:last.revisionId,hypothesis:last.hypothesis.slice(0,600),formula:last.formula.slice(0,300)}:last;
          return {id:a.id,...(a.brief&&{brief:a.brief}),revision:revision??null,failure:a.failure??null,scores:a.scores??null,
            ...(a.detail&&{detail:st.lead?a.detail.slice(0,600):a.detail}),...(a.coverage&&{coverage:a.coverage}),
            reviews:st.lead?reviews.map(r=>({...r,reason:r.reason.slice(0,400)})):reviews};
        };
        const sample={positive:shuffle(sel.eligible,rnd).slice(0,2).map(example),negative:sel.negative.map(example),unscored:sel.unscored.map(example)};
        let notes='';
        if(rows.length){
          try{
            const answer=await ask(api,ctx,`feedback:${st.g}`,`${researchPromptContext(c)}\nWrite a note for the next generation. Compare hypotheses using the scores shown. For each unscored example, explain what prevented scoring. Return JSON {"summary":"..."}.\n${JSON.stringify(sample)}`,undefined,st.lead?'lead':undefined);
            const summary=st.lead?json(answer)?.summary:answer;
            if(typeof summary==='string')notes=st.lead?summary.trim().slice(0,1600):summary;
          }
          catch(e){if(api.signal.aborted)throw e;}
        }
        const history=[...st.history,sel.elites.length?sel.elites.reduce((v,a)=>v+a.scores![driver.keys[0]]!,0)/sel.elites.length:null];
        const w=c.rules.plateauWindow;
        const prev=history.slice(-2*w,-w),cur=history.slice(-w);
        const avg=(xs:number[])=>xs.reduce((s,v)=>s+v,0)/xs.length;
        const plateau=w>0&&prev.length===w&&cur.length===w&&[...prev,...cur].every(Number.isFinite)&&avg(cur)-avg(prev)<=c.rules.plateauDelta;
        const fatal=rows.length>0&&['SANDBOX_UNAVAILABLE','MODEL_UNANSWERED'].find(f=>rows.every(x=>x.failure===f));
        const finished=st.g>=c.rules.generations||plateau;
        return api.commit(async tx=>{
          const r=(await tx.doc(Runs,(c.docId||api.conversationId))).runs[c.id];
          r.generations.push({index:st.g,subcycle:Math.floor(Math.max(0,st.g-1)/c.rules.subcycle),...(st.lead&&{lead:st.lead}),keys:driver.keys,rows,qualified:sel.qualified,elite:sel.elite,parents:sel.parents.map(x=>x.id),elites:sel.elites.map(x=>x.id),feedback:{sample,notes}});
          if(fatal)return next({phase:'finish',error:fatal});
          if(finished){
            const stopReason=plateau?'plateau':'limit';
            if(!c.walkForwardFolds)return next({phase:'finish',stopReason});
            r.walkForward={folds:[],scoredFolds:0,meanTestScores:null};
            delete r.progress;
            return next({phase:'walkForward',train:[],stopReason});
          }
          return next({phase:'boundary',g:st.g+1,parents:sel.parents,elite:sel.elites,feedback:{sample,notes},history,dataContext:st.dataContext??{}});
        },ctx);
      },
      walkForward:async(task,api,ctx)=>{
        const c=task.input, st=task.state.checkpoint, docId=c.docId||api.conversationId;
        const run=(await api.snapshot(Runs,docId,ctx))!.runs[c.id];
        const index=run.walkForward.folds.length;
        const windows:FoldWindow[]=run.coverage.walkForward.folds, fold=windows[index];
        if(run.pause)return api.commit(async tx=>{
          const r=(await tx.doc(Runs,docId)).runs[c.id];
          if(!r.pause)return next(st);
          r.status='paused';r.waitingFor='fold-'+index;
          return {status:'sleeping',checkpoint:st,signals:[Resume.key(`generation:${r.waitingFor}`)]};
        },ctx);
        const candidates=eliteCandidates(run);
        const measure=(candidate:Candidate,startNs:string,endNs:string)=>{
          const rev=candidate.revisions.at(-1)!;
          const scoreConfig={...c,rows:run.coverage.rows,decisionRows:run.coverage.decisionRows,featureColumns:run.coverage.columns};
          return driver.score(rev.code,scoreConfig,api.signal,rev.evaluationMode,rev.inputs,{startNs,endNs});
        };
        // The first training window is exactly the discovery interval.
        const train:Pick<Candidate,'id'|'scores'|'failure'>[]=index===0?candidates.map(({id,scores})=>({id,scores})):st.train;
        let test=null,winner:Candidate|undefined;
        try{
          if(train.length<candidates.length){
            const candidate=candidates[train.length];
            const result=await measure(candidate,fold.trainStartNs,fold.testStartNs);
            return api.commit(()=>next({...st,train:[...train,{id:candidate.id,...result}]}),ctx);
          }
          const best=train.filter(item=>hasScores(item,driver.keys)).sort((a,b)=>scoringOrder(a,b,driver.keys))[0];
          winner=best&&candidates.find(x=>x.id===best.id);
          if(winner)test=await measure(winner,fold.testStartNs,fold.testEndNs);
        }catch(e){
          if(api.signal.aborted)throw e;
          api.report(e);
          return api.commit(()=>next({phase:'finish',error:e instanceof Error&&e.message==='SANDBOX_UNAVAILABLE'?e.message:'WALK_FORWARD_EVALUATION_FAILED'}),ctx);
        }
        return api.commit(async tx=>{
          const wf=(await tx.doc(Runs,docId)).runs[c.id].walkForward;
          wf.folds.push({...fold,train,selected:winner?.id??null,selectedRevisionId:winner?.revisions.at(-1)?.revisionId??null,test});
          if(test&&hasScores(test,driver.keys)){
            const n=++wf.scoredFolds;
            wf.meanTestScores=Object.fromEntries(driver.keys.map(key=>[key,((n-1)/n)*(wf.meanTestScores?.[key]??0)+test.scores[key]/n]));
          }
          return next(index+1===windows.length?{phase:'finish',stopReason:st.stopReason}:{...st,train:[]});
        },ctx);
      },
      finish:async(task,api,ctx)=>{
        // The last score is already durable if cleanup is interrupted.
        await release(task.input.id,api);
        return api.commit(async tx=>{
          const r=(await tx.doc(Runs,task.input.docId||api.conversationId)).runs[task.input.id];
          const {error,stopReason}=task.state.checkpoint;
          if(error){r.status='failed';r.error=error;}
          else{r.status='completed';r.stopReason=stopReason;}
          return done(null);
        },ctx);
      }
    }
  });
  const StrategyBuild=defineTask<any,any,any>({
    name:'alphazonai.strategy_build',version:1,initial:()=>({phase:'plan'}),
    abort:async(task,api,ctx)=>api.commit(async tx=>{
      const item=(await tx.doc(Runs,task.input.docId)).runs[task.input.runId].strategies[task.input.id];
      item.status='failed';item.error='STRATEGY_BUILD_FAILED';
      return {status:'terminal',outcome:{status:'aborted'}};
    },ctx),
    phases:{
      plan:async(task,api,ctx)=>{
        const input=task.input;
        try{
          const plan=validateStrategyPlan(json(await ask(api,ctx,'strategy:plan',planInstructions+'\nUser brief: '+input.brief+'\nMarket notes from the operator: '+input.marketContext+
            '\n'+researchPromptContext(input.researchContext??{barSpec:input.researchBarSpec})+'\nShortlisted factors (JSON): '+JSON.stringify(input.evidence),0.8)));
          return api.commit(async tx=>{
            const item=(await tx.doc(Runs,input.docId)).runs[input.runId].strategies[input.id];
            item.status='backtesting';item.plan=plan;return next({phase:'backtest',plan});
          },ctx);
        }catch(e:any){
          if(api.signal.aborted)throw e;
          return api.commit(async tx=>{
            const item=(await tx.doc(Runs,input.docId)).runs[input.runId].strategies[input.id];
            item.status='failed';item.error=e instanceof WorkflowError?e.message:'STRATEGY_PLAN_INVALID';return done(null);
          },ctx);
        }
      },
      backtest:async(task,api,ctx)=>{
        const input=task.input, plan=task.state.checkpoint.plan;
        let receipt:any, problem:string|undefined;
        try{
          receipt=await callTarget(await workers.nautilusSettings(),input.target,'backtest',
            {id:input.id,plan,start:input.start,end:input.end,research_end:input.researchEnd},api.signal);
          const module='alpha_strategy_'+input.id.replaceAll('-','');
          if(receipt.source!==plan.source||receipt.strategy.strategy_path!==module+':'+plan.strategyClass||
             receipt.strategy.config_path!==module+':'+plan.configClass||!isDeepStrictEqual(receipt.strategy.config,plan.config))
            throw Error('STRATEGY_RECEIPT_INVALID');
        }catch(e:any){if(api.signal.aborted)throw e;problem=e.message;}
        return api.commit(async tx=>{
          const item=(await tx.doc(Runs,input.docId)).runs[input.runId].strategies[input.id];
          if(problem){item.status='failed';item.error=problem;return done(null);}
          item.bundle={schema:2,plan,nautilus:receipt.nautilus,id:input.id,researchRun:input.runId,modelSettings:input.modelSettings,sourceCandidates:input.evidence.map((x:any)=>x.id),backtestTarget:input.target,strategy:receipt.strategy,backtest:receipt};
          item.status='validated';
          return done(null);
        },ctx);
      },
    },
  });
  const StrategyPush=defineTask<any,any,any>({
    name:'alphazonai.strategy_push',version:1,initial:()=>({phase:'stage'}),
    phases:{stage:async(task,api,ctx)=>{
      const input=task.input;
      let receipt:any,problem:string|undefined;
      try{receipt=await callTarget(await workers.nautilusSettings(),input.target,'stage',{id:input.id,bundle:input.bundle},api.signal);}
      catch(e:any){if(api.signal.aborted)throw e;problem=e.message;}
      return api.commit(async tx=>{
        const op=(await tx.doc(Runs,input.docId)).runs[input.runId].strategies[input.id].deployments[input.target];
        if(problem){op.status='failed';op.error=problem;}else{op.status='staged';op.receipt=receipt;}
        return done(null);
      },ctx);
    }},
  });
  const PerformanceReview=createPerformanceReview(ask,json);
  return {Run,StrategyBuild,StrategyPush,PerformanceReview,extension:defineExtension({name:'alphazonai',tasks:[Run,Gen,CandidateTask,StrategyBuild,StrategyPush,PerformanceReview],hooks:[hook(GenerationTask,{beforeProviderRequest:async (request,api,ctx)=>{
    const options=await api.snapshot(Request,api.conversationId,ctx);
    if(!options||!['openai-responses','openai-codex-responses'].includes(request.model.api)||!request.payload||typeof request.payload!=='object')return;
    const payload=providerSpeed({...request.payload,...(request.model.api==='openai-responses'&&options.maxTokens?{max_output_tokens:options.maxTokens}:{})},request.model,options.speed);
    // Reasoning endpoints do not uniformly accept temperature. Only apply it when
    // the active provider model declares explicit sampling support, or is non-reasoning.
    if(request.model.api==='openai-responses'&&options.temperature!=null&&(!request.model.reasoning||request.model.id.startsWith('gpt-oss-')))payload.temperature=options.temperature;
    return {payload};
  }})]})};
}
export const defaultRules=paper;
