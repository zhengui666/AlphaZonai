import test from 'node:test';
import assert from 'node:assert/strict';
import {EventEmitter} from 'node:events';
import {mkdtemp,readFile,rm,stat} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {setImmediate} from 'node:timers/promises';
import {Client} from '../src/codex/client.ts';
import {settingsStore} from '../src/settings.ts';
import {bindAccount,checkOpenAIKey,choice,modelView,recordedStrategyModel,resolveResearchProfiles,runModel} from '../src/model-settings.ts';
import {allowReauth,authReady,modelRoutes} from '../src/model-routes.ts';
import {Store} from '../src/store.ts';

const catalog={model:'shared',displayName:'Shared',defaultReasoningEffort:'medium',
  supportedReasoningEfforts:[{reasoningEffort:'medium'},{reasoningEffort:'high'}],
  serviceTiers:[{id:'quick'}],defaultServiceTier:'quick'};
const models=[modelView('api-key',catalog),modelView('chatgpt',catalog)];
const api={connection:'api-key',model:'shared',effort:'medium',serviceTier:'quick'} as const;
const chat={...api,connection:'chatgpt',effort:'high',serviceTier:null} as const;

test('choices follow the catalog and preserve role and strategy connections',()=>{
  assert.throws(()=>choice({model:'shared'},models),/MODEL_CONNECTION_REQUIRED/);
  assert.throws(()=>choice({...api,effort:'invalid'},models),/EFFORT_UNSUPPORTED/);
  assert.throws(()=>choice({...api,serviceTier:'invalid'},models),/SERVICE_TIER_UNSUPPORTED/);
  assert.deepEqual(runModel({model:api.model,connection:api.connection},chat,models),api);
  assert.deepEqual(runModel({serviceTier:null},api,models),{...api,serviceTier:null});
  assert.throws(()=>runModel({model:api.model},chat,[models[0]]),/MODEL_CONNECTION_REQUIRED/);
  const state={references:{chatgpt:'saved'}};
  assert.deepEqual(resolveResearchProfiles(api,{lead:chat},models,state),{lead:{...chat,authRef:'saved'},research:api,coder:api,reviewer:api});
  assert.throws(()=>resolveResearchProfiles(api,{lead:chat},[models[0]],state),/MODEL_UNKNOWN/);
  assert.deepEqual(recordedStrategyModel(chat,models),chat);
  assert.throws(()=>recordedStrategyModel(chat,[models[0]]),/MODEL_UNKNOWN/);
});

test('catalog pages and device login are independent of API-key credentials',async t=>{
  const dir=await mkdtemp(join(tmpdir(),'az-model-'));
  t.after(()=>rm(dir,{recursive:true,force:true}));
  const store=settingsStore(dir),db=new Store(':memory:');
  t.after(()=>db.close());
  const events=new EventEmitter();
  const accounts=new Map();
  let loginId=0,canceled=0;
  const connect=async(connection:string)=>({
    on(name:string,fn:()=>void){events.on(name,fn);return ()=>events.off(name,fn);},
    pages:Client.prototype.pages,
    async request(method:string,params:any){
      switch(method){
        case 'account/read':return {account:accounts.get(connection)};
        case 'account/login/start':
          if(connection==='api-key'){
            assert.equal(params.type,'apiKey');
            accounts.set(connection,{type:'apiKey'});
            return {type:'apiKey'};
          }
          assert.equal(params.type,'chatgptDeviceCode');
          return {type:params.type,loginId:++loginId,verificationUrl:'https://auth.openai.com/codex/device',userCode:'device-code'};
        case 'account/login/cancel':canceled=params.loginId;return {};
        case 'account/logout':accounts.delete(connection);return {};
        case 'model/list':
          return {data:[params.cursor?{...catalog,model:'second'}:catalog],nextCursor:params.cursor?null:'next'};
        default:assert.fail(method);
      }
    }
  });
  t.mock.method(globalThis,'fetch',async()=>new Response(null,{status:200}));
  const routes=modelRoutes(store,{},connect);
  assert.deepEqual(await routes.availableModels(),[]);
  const login={action:'connect-api-key',key:'offline-secret-not-saved'};
  await routes.apply(login);
  const model=bindAccount(api,(await store.read()).model);
  const request={ownerType:'run',ownerId:'a',model};
  assert.ok(await db.commit(tx=>authReady(tx,request)));
  await routes.apply(login);
  assert.ok(!await db.commit(tx=>authReady(tx,request)));
  await db.commit(tx=>allowReauth(tx,request));
  assert.ok(await db.commit(tx=>authReady(tx,request)));
  assert.ok(!await db.commit(tx=>authReady(tx,{...request,ownerId:'b'})));
  await routes.apply({action:'start-chatgpt-login'});
  assert.equal((await routes.settings({})).chatGPT.code,'device-code');
  await routes.apply({action:'cancel-chatgpt-login'});
  assert.equal(canceled,1);
  await routes.apply({action:'start-chatgpt-login'});
  events.emit('account/login/completed',{loginId:1,success:true});
  assert.equal((await routes.settings({})).chatGPT.status,'waiting');
  accounts.set('chatgpt',{type:'chatgpt',email:'private@example.com'});
  events.emit('account/login/completed',{loginId,success:true});
  await setImmediate();
  const view=await routes.settings({});
  assert.equal(view.chatGPT.status,'connected');
  assert.doesNotMatch(JSON.stringify(view),/private@|device-code|offline-secret/);
  assert.deepEqual(view.models.map(m=>[m.connection,m.id]),[['chatgpt','shared'],['chatgpt','second'],['api-key','shared'],['api-key','second']]);
  await routes.apply({action:'set-default',...api});
  await routes.apply({action:'set-profile',profile:'coder',...chat});
  await assert.rejects(routes.apply({action:'set-profile',profile:'other',...chat}),/BAD_REQUEST/);
  await assert.rejects(routes.apply({action:'set-profile',profile:'lead',...api,serviceTier:'unknown'}),/SERVICE_TIER_UNSUPPORTED/);
  const saved=(await settingsStore(dir).read()).model;
  assert.deepEqual(saved.profiles,{coder:chat});
  assert.deepEqual(saved.defaults,api);
  const file=join(dir,'settings.json');
  assert.equal((await stat(file)).mode&0o777,0o600);
  assert.doesNotMatch(await readFile(file,'utf8'),/offline-secret|device-code|private@/);
  await routes.apply({action:'disconnect-api-key'});
  assert.equal(await db.commit(tx=>authReady(tx,request)),false);
  assert.deepEqual((await routes.status()).connections,{chatgpt:true,'api-key':false});
  await routes.apply({action:'clear-profile',profile:'coder'});
  assert.deepEqual((await store.read()).model.profiles,{});
  await routes.apply({action:'disconnect-chatgpt'});
  assert.deepEqual(await routes.availableModels(),[]);
});

test('sandbox startup failures keep settings readable and do not request a new credential',async()=>{
  const model={references:{chatgpt:'saved'}};
  const routes=modelRoutes(settingsStore('.'),model,async()=>{throw Error('SANDBOX_UNAVAILABLE');});
  assert.equal((await routes.status()).error,'SANDBOX_UNAVAILABLE');
  assert.equal((await routes.settings(model)).error,'SANDBOX_UNAVAILABLE');
  await assert.rejects(routes.availableModels(),/SANDBOX_UNAVAILABLE/);
  await assert.rejects(routes.checkAuth('chatgpt'),/SANDBOX_UNAVAILABLE/);
  assert.equal(await routes.checkAuth('api-key'),false);
});

test('key validation distinguishes invalid credentials, insufficient scope and outages',async t=>{
  let status=401;
  t.mock.method(globalThis,'fetch',async()=>new Response(null,{status}));
  for(const [code,error] of [[401,'MODEL_KEY_INVALID'],[403,'MODEL_LIST_FORBIDDEN'],[500,'MODEL_CONNECTION_FAILED']] as const){
    status=code;
    await assert.rejects(checkOpenAIKey('unit-test-key-no-network'),{message:error});
  }
});
