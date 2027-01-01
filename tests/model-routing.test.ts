import test from 'node:test';
import assert from 'node:assert/strict';
import {Store} from '../src/store.ts';
import {routeChoice,routingSettings,type ModelChoice,type ModelState,type ModelView} from '../src/model-settings.ts';
import {quotaDeadline} from '../src/model-routing.ts';
import {reserveCall,showCall,modelUsage,pendingDispatch} from '../src/model-log.ts';
import {performTurn} from '../src/model-turn.ts';
import {TurnError} from '../src/codex/client.ts';

const model=(connection:ModelChoice['connection'],id='shared',effort='high'):ModelChoice=>({connection,model:id,effort,serviceTier:null});
const view=(connection:ModelChoice['connection'],id='shared'):ModelView=>({connection,id,name:id,efforts:['none','high'],defaultEffort:'high',serviceTiers:[],defaultServiceTier:null});
const catalog=[view('chatgpt'),view('api-key'),view('provider:third','custom')];
const state:ModelState={references:{chatgpt:'a','api-key':'b','provider:third':'c'},
  providers:[{id:'third',name:'Third',baseUrl:'https://example.com/v1',apiKey:'synthetic',models:['custom'],
    protocol:'responses',fallbackModel:'custom',fallbackEffort:'none'}]};
test('disabled routing preserves the role; enabled priority uses only compatible or explicitly mapped models',()=>{
  assert.equal(routingSettings(state).enabled,false);
  assert.equal(routeChoice(model('chatgpt'),state,catalog).connection,'chatgpt');
  const configured={...state,routing:{...routingSettings(state),enabled:true,order:['provider:third','api-key','chatgpt'] as const}};
  const selected=routeChoice(model('chatgpt'),{...configured,routing:{...configured.routing,order:[...configured.routing.order]}},catalog);
  assert.equal(selected.connection,'provider:third');assert.equal(selected.model,'custom');assert.equal(selected.effort,'none');
  assert.deepEqual(selected.fallbacks?.map(x=>[x.connection,x.model,x.authRef]),[['api-key','shared','b'],['chatgpt','shared','a']]);
});
test('CC Switch quota thresholds distinguish 5h and weekly, unknown and expired reset',()=>{
  const now=1_800_000_000_000,reset=now/1000+300;
  const w=(id:string,used:number,minutes:number,resetsAt:number|null=reset)=>({id,name:id,used,minutes,resetsAt});
  const limits={fiveHourThreshold:95,weeklyThreshold:98};
  assert.equal(quotaDeadline([w('codex/0',94,300),w('codex/1',97,10080)],'shared',limits,now),0);
  assert.equal(quotaDeadline([w('codex/0',95,300)],'shared',limits,now),reset*1000);
  assert.equal(quotaDeadline([w('codex/1',98,10080)],'shared',limits,now),reset*1000);
  assert.equal(quotaDeadline([w('codex/0',100,300,now/1000)],'shared',limits,now),0);
  assert.equal(quotaDeadline([w('codex/0',100,300),w('shared/0',1,300)],'shared',limits,now),0);
});
const usage={totalTokens:5,inputTokens:3,outputTokens:2,cachedInputTokens:0,cacheWriteInputTokens:0,reasoningOutputTokens:0};
async function runRoute(unknown=false){
  const db=new Store(':memory:');
  try{
    const calls:string[]=[];
    const selected={...model('api-key'),fallbacks:[model('provider:third','custom','none')],routing:{fiveHourThreshold:95,weeklyThreshold:98}};
    const request={taskId:'job',ownerType:'translation' as const,ownerId:'owner',requestKey:'translate',sessionKey:'session',purpose:'translation' as const,
      model:selected,instructions:'Translate',prompt:'full prompt',continuation:['incremental'],tools:[]};
    const call=await db.commit(tx=>reserveCall(tx,request));
    const api={transaction:fn=>db.commit(fn),signal:new AbortController().signal,now:Date.now,
      suspend:()=>{throw Error('unexpected suspend');}} as any;
    const connect=async(connection:ModelChoice['connection'])=>({
      async createThread(){calls.push(connection);return connection;},async forkThread(){throw Error('no rollout found');},
      async resumeThread(){throw Error('no rollout found');},async unsubscribe(){},
      async reconcile(){throw Error('outcome unknown');},
      async execute(r){
        assert.equal(r.prompt,'full prompt');await r.onTurn(connection+'-turn');
        if(connection==='api-key'){
          if(unknown)throw Error('connection dropped');
          const failure=new TurnError('usageLimitExceeded','Quota exhausted');failure.usage=usage;throw failure;
        }
        return {turnId:'third-turn',text:'{}',usage,retryCount:0};
      }
    });
    if(unknown){
      await assert.rejects(performTurn(connect,api,call,{schema:{},decode:x=>x}),/MODEL_OUTCOME_UNKNOWN/);
      assert.deepEqual(calls,['api-key']);
    }else{
      assert.equal(await performTurn(connect,api,call,{schema:{},decode:x=>x}),'{}');
      assert.deepEqual(calls,['api-key','provider:third']);
      const result=await db.commit(tx=>showCall(tx,call.id));
      assert.equal(result?.status,'completed');assert.equal(result?.connection,'provider:third');
      assert.deepEqual(result?.attempts.map(a=>[a.connection,a.model,a.status]),[['api-key','shared','failed'],['provider:third','custom','succeeded']]);
      const tally=await db.commit(modelUsage);
      assert.equal(tally.models['api-key/shared'].totalTokens,5);
      assert.equal(tally.models['provider:third/custom'].totalTokens,5);
      assert.equal(await db.commit(tx=>pendingDispatch(tx,call.id)),undefined);
    }
  }finally{await db.close();}
}
test('definitive quota rejection transfers once and attributes both accounts',()=>runRoute());
test('unknown response never transfers an outstanding attempt',()=>runRoute(true));

import {mkdtemp,rm} from 'node:fs/promises';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {settingsStore} from '../src/settings.ts';
import {modelRoutes,authReady} from '../src/model-routes.ts';
test('third-party configuration hides keys, requires a new key for changed endpoint and does not opt into failover automatically',async t=>{
  const dir=await mkdtemp(join(tmpdir(),'az-provider-config-'));
  t.after(()=>rm(dir,{recursive:true,force:true}));
  const store=settingsStore(dir),db=new Store(':memory:');
  t.after(()=>db.close());
  const routes=modelRoutes(store,{},async()=>{throw Error('No native connection configured')});
  const action={action:'save-provider',id:'third',name:'Third',baseUrl:'https://one.example/v1',apiKey:'synthetic-key',
    protocol:'responses',structuredOutput:'prompt',fallbackModel:'custom',fallbackEffort:'none'};
  await routes.apply(action);
  const config=(await store.read()).model;
  const view=await routes.settings(config);
  assert.doesNotMatch(JSON.stringify(view),/synthetic-key/);
  assert.deepEqual(view.routing.order,['chatgpt','api-key']);
  assert.equal(view.routing.enabled,false);
  assert.equal(view.models[0].connection,'provider:third');
  await assert.rejects(routes.apply({...action,apiKey:undefined,baseUrl:'https://other.example/v1'}),/DIRECT_PROVIDER_KEY_REQUIRED/);
  await routes.apply({action:'set-routing',enabled:true,order:['chatgpt','provider:third'],fiveHourThreshold:95,weeklyThreshold:98});
  const selected=routeChoice(model('chatgpt'),(await store.read()).model,await routes.availableModels());
  assert.equal(selected.connection,'provider:third');
  const req={ownerType:'study',ownerId:'frozen',model:selected} as any;
  assert.equal(await db.commit(tx=>authReady(tx,req)),true);
  await routes.apply({...action,name:'Renamed',apiKey:undefined});
  assert.equal(await db.commit(tx=>authReady(tx,req)),true);
  await routes.apply({...action,baseUrl:'https://other.example/v1',apiKey:'replacement-key'});
  assert.equal(await db.commit(tx=>authReady(tx,req)),false);
  await routes.apply({action:'delete-provider',id:'third'});
  assert.deepEqual((await routes.settings((await store.read()).model)).routing.order,['chatgpt']);
});


test('providers save without a model list; model IDs remain free-form and base URL defaults to official OpenAI',async t=>{
  const dir=await mkdtemp(join(tmpdir(),'az-provider-open-model-'));t.after(()=>rm(dir,{recursive:true,force:true}));
  const store=settingsStore(dir),routes=modelRoutes(store,{},async()=>{throw Error('No native connection')});
  await routes.apply({action:'save-provider',id:'open',name:'Open',protocol:'responses',apiKey:'fixture-no-spend'});
  const first=(await store.read()).model;
  assert.equal(first.providers?.[0].baseUrl,'https://api.openai.com/v1');
  assert.equal(first.providers?.[0].models,undefined);
  assert.deepEqual(await routes.availableModels(),[]);
  await routes.apply({action:'set-default',connection:'provider:open',model:'custom/research:2027',effort:'none',serviceTier:null});
  await routes.apply({action:'set-profile',profile:'coder',connection:'provider:open',model:'another:arbitrary',effort:'high'});
  const saved=(await store.read()).model;
  assert.equal(saved.defaults?.model,'custom/research:2027');
  assert.equal(saved.profiles?.coder?.model,'another:arbitrary');
  const catalogue=await routes.availableModels();
  assert.equal(routeChoice(saved.defaults!,saved,catalogue).model,'custom/research:2027');
  assert.equal(routeChoice(saved.profiles!.coder!,saved,catalogue).model,'another:arbitrary');
  assert.deepEqual(catalogue.map(x=>x.id).sort(),['another:arbitrary','custom/research:2027']);
  await assert.rejects(routes.apply({action:'set-default',connection:'provider:unknown',model:'anything'}),/MODEL_UNKNOWN/);
  const enabled={...saved,routing:{...routingSettings(saved),enabled:true,order:['provider:open'] as const}};
  const cfg={...enabled,routing:{...enabled.routing,order:[...enabled.routing.order]}};
  assert.equal(routeChoice(model('chatgpt','unknown-native-model'),cfg,[]).model,'unknown-native-model');
  assert.equal(routeChoice({...model('chatgpt','native-fast'),serviceTier:'priority'},cfg,[]).serviceTier,null);
});
