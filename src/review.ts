import {tableRecord,workflowJob,type JobId,type JobRuntime,type Tx} from './store.ts';
import type {Context} from './store.ts';
import {z} from 'zod';
import {isDeepStrictEqual} from 'node:util';
import {readSnapshots} from './review-money.ts';
import {PerformanceReport} from './performance.ts';
import {strategyId} from './strategy.ts';
import {defaultReview,type ReviewSettings} from './settings.ts';
import type {ModelChoice} from './model-settings.ts';
import type {Ask} from './agent.ts';
import {DailyScheduleState} from './daily-review.ts';
import {reviewContext,diagnosisPrompt,decisionPrompt,questionPrompt,validateAnswer,validateDiagnosis,validateDecisions,type ReviewContext} from './review-analysis.ts';

const uuid=z.string().regex(strategyId);
const request=z.strictObject({
  id:uuid,reportIds:z.array(uuid).min(1).max(8).refine(ids=>new Set(ids).size===ids.length),
  kind:z.enum(['question','full','fees']).optional(),date:z.iso.date().optional(),
  objective:z.string().max(2000).optional(),language:z.enum(['zh-CN','en']).optional(),
});
export function reviewRequest(value:unknown,defaults:Pick<ReviewSettings,'language'|'objective'>=defaultReview){
  const {data:raw}=request.safeParse(value);
  if(!raw)throw Error('BAD_REQUEST');
  let period;
  if(raw.date!==undefined){
    const date=raw.date,day=Date.parse(date);
    if(raw.kind!=='fees')throw Error('BAD_REQUEST');
    period={date,start:new Date(day-8*3600000).toISOString(),end:new Date(day+16*3600000).toISOString()};
  }
  return {id:raw.id,reportIds:raw.reportIds,kind:raw.kind??'question',...(period&&{period}),
    objective:raw.kind==='fees'?'':(raw.objective??defaults.objective).trim(),language:raw.language??defaults.language};
}
export function sameReviewRequest(prior:ReturnType<typeof reviewRequest>,input:ReturnType<typeof reviewRequest>){
  return prior.kind===input.kind&&prior.period?.date===input.period?.date&&prior.objective===input.objective
    &&prior.language===input.language&&isDeepStrictEqual(prior.reportIds,input.reportIds);
}

type Input=ReturnType<typeof reviewRequest>&{trigger?:'daily'};
type State={phase:'prepare'}|{phase:'question'}|{phase:'diagnosis'}|{phase:'decision'};
type Review=Input&{
  blockedCallId?:string;status:'blocked'|'preparing'|'answering'|'diagnosing'|'deciding'|'completed'|'failed';error?:string;
  mode:'paper'|'live';task:JobId<null>;created:string;modelSettings?:ModelChoice;
  answer?:ReturnType<typeof validateAnswer>;diagnosis?:ReturnType<typeof validateDiagnosis>;decisions?:ReturnType<typeof validateDecisions>;
};
export const Reviews=tableRecord<{reviews:Record<string,Review>}>({
  table:'performance_reviews',initial:()=>({reviews:{}}),
});
export const ReviewInputs=tableRecord<ReviewContext,ReviewContext>({
  table:'review_inputs',initial:context=>context,
});

type Runtime=JobRuntime<State,null>;
async function finish(tx:Tx,id:string,update:Partial<Review>,failure?:string){
  const review=(await tx.edit(Reviews)).reviews[id];
  const status=failure?'failed':'completed';
  Object.assign(review,update,{status},failure&&{error:failure});
  if(review.trigger==='daily'){
    const slot=(await tx.edit(DailyScheduleState)).modes[review.mode];
    if(slot?.reviewId===id)slot.status=status;
  }
  return failure?{status:'terminal',outcome:{status:'failed',error:{message:failure}}} as const:
    {status:'terminal',outcome:{status:'completed',result:null}} as const;
}
export async function reconcileReviews(tx:Tx,id?:string){
  const {reviews}=await tx.edit(Reviews);
  for(const r of id?[reviews[id]]:Object.values(reviews)){
    if(!r||r.status==='completed'||r.status==='failed')continue;
    const task=await tx.job(r.task);
    if(!task||task.state.status==='terminal')await finish(tx,r.id,{},task?'TASK_'+task.state.outcome!.status.toUpperCase():'TASK_ORPHANED');
  }
}

function failed(id:string,error:unknown,api:Runtime,ctx:Context){
  if(api.signal.aborted)throw error;
  const message=error instanceof Error?error.message:'';
  const code=['MODEL_FORMAT','MODEL_EMPTY','MODEL_UNANSWERED','PERFORMANCE_REPORT_MISSING'].includes(message)?message:'PERFORMANCE_REVIEW_FAILED';
  return api.commit(tx=>finish(tx,id,{},code),ctx);
}

export function createPerformanceReview(ask:Ask,parse:(answer:string)=>unknown,python=async()=>'python3'){
  return workflowJob<Input,State,null>({
    name:'alphazonai.performance_review',initial:()=>({phase:'prepare'}),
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
          context=reviewContext(reports,objective,language,period,await readSnapshots(await python(),reports,period,api.signal));
        }catch(e){return failed(id,e,api,ctx);}
        return api.commit(async tx=>{
          await tx.edit(ReviewInputs,id,context);
          if(kind==='fees')return finish(tx,id,{});
          const review=(await tx.edit(Reviews)).reviews[id];
          review.status=kind==='question'?'answering':'diagnosing';
          return {status:'running',checkpoint:{phase:kind==='question'?'question':'diagnosis'}};
        },ctx);
      },
      question:async(task,api,ctx)=>{
        const {id}=task.input;
        try{
          const record=(await api.snapshot(Reviews,ctx))!.reviews[id];
          const context=(await api.snapshot(ReviewInputs,id,ctx))!;
          const answer=validateAnswer(parse(await ask(api,ctx,'review:question',questionPrompt(context),{ownerId:id,model:record.modelSettings!})),context);
          return api.commit(tx=>finish(tx,id,{answer}),ctx);
        }catch(e){return failed(id,e,api,ctx);}
      },
      diagnosis:async(task,api,ctx)=>{
        const {id}=task.input;
        try{
          const record=(await api.snapshot(Reviews,ctx))!.reviews[id];
          const context=(await api.snapshot(ReviewInputs,id,ctx))!;
          const diagnosis=validateDiagnosis(parse(await ask(api,ctx,'review:diagnosis',diagnosisPrompt(context),{ownerId:id,model:record.modelSettings!})),context);
          return api.commit(async tx=>{
            Object.assign((await tx.edit(Reviews)).reviews[id],{diagnosis,status:'deciding'});
            return {status:'running',checkpoint:{phase:'decision'}};
          },ctx);
        }catch(e){return failed(id,e,api,ctx);}
      },
      decision:async(task,api,ctx)=>{
        const {id}=task.input;
        try{
          const record=(await api.snapshot(Reviews,ctx))!.reviews[id];
          const context=(await api.snapshot(ReviewInputs,id,ctx))!;
          const decisions=validateDecisions(parse(await ask(api,ctx,'review:decision',decisionPrompt(context,record.diagnosis!),{ownerId:id,model:record.modelSettings!})),context);
          return api.commit(tx=>finish(tx,id,{decisions}),ctx);
        }catch(e){return failed(id,e,api,ctx);}
      },
    },
  });
}
