// Historical benchmark. A local model chooses expressions from a closed operator set.
// Use the production scheduler, prompt contracts, attempt log and isolated Nautilus receiver.
import {randomUUID} from 'node:crypto';
import {readFileSync} from 'node:fs';
import {resolve} from 'node:path';
import {createAgent} from '../src/agent.ts';
import {Store,ctx} from '../src/store.ts';
import {callTarget} from '../src/strategy.ts';
import {createStudyTask,getStudy,submitStudy} from '../src/studies.ts';
import {client,closeCodex,configureCodex} from '../src/codex/client.ts';
import {choice,modelView} from '../src/model-settings.ts';
import {settingsStore} from '../src/settings.ts';
import {benchmarkProfiles} from './bench-harness.mjs';
import {measurePromptCache} from './bench-prompt-cache.mjs';

const extended=process.env.SPY_EXTENDED==='1';
const features=extended?{cost:['relative','spread'],liquidity:['widest'],price:['premium','skew']}:{cost:['spread','relative'],liquidity:['depth','support','imbalance'],price:['premium','skew']};
const rawTemplate=readFileSync(new URL('./spy_signal.py',import.meta.url),'utf8');
const template=extended?rawTemplate.replace('entry_end_seconds = 7200','entry_end_seconds = 2400')
  .replace('max_skew = 0.65','max_skew = 0.35'):rawTemplate;
const paper={kind:'paper',title:'Asset pricing and the bid-ask spread',year:1986,
  text:'Amihud and Mendelson (1986), Asset pricing and the bid-ask spread. Reading note: the bid-ask spread is a cost of immediacy. Test whether this cost affects short holding periods. The paper does not establish SPY option profits.'};
const objective=extended?'Maximize worst chronological third net P&L among eligible combinations. Require positive holdout net excluding best day and at least two profitable thirds for a pass.':'Maximize net P&L after fees among eligible multi-factor portfolios. Compare against singles. Require positive net P&L on holdout for a positive verdict.';
const constraints=['reconciled costs','no invalid sessions','positive fill count'];
if(extended)constraints.push('Require at least one active day per third. Indicative quotes and assumed one contract per leg. Ignore sizes. Liquidity feature widest is the larger absolute leg spread.');
const system=`Research historical SPY same-day expiring long straddles. ${objective} ${constraints.join(', ')}.
${extended?'One entry decision at minute 30, then exit checks every ten minutes. Exclude pairs with skew above 35%. Wider spreads increase execution costs.':''}Both legs must be quoted, equally ranked and exit intraday. Signals score high to buy. Available features: spread (combined ask minus bid), relative (spread / combined ask), depth (minimum ask size), support (minimum bid size), imbalance (support minus depth divided by sum), premium (combined ask), skew (absolute call-put ask difference / premium). Consider trading frictions and liquidity. No claims about live performance. Write concise English JSON. Use one short sentence per explanation.`;
function summary(r){
  if(!r?.sessions)return {error:r?.error??'no receipt'};
  const {sessions:s,costs:c}=r;
  return {titles:r.titles,days:s.sessions,fills:s.fills,net:s.netPnl,...(extended?{stability:s.stability}:{}),drawdown:s.maxDrawdown,
    invalid:Array.isArray(s.invalidSessions)?s.invalidSessions.length:s.invalidSessions,
    costs:c?.status,commission:c?.pnl?.commission,exposure:r.execution?.legExposure};
}
const enumeration=values=>({type:'string',enum:values});
const string={type:'string'};
const object=properties=>({type:'object',properties,required:Object.keys(properties),additionalProperties:false});
function task({prompt,outputSchema}){
  const p=JSON.parse(prompt),fields=outputSchema.required;
  if(fields.includes('relevance'))return ['Extract only explicit facts. Use not-stated for formula and market. Do not infer results for SPY.',p.literature,outputSchema];
  if(fields.includes('hypotheses'))return [extended?'Propose one signed hypothesis per family. Cost: relative spread. Liquidity: widest leg spread. Price: premium or skew.':'Propose a direction and feature per family. Cost uses relative or spread. Price uses premium or skew. Liquidity uses depth, imbalance or support. Do not attribute these hypotheses to a paper.',p.synthesis,
    object({cost:string,liquidity:string,price:string}),x=>({hypotheses:Object.entries(x).map(([k,v])=>k+': '+v)})];
  if(fields.includes('plan'))return ['Plan a test of the branch hypothesis.',[p.brief,p.synthesis],outputSchema];
  if(fields.includes('source')){
    const hypothesis=JSON.parse(p.brief).branchHypothesis;
    const choices=features[hypothesis.split(':')[0]];
    return ['Choose the feature and direction best implementing the plan. Explain the paper application.',
      [hypothesis,p.plan,p.synthesis],object({feature:enumeration(choices),direction:enumeration(['lower','higher']),application:string}),
      x=>({title:x.direction+' '+x.feature,hypothesis,references:[{section:'Reading note',application:x.application}],
        source:template.replace("features['relative'] * -1",`features['${x.feature}'] * ${x.direction==='higher'?1:-1}`)})];
  }
  if(fields.includes('topic')){
    const rows=p.feedback.map(summary);
    console.error('Development',rows);
    // Fixed design: retain every testable single for the validation controls.
    const tested=rows.every(r=>r.invalid===0&&r.fills>0&&r.costs==='reconciled');
    return ['Describe this single-factor development receipt. Only validation can compare combinations.',
      rows,object({diagnosis:enumeration(['Investigate spread costs','Investigate exit leg imbalance','Review premium exposure',
        'Investigate missing quotes','Insufficient evidence']),topic:outputSchema.properties.topic}),
      x=>({...x,action:tested?'improve':'stop'})];
  }
  if(fields.includes('selected')){
    const reports=p.reports.map((r,index)=>({index,...summary(r)}));
    console.error('Validation',reports);
    const eligible=reports.filter(r=>r.titles?.length>1&&r.invalid===0&&r.fills>0&&r.costs==='reconciled'&&
      (!extended||r.stability?.blocks.every(b=>b.activeDays>=1)));
    return [extended?'Choose the eligible combination with highest worstBlockNet, even if all are negative.':'Choose the eligible multi-factor portfolio with highest net. -1 for no eligible portfolio.',
      reports,object({selected:{type:'integer',enum:eligible.length?eligible.map(r=>r.index):[-1]},reason:enumeration([extended?'Highest worst block net':'Highest eligible net P&L','No eligible portfolio'])})];
  }
  if(fields.includes('outcome'))return ['Evaluate this frozen holdout only.',summary(p.holdout),object({outcome:outputSchema.properties.outcome,reason:enumeration(['Positive net after fees','Nonpositive net','Unreconciled or insufficient observations'])})];
  throw Error('Unexpected benchmark role');
}

async function execute(req){
  const turnId=randomUUID();
  await req.onTurn(turnId);
  const [instruction,data,schema,convert=x=>x]=task(req);
  const messages=[{role:'system',content:system},{role:'user',content:instruction+'\n'+JSON.stringify(data)}];
  const res=await fetch('http://127.0.0.1:18764/v1/chat/completions',{method:'POST',headers:{'content-type':'application/json'},
    body:JSON.stringify({messages,temperature:0,repeat_penalty:1.1,seed:42,cache_prompt:process.env.SPY_CACHE!=='off',
      response_format:{type:'json_schema',json_schema:{name:'answer',strict:true,schema}}})});
  if(!res.ok)throw Error(await res.text());
  const {choices,usage:u}=await res.json();
  const answer=JSON.parse(choices[0].message.content);
  console.error(instruction,answer);
  return {turnId,retryCount:0,text:JSON.stringify(convert(answer)),usage:{inputTokens:u.prompt_tokens,
    cachedInputTokens:u.prompt_tokens_details.cached_tokens,outputTokens:u.completion_tokens,totalTokens:u.total_tokens,
    reasoningOutputTokens:0,cacheWriteInputTokens:0}};
}
export async function benchmarkRoles(profiles,requested,connect=client){
  if(!requested)return profiles;
  const connections=new Set(Object.values(profiles).map(profile=>profile.connection));
  const available=[];
  for(const connection of connections){
    const rpc=await connect(connection);
    for await(const m of rpc.pages('model/list'))available.push(modelView(connection,m));
  }
  return Object.fromEntries(Object.entries(profiles).map(([role,{connection}])=>
    [role,choice({connection,model:requested},available)]));
}

async function run(profile,state){
  if(!state&&process.env.SPY_CODEX_MODEL)throw Error('SPY_CODEX_MODEL requires a configured STATE_DIR');
  const started=performance.now();
  const settings={python:'python',targets:[{kind:'local',id:'history',roles:['backtest'],profile:resolve(profile)}]};
  const ask=createAgent(state?client:async()=>({createThread:async()=>randomUUID(),resumeThread:async()=>{},
    unsubscribe:async()=>{},reconcile:async()=>null,execute}));
  const Study=createStudyTask({nautilusSettings:async()=>settings},ask,callTarget,async()=>[paper]);

  const model={connection:'api-key',model:process.env.SPY_MODEL??'local-qwen3.5-0.8b',effort:'low',serviceTier:null};
  const profiles=state?await benchmarkRoles(benchmarkProfiles((await settingsStore(state).read()).model,
    ['plan','literature','factor','diagnosis'].map(group=>({group}))),process.env.SPY_CODEX_MODEL):{lead:model,research:model,coder:model,diagnostician:model};
  const root=new Store(':memory:',[Study]);
  const models=async()=>profiles;
  const read=id=>root.commit(tx=>getStudy(tx,id));
  try{
    const raw={action:'research',id:randomUUID(),brief:state?'Score SPY 0DTE long straddles. Each pair shares a strike. Give both legs identical scores, exclude incomplete pairs and pairs with absolute ask difference above 65% of combined ask. Return empty scores after the first two hours to signal an exit. Test liquidity, price and spread features.':'Choose SPY long straddles for a short intraday holding period.',
      query:'bid ask spread',config:{offset_ns:1800e9,horizon_ns:1800e9,interval_ns:1800e9,max_age_ns:300e9,top:2,min_names:2},
      target:'history',start:extended?'2026-10-09':'2025-03-18',end:extended?'2026-12-25':'2025-04-10',execute:true,generations:1,
      search:{objective,constraints,branches:3}};
    if(extended){
      raw.config.interval_ns=600e9;
      raw.config.horizon_ns=600e9;
      raw.search.stability={minActiveDaysPerBlock:1,minPositiveBlocks:0};
      raw.brief='Rank SPY 0DTE straddles sharing one strike, same score for both legs, only at minute 30. Require skew (absolute ask difference / combined ask) <= 35%. Return empty scores after minute 30 for exit checks.';
    }
    if(extended&&state)raw.brief+=' Only indicative quotes are available. Ignore quantities, which are fixed at one. Use worst leg spread for liquidity.';
    const response=await submitStudy({root,ctx,raw,settings,models,Study});
    if(response.status!==202)throw Error(JSON.stringify(response.body));
    root.resume();
    await root.waitForJob((await read(raw.id)).task);
    const plan=await read(raw.id);
    const wallSeconds=(performance.now()-started)/1000;
    async function report(id){
      const r=await read(id);
      const titles=await Promise.all(r.factors.map(async k=>(await read(k)).title));
      return {id,titles,zeroTradeDays:r.receipt?.metrics.study.sessions?.zeroTradeDays,...summary({...r.receipt?.metrics.study,titles,error:r.error})};
    }
    const branches=await Promise.all((plan.branchIds??[]).map(read));
    const result={design:state?'Codex skills':'retain all reconciled development singles with fills and no invalid sessions',
      profiles,cacheEnabled:state?null:process.env.SPY_CACHE!=='off',wallSeconds,apiChargesUsd:state?null:0,computeCostUsd:null,
      raw,status:plan.status,error:plan.error,diagnosis:plan.diagnosis,verdict:plan.verdict,
      development:await Promise.all(branches.flatMap(b=>b.rounds.filter(r=>r.replay).map(r=>report(r.replay)))),
      branches:branches.map(b=>({hypothesis:b.branchHypothesis,diagnosis:b.diagnosis,status:b.status,error:b.error})),
      validation:await Promise.all((plan.validationIds??[]).map(report)),selected:plan.selectedReplay,
      holdout:plan.holdoutReplay?await report(plan.holdoutReplay):null,
      usage:measurePromptCache(root.db,raw.id).overall};
    const valid=r=>r&&r.invalid===0&&r.costs==='reconciled'&&r.fills>0&&typeof r.net==='string'&&Number.isFinite(Number(r.net))&&
      (!extended||r.stability?.blocks.every(b=>b.activeDays>=1));
    const score=r=>Number(extended?r.stability.worstBlockNet:r.net);
    const eligible=result.validation.filter(r=>valid(r)&&r.titles.length>1);
    const chosen=eligible.find(r=>r.id===result.selected);
    result.audit={eligible:eligible.length,bestEligibleChosen:chosen?eligible.every(r=>score(r)<=score(chosen)):null,
      beatsEverySingle:chosen&&result.validation.filter(r=>r.titles.length===1&&valid(r)).length===branches.length
        ?result.validation.filter(r=>r.titles.length===1).every(r=>score(r)<score(chosen)):null,
      holdoutPassed:result.holdout?Boolean(valid(result.holdout)&&Number(result.holdout.net)>0&&(!extended||(Number(result.holdout.stability.netExBestDay)>0&&result.holdout.stability.positiveBlocks>=2))):null};
    console.log(JSON.stringify(result,null,2));
    if(plan.status!=='completed'||branches.some(b=>b.status!=='completed'))process.exitCode=1;
  }finally{await root.close();}
}
if(import.meta.main){
  const [, ,profile,state]=process.argv;
  if(state)configureCodex(state);
  try{await run(profile,state);}finally{if(state)await closeCodex();}
}
