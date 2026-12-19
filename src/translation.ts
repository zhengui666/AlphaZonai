import {z} from 'zod';
import {WorkflowError,type Ask} from './agent.ts';
import {maxTranslationChars,maxTranslationTexts,translationPlan,validTranslation} from './language.ts';
import type {ModelChoice} from './model-settings.ts';
import {workflowJob,type JobId,type Store} from './store.ts';

const request=z.strictObject({
  language:z.enum(['zh-CN','en']),
  texts:z.array(z.string()).min(1).max(maxTranslationTexts)
    .refine(texts=>texts.reduce((n,text)=>n+text.length,0)<=maxTranslationChars),
});
type Input=ReturnType<typeof translationPlan>['prompt']&{model:ModelChoice};

export function createTranslation(ask:Ask){
  const job=workflowJob<Input,{phase:'translate'},string[]>({
    name:'alphazonai.translation',initial:()=>({phase:'translate'}),
    abort:(_,api)=>api.commit(()=>({status:'terminal',outcome:{status:'aborted'}})),
    phases:{async translate({id,input},api,ctx){
      const {model,...prompt}=input;
      try{
        const answer=await ask(api,ctx,'translation',JSON.stringify(prompt),{ownerId:id,model});
        const result:string[]=JSON.parse(answer).texts;
        if(!validTranslation(result,prompt.texts))throw new WorkflowError('MODEL_FORMAT');
        return api.commit(()=>({status:'terminal',outcome:{status:'completed',result}}));
      }catch(error){
        if(!(error instanceof WorkflowError))throw error;
        return api.commit(()=>({status:'terminal',outcome:{status:'failed',error:{message:error.message}}}));
      }
    }},
  });
  async function translate(root:Store,raw:unknown,select:()=>Promise<ModelChoice>){
    const {data}=request.safeParse(raw);
    if(!data)throw Error('BAD_REQUEST');
    const {prompt,restore}=translationPlan(data);
    if(!prompt.texts.length)return {texts:data.texts};
    const input={...prompt,model:await select()};
    const task=await root.commit(tx=>{
      // The saved input includes the selected account, model and target language.
      const prior=tx.db.prepare(`SELECT id,state FROM jobs WHERE kind=? AND cancel=0 AND
        (finished_at IS NULL OR status='completed') AND input=? ORDER BY rowid DESC LIMIT 1`).get(job.name,JSON.stringify(input));
      if(prior){
        const {outcome}=JSON.parse(String(prior.state));
        if(!outcome||validTranslation(outcome.result,prompt.texts))return String(prior.id) as JobId<string[]>;
      }
      return tx.enqueue(job,input);
    });
    root.resume();
    const {outcome}=(await root.waitForJob(task)).state;
    if(outcome?.status!=='completed')throw new WorkflowError(outcome?.status==='failed'?outcome.error.message:'MODEL_UNANSWERED');
    return restore({texts:outcome.result});
  }
  return {job,translate};
}
