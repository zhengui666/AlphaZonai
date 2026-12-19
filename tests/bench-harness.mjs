// node tests/bench-harness.mjs STATE_DIR [development|holdout|all] uses the configured roles.
// One point per fully correct case. The CLI runs in memory and never executes generated code.
import {randomUUID} from 'node:crypto';
import {createAgent} from '../src/agent.ts';
import {client,closeCodex,configureCodex} from '../src/codex/client.ts';
import {Store,ctx} from '../src/store.ts';
import {measurePromptCache} from './bench-prompt-cache.mjs';
import {settingsStore} from '../src/settings.ts';
import {evaluate} from './bench-judge.mjs';
import {plans} from './bench-plan.mjs';
import {diagnoses} from './bench-diagnosis.mjs';
import {readings} from './bench-literature.mjs';
import {factors} from './bench-factor.mjs';
import {reviews} from './bench-review.mjs';

export function questions(holdout){
  return [diagnoses,readings,factors,reviews,plans].flatMap(suite=>suite(holdout));
}

const roles={plan:'lead',literature:'research',factor:'coder',repair:'coder',diagnosis:'diagnostician',review:'reviewer'};

export function benchmarkProfiles(models,cases){
  const profiles={};
  for(const role of new Set(cases.map(q=>roles[q.group]))){
    const choice=models.profiles?.[role]??models.defaults;
    if(!choice)throw Error('Missing model for '+role);
    const {connection,model,effort,serviceTier}=choice;
    profiles[role]={connection,model,effort,serviceTier};
  }
  return profiles;
}

// A persistent database resumes the same run by question name. Use a new path
// when changing the question bank, model, skill or harness.
export async function generate(connect,models,cases,{observe,collect,database=':memory:'}={}){
  const profiles=benchmarkProfiles(models,cases);
  const ask=createAgent(connect),store=new Store(database);
  try{
    const series=Map.groupBy(cases,q=>q.session??q);
    const results=await Promise.all([...series.values()].map(async questions=>{
      const [first]=questions,rows=[];
      const ownerId=database===':memory:'?randomUUID():first.group+'/'+(first.session??first.name);
      const api={taskId:ownerId,signal:new AbortController().signal,now:Date.now,transaction:store.commit,
        suspend(){throw Error('Benchmark interrupted. Check the Codex account and rate limits.');}};
      for(const q of questions){
        const {group,id,prompt,continuation,skill}=q;
        let answer=null;
        try{
          answer=JSON.parse(await ask(api,ctx,id,typeof prompt==='string'?prompt:JSON.stringify(prompt),
            {ownerId,model:profiles[roles[group]],skill,generation:rows.length+1,continuation}));
        }catch(error){
          if(!['MODEL_FORMAT','MODEL_EMPTY','MODEL_CONFLICT'].includes(error.message))throw error;
        }
        collect?.(q,answer);
        rows.push({q,answer,observations:answer?await observe?.(q,answer):undefined});
      }
      return rows;
    }));
    const {attempts,succeeded,usageIncomplete,cache,outputTokens,timings}=measurePromptCache(store.db).overall;
    return {profiles,rows:results.flat(),
      attempts,succeeded,usageIncomplete,cache,outputTokens,durationMs:timings.durationMs};
  }finally{await store.close();}
}

export async function benchmark(connect,models,cases,options={}){
  const {profiles,rows:answers,...metrics}=await generate(connect,models,cases,options);
  const reviewer=profiles.reviewer??benchmarkProfiles(models,[{group:'review'}]).reviewer;
  const rows=await evaluate(connect,reviewer,answers,options.record);
  const groups=Array.from(Map.groupBy(rows,r=>roles[r.group]),([role,items])=>({
    role,total:items.length,program:items.filter(r=>r.program).length,semantic:items.filter(r=>r.semantic).length,
    failed:items.filter(r=>!r.passed).map(r=>r.name),
  }));
  const correct=rows.filter(r=>r.passed).length;
  return {profiles,reviewer,rows,score:100*correct/rows.length,correct,total:rows.length,groups,...metrics};
}

if(import.meta.main){
  const [dir,split='development']=process.argv.slice(2);
  if(!dir||!['development','holdout','all'].includes(split))
    throw Error('Usage: node tests/bench-harness.mjs STATE_DIR [development|holdout|all]');
  const {model}=await settingsStore(dir).read();
  configureCodex(dir);
  try{
    for(const part of split==='all'?['development','holdout']:[split]){
      const results=await benchmark(client,model,questions(part==='holdout'));
      console.log(JSON.stringify({split:part,...results}));
    }
  }finally{await closeCodex();}
}
