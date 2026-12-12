import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm,stat} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {openaiCodexProvider} from '@earendil-works/pi-ai/providers/openai-codex';
import {openaiProvider} from '@earendil-works/pi-ai/providers/openai';
import {checkOpenAIKey,isolateModelEnvironment,runModel,choice,createSettingsModels,modelStore,modelView,providerSpeed,recordedStrategyModel,resolveResearchProfiles} from '../src/model-settings.ts';
import {settingsStore} from '../src/settings.ts';

test('model settings survive a restart and secret storage remains private',async()=>{
  const dir=await mkdtemp(join(tmpdir(),'az-model-'));
  try{
    const first=modelStore(settingsStore(dir));
    const model=openaiProvider().getModels().find(x=>x.id==='gpt-5.4')!;
    const defaultChoice=choice({model:model.id,thinking:'off',speed:'priority'},[modelView(model)]);
    await Promise.all([
      first.credentials.modify('openai',async()=>({type:'api_key',key:'unit-test-only-key'})),
      first.save(defaultChoice),
    ]);
    const fresh=modelStore(settingsStore(dir));
    assert.equal((await stat(join(dir,'settings.json'))).mode&0o777,0o600);
    assert.deepEqual(await fresh.defaults(),defaultChoice);
    assert.deepEqual(await fresh.credentials.list(),[{providerId:'openai',type:'api_key'}]);
    const models=createSettingsModels(fresh.credentials);
    assert.equal((await models.getAuth('openai'))?.auth.apiKey,'unit-test-only-key');
    await fresh.credentials.delete('openai');
    assert.equal(await fresh.credentials.read('openai'),undefined);
    assert.deepEqual(await fresh.defaults(),defaultChoice);
  }finally{await rm(dir,{recursive:true,force:true});}
});

test('each research profile inherits the run choice until explicitly saved',async()=>{
  const dir=await mkdtemp(join(tmpdir(),'az-profiles-'));
  try{
    const store=settingsStore(dir),prefs=modelStore(store);
    const models=openaiCodexProvider().getModels().map(modelView);
    const defaults=choice({provider:'openai-codex',model:'gpt-5.6-luna',thinking:'low'},models);
    const coder=choice({provider:'openai-codex',model:'gpt-6.2-sol',thinking:'high',speed:'ultrafast'},models);
    const reviewer={...defaults,speed:'priority' as const};
    const inherited={lead:defaults,research:defaults,coder:defaults,reviewer:defaults};
    assert.deepEqual(resolveResearchProfiles(defaults,undefined,models),inherited);
    await Promise.all([prefs.save(defaults),prefs.saveProfile('coder',coder),prefs.saveProfile('reviewer',reviewer)]);
    const saved=(await settingsStore(dir).read()).model;
    assert.deepEqual(saved.profiles,{coder,reviewer});
    assert.deepEqual(resolveResearchProfiles(defaults,saved.profiles,models),{...inherited,coder,reviewer});
    assert.throws(()=>resolveResearchProfiles(defaults,saved.profiles,models.filter(m=>m.id!==coder.model)),/MODEL_UNKNOWN/);
    await prefs.saveProfile('coder',null);
    assert.deepEqual((await store.read()).model,{defaults,profiles:{reviewer}});
    await assert.rejects(prefs.saveProfile('unknown' as any,null),/BAD_REQUEST/);
  }finally{await rm(dir,{recursive:true,force:true});}
});

test('only saved credentials reach model requests and disconnecting OpenAI keeps ChatGPT available',async()=>{
  const dir=await mkdtemp(join(tmpdir(),'az-model-auth-'));
  const hostEnv=process.env;
  process.env={...hostEnv,OPENAI_API_KEY:'ambient-key',OPENAI_CUSTOM_HEADERS:'Authorization: Bearer ambient-header',
    OPENAI_OTHER:'unrelated',OPENAI_ORG_ID:'ambient-org',OPENAI_PROJECT_ID:'ambient-project'};
  try{
    isolateModelEnvironment();
    assert.equal(process.env.OPENAI_OTHER,'unrelated');
    const {credentials}=modelStore(settingsStore(dir));
    const models=createSettingsModels(credentials);
    await credentials.modify('openai',async()=>({type:'api_key',key:'sk-saved-key'}));
    await credentials.modify('openai-codex',async()=>({type:'oauth',access:'saved-session',refresh:'refresh',expires:Date.now()+3_600_000}));
    const model=models.getModel('openai','gpt-5.4')!;
    let sent:Headers|undefined;
    await models.completeSimple(model,{messages:[]},{fetch:async(input,init)=>{
      sent=new Request(input,init).headers;
      return new Response(null,{status:401});
    }});
    assert.ok(sent);
    assert.equal(sent.get('authorization'),'Bearer sk-saved-key');
    assert.equal(sent.get('openai-organization'),null);
    assert.equal(sent.get('openai-project'),null);
    await models.logout('openai');
    assert.equal(await models.checkAuth('openai'),undefined);
    assert.equal(await models.getAuth('openai'),undefined);
    assert.deepEqual(await models.getAvailable('openai'),[]);
    assert.equal((await models.getAuth('openai-codex'))?.auth.apiKey,'saved-session');
    const message=await models.completeSimple(model,{messages:[]},{fetch:async()=>assert.fail('Unexpected request')});
    assert.match(message.errorMessage??'',/not configured: openai/);
  }finally{
    process.env=hostEnv;
    await rm(dir,{recursive:true,force:true});
  }
});

test('model choices reject unsupported intensity and map only supported service tier',()=>{
  const provider=openaiProvider();
  const model=provider.getModels().find(m=>!m.reasoning&&m.api==='openai-responses')!;
  const view=modelView(model);
  assert.throws(()=>choice({model:model.id,thinking:'high'},[view]),/THINKING_UNSUPPORTED/);
  assert.throws(()=>choice({model:model.id,speed:'ultra-fast'},[view]),/SPEED_UNSUPPORTED/);
  const known=provider.getModels().find(x=>x.id==='gpt-5.4')!;
  const unknown={...model,id:'unlisted-model'};
  assert.throws(()=>choice({model:unknown.id,speed:'priority'},[modelView(unknown)]),/SPEED_UNSUPPORTED/);
  const payload={model:known.id,max_output_tokens:4096};
  assert.deepEqual(providerSpeed(payload,known,'priority'),{...payload,service_tier:'priority'});
  assert.equal(providerSpeed(payload,unknown,'priority'),payload);
  assert.equal(providerSpeed(payload,model,null),payload);
  assert.equal(providerSpeed(payload,{provider:'other',api:'responses'},'priority'),payload);
});

test('ChatGPT and API speed choices match the service tier sent for each model',()=>{
  const providers=[openaiCodexProvider(),openaiProvider()];
  const options=providers.flatMap(provider=>provider.getModels().map(modelView));
  for(const provider of providers){
    const ultra=provider.getModels().find(m=>m.id==='gpt-6.2-sol')!;
    const fast=provider.getModels().find(m=>m.id==='gpt-5.6-luna')!;
    assert.deepEqual(modelView(ultra).speed,['default','priority','ultrafast']);
    assert.deepEqual(modelView(fast).speed,['default','priority']);
    for(const model of [ultra,fast]){
      for(const speed of modelView(model).speed){
        const selected=choice({provider:model.provider,model:model.id,thinking:'low',speed},options);
        assert.equal(selected.provider,model.provider);
        assert.deepEqual(providerSpeed({},model,selected.speed),{service_tier:speed});
      }
    }
    assert.throws(()=>choice({provider:fast.provider,model:fast.id,speed:'ultrafast'},options),/SPEED_UNSUPPORTED/);
  }
  assert.throws(()=>choice({model:'gpt-5.6-luna'},options),/MODEL_PROVIDER_REQUIRED/);
});

test('strategy builds preserve the research provider, reasoning and explicit service tier',()=>{
  const codex=openaiCodexProvider().getModels()[0];
  const traditional=openaiProvider().getModels()[0];
  const options=[modelView(codex),modelView(traditional)];
  const thinking=getNonOff(options[0].thinking);
  const run={provider:'openai-codex',model:codex.id,thinking,speed:'default'};
  assert.deepEqual(recordedStrategyModel(run,options),run);
  assert.throws(()=>recordedStrategyModel(run,options.slice(1)),/MODEL_UNKNOWN/);
  assert.deepEqual(recordedStrategyModel({provider:'openai',model:traditional.id},options),{provider:'openai',model:traditional.id,thinking:options[1].thinking[0],speed:null});
});
function getNonOff(values:readonly string[]){
  return values.find(x=>x!=='off')??'off';
}

test('an explicit model uses its own defaults instead of the previous tier and reasoning',()=>{
  const models=openaiProvider().getModels().map(modelView);
  const base=choice({model:'gpt-6.2-sol',speed:'ultrafast',thinking:'high'},models);
  const next=models.find(m=>m.thinking.length===1)!;
  assert.deepEqual(runModel({model:next.id},base,models),{model:next.id,provider:'openai',thinking:next.thinking[0],speed:null});
  assert.deepEqual(runModel({speed:null},base,models),{...base,speed:null});
  assert.deepEqual(runModel({},base,models),base);
});

test('model discovery distinguishes authentication, unavailable scope and service errors',async t=>{
  let status=401;
  t.mock.method(globalThis,'fetch',async()=>new Response(null,{status}));
  for(const [code,error] of [[401,'MODEL_KEY_INVALID'],[403,'MODEL_LIST_FORBIDDEN'],[500,'MODEL_CONNECTION_FAILED']] as const){
    status=code;
    await assert.rejects(checkOpenAIKey('unit-test-key-no-network'),{message:error});
  }
});
