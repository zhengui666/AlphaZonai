import {defineDoc,defineDocFamily,defineTask,type TaskId,type TaskRuntime,type Tx} from '@earendil-works/pi-durable';
import type {Context} from '@earendil-works/chord/context';
import {arr,compile,equal,obj,oneOf,opt,str} from '@earendil-works/pi-schema';
import {PerformanceReport} from './performance.ts';
import {strategyId} from './strategy.ts';
import {defaultReview,type ReviewSettings} from './settings.ts';
import type {ModelChoice} from './model-settings.ts';
import type {Ask} from './agent.ts';
import {DailyScheduleState} from './daily-review.ts';
import {reviewContext,diagnosisPrompt,decisionPrompt,questionPrompt,validateAnswer,validateDiagnosis,validateDecisions,type ReviewContext} from './review-analysis.ts';

const uuid=str({pattern:strategyId.source});
const request=compile(obj({id:uuid,reportIds:arr(uuid,{minItems:1,maxItems:8,uniqueItems:true}),
  kind:opt(oneOf(['question','full','fees'])),date:opt(str({pattern:'^\\d{4}-\\d{2}-\\d{2}$'})),
  objective:opt(str({maxLength:2000})),language:opt(oneOf(['zh-CN','en']))}));
export function reviewRequest(raw:unknown,defaults:Pick<ReviewSettings,'language'|'objective'>=defaultReview){
  if(!request.check(raw))throw Error('BAD_REQUEST');
  let period;
  if(raw.date!==undefined){
    const date=raw.date,day=Date.parse(date);
    if(raw.kind!=='fees'||!Number.isFinite(day)||new Date(day).toISOString().slice(0,10)!==date)throw Error('BAD_REQUEST');
    period={date,start:new Date(day-8*3600000).toISOString(),end:new Date(day+16*3600000).toISOString()};
  }
  return {id:raw.id,reportIds:raw.reportIds,kind:raw.kind??'question',...(period&&{period}),
    objective:raw.kind==='fees'?'':(raw.objective??defaults.objective).trim(),language:raw.language??defaults.language};
}
export function sameReviewRequest(prior:ReturnType<typeof reviewRequest>,input:ReturnType<typeof reviewRequest>){
  return prior.kind===input.kind&&prior.period?.date===input.period?.date&&prior.objective===input.objective
    &&prior.language===input.language&&equal(prior.reportIds,input.reportIds);
}

type Input=ReturnType<typeof reviewRequest>&{trigger?:'daily'};
type State={phase:'prepare'}|{phase:'question'}|{phase:'diagnosis'}|{phase:'decision'};
type Review=Input&{
  status:'preparing'|'answering'|'diagnosing'|'deciding'|'completed'|'failed';error?:string;
  mode:'paper'|'live';task:TaskId<null>;created:string;modelSettings?:ModelChoice;
  answer?:ReturnType<typeof validateAnswer>;diagnosis?:ReturnType<typeof validateDiagnosis>;decisions?:ReturnType<typeof validateDecisions>;
};
export const Reviews=defineDoc<{reviews:Record<string,Review>}>({
  kind:'alpha.performance.reviews',version:1,scope:'session',initial:()=>({reviews:{}}),checkpointWhen:()=>true,
});
export const ReviewInputs=defineDocFamily<ReviewContext,ReviewContext>({
  kind:'alpha.performance.review_input',version:1,scope:'session',family:true,initial:context=>context,checkpointWhen:()=>true,
});

type Runtime=TaskRuntime<Input,State,null,object>;
async function finish(tx:Tx,id:string,update:Partial<Review>,failure?:string){
  const review=(await tx.doc(Reviews)).reviews[id];
  const status=failure?'failed':'completed';
  Object.assign(review,update,{status},failure&&{error:failure});
  if(review.trigger==='daily'){
    const slot=(await tx.doc(DailyScheduleState)).modes[review.mode];
    if(slot?.reviewId===id)slot.status=status;
  }
  return failure?{status:'terminal',outcome:{status:'failed',error:{message:failure}}} as const:
    {status:'terminal',outcome:{status:'completed',result:null}} as const;
}
export async function reconcileReviews(tx:Tx,id?:string){
  const {reviews}=await tx.doc(Reviews);
  for(const r of id?[reviews[id]]:Object.values(reviews)){
    if(!r||r.status==='completed'||r.status==='failed')continue;
    const task=await tx.task(r.task);
    if(!task||task.state.status==='terminal')await finish(tx,r.id,{},task?'TASK_'+task.state.outcome!.status.toUpperCase():'TASK_ORPHANED');
  }
}

function failed(id:string,error:unknown,api:Runtime,ctx:Context){
  if(api.signal.aborted)throw error;
  const message=error instanceof Error?error.message:'';
  const code=['MODEL_FORMAT','MODEL_EMPTY','MODEL_UNANSWERED','PERFORMANCE_REPORT_MISSING'].includes(message)?message:'PERFORMANCE_REVIEW_FAILED';
  return api.commit(tx=>finish(tx,id,{},code),ctx);
}

export function createPerformanceReview(ask:Ask,parse:(answer:string)=>unknown){
  return defineTask<Input,State,null>({
    name:'alphazonai.performance_review',version:1,initial:()=>({phase:'prepare'}),
    abort:(task,api,ctx)=>api.commit(async tx=>{
      await finish(tx,task.input.id,{},'REVIEW_INTERRUPTED');
      return {status:'terminal',outcome:{status:'aborted'}};
    },ctx),
    phases:{
      prepare:async(task,api,ctx)=>{
        const {id,reportIds,objective,language,period,kind}=task.input;
        let context;
        try{
          const reports=[];
          for(const reportId of reportIds){
            const report=await api.snapshot(PerformanceReport,reportId,ctx);
            if(!report)throw Error('PERFORMANCE_REPORT_MISSING');
            reports.push(report);
          }
          context=reviewContext(reports,objective,language,period);
        }catch(e){return failed(id,e,api,ctx);}
        return api.commit(async tx=>{
          await tx.doc(ReviewInputs,id,context);
          if(kind==='fees')return finish(tx,id,{});
          const review=(await tx.doc(Reviews)).reviews[id];
          review.status=kind==='question'?'answering':'diagnosing';
          return {status:'running',checkpoint:{phase:kind==='question'?'question':'diagnosis'}};
        },ctx);
      },
      question:async(task,api,ctx)=>{
        const {id}=task.input;
        try{
          const context=(await api.snapshot(ReviewInputs,id,ctx))!;
          const answer=validateAnswer(parse(await ask(api,ctx,'review:question',questionPrompt(context))),context);
          return api.commit(tx=>finish(tx,id,{answer}),ctx);
        }catch(e){return failed(id,e,api,ctx);}
      },
      diagnosis:async(task,api,ctx)=>{
        const {id}=task.input;
        try{
          const context=(await api.snapshot(ReviewInputs,id,ctx))!;
          const diagnosis=validateDiagnosis(parse(await ask(api,ctx,'review:diagnosis',diagnosisPrompt(context))),context);
          return api.commit(async tx=>{
            Object.assign((await tx.doc(Reviews)).reviews[id],{diagnosis,status:'deciding'});
            return {status:'running',checkpoint:{phase:'decision'}};
          },ctx);
        }catch(e){return failed(id,e,api,ctx);}
      },
      decision:async(task,api,ctx)=>{
        const {id}=task.input;
        try{
          const record=(await api.snapshot(Reviews,ctx))!.reviews[id];
          const context=(await api.snapshot(ReviewInputs,id,ctx))!;
          const decisions=validateDecisions(parse(await ask(api,ctx,'review:decision',decisionPrompt(context,record.diagnosis!))),context);
          return api.commit(tx=>finish(tx,id,{decisions}),ctx);
        }catch(e){return failed(id,e,api,ctx);}
      },
    },
  });
}
