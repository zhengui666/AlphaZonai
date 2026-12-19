import {randomUUID} from 'node:crypto';
import {z} from 'zod';
import type {Tx} from './store.ts';
import type {Request} from './model-log.ts';
import {client} from './codex/client.ts';
import {checkOpenAIKey,choice,inheritedProfiles,modelStore,modelView,researchProfileNames,
  type CatalogModel,type Connection,type ModelState,type ModelView} from './model-settings.ts';
import type {settingsStore} from './settings.ts';

const profile=z.enum(researchProfileNames);
const selection={connection:z.enum(['chatgpt','api-key']),model:z.string().min(1),
  effort:z.string().optional(),serviceTier:z.string().nullable().optional()};
const action=z.discriminatedUnion('action',[
  z.strictObject({action:z.literal('connect-api-key'),key:z.string()}),
  z.strictObject({action:z.enum(['disconnect-api-key','start-chatgpt-login','cancel-chatgpt-login','disconnect-chatgpt'])}),
  z.strictObject({action:z.literal('set-default'),...selection}),
  z.strictObject({action:z.literal('set-profile'),profile,...selection}),
  z.strictObject({action:z.literal('clear-profile'),profile}),
]);

type AccountClient=Pick<Awaited<ReturnType<typeof client>>,'request'|'on'|'pages'>;
type DeviceLogin={type:'chatgptDeviceCode';loginId:string;verificationUrl:string;userCode:string};
type DeviceView={status:'idle'|'waiting'|'connected'|'failed';url?:string;code?:string;expiresAt?:number};

async function listModels(connection:Connection,rpc:AccountClient){
  const models:ModelView[]=[];
  for await(const model of rpc.pages<CatalogModel>('model/list'))models.push(modelView(connection,model));
  return models;
}

// A re-login may select another billable account. A retry authorizes that change only for its owner.
let references:NonNullable<ModelState['references']>={};
export function authReady(tx:Tx,{ownerType,ownerId,model}:Request){
  const current=references[model.connection];
  if(!current)return false;
  const allowed=tx.db.prepare('SELECT auth_ref FROM model_authorizations WHERE owner_type=? AND owner_id=? AND connection=?')
    .get(ownerType,ownerId,model.connection);
  return (allowed?.auth_ref??model.authRef)===current;
}
export function allowReauth(tx:Tx,{ownerType,ownerId,model}:Request){
  const current=references[model.connection];
  if(!current)throw Error('MODEL_CREDENTIAL');
  tx.db.prepare('INSERT OR REPLACE INTO model_authorizations(owner_type,owner_id,connection,auth_ref) VALUES(?,?,?,?)')
    .run(ownerType,ownerId,model.connection,current);
}

export function modelRoutes(store:ReturnType<typeof settingsStore>,initial:ModelState={},connect:(c:Connection)=>Promise<AccountClient>=client){
  const prefs=modelStore(store);
  references={...initial.references};
  async function rotate(connection:Connection,login:boolean){
    const next=await store.edit(({model})=>{
      if(login)(model.references??={})[connection]=randomUUID();
      else delete model.references?.[connection];
      return model.references??{};
    });
    references=next;
  }
  async function checkAuth(connection:Connection){
    if(!references[connection])return false;
    try{
      const rpc=await connect(connection);
      const {account}=await rpc.request<{account:{type:string}|null}>('account/read',{refreshToken:false});
      return account?.type===(connection==='chatgpt'?'chatgpt':'apiKey');
    }catch(error){
      if(error instanceof Error&&error.message==='SANDBOX_UNAVAILABLE')throw error;
      return false;
    }
  }
  async function quota(){
    if(!references.chatgpt)return [];
    type Window={usedPercent:number;windowDurationMins:number|null;resetsAt:number|null};
    type Bucket={limitName?:string|null;primary:Window|null;secondary:Window|null};
    const rpc=await connect('chatgpt');
    const {rateLimits,rateLimitsByLimitId}=await rpc.request<{
      rateLimits:Bucket;rateLimitsByLimitId:Record<string,Bucket>|null;
    }>('account/rateLimits/read');
    const buckets=rateLimitsByLimitId&&Object.keys(rateLimitsByLimitId).length?rateLimitsByLimitId:{codex:rateLimits};
    return Object.entries(buckets).flatMap(([id,bucket])=>
      [bucket.primary,bucket.secondary].flatMap((w,index)=>w?[{
        id:id+'/'+index,name:bucket.limitName||id,used:w.usedPercent,minutes:w.windowDurationMins,resetsAt:w.resetsAt
      }]:[]));
  }
  async function status(){
    let error:string|undefined;
    const unavailable=()=>{error='SANDBOX_UNAVAILABLE';return false;};
    const [chatgpt,apiKey]=await Promise.all([checkAuth('chatgpt').catch(unavailable),checkAuth('api-key').catch(unavailable)]);
    return {connections:{chatgpt,'api-key':apiKey},error};
  }
  async function availableModels(known?:Awaited<ReturnType<typeof status>>){
    const {connections,error}=known??await status();
    const catalogs=await Promise.all((['chatgpt','api-key'] as const).map(async connection=>{
      if(!connections[connection])return [];
      try{return await listModels(connection,await connect(connection));}
      catch{return [];}
    }));
    const models=catalogs.flat();
    if(!known&&error&&!models.length)throw Error(error);
    return models;
  }

  let device:DeviceView={status:'idle'};
  let pending:{id:string;dispose:()=>void}|undefined;
  function finish(next:DeviceView['status']){
    pending?.dispose();
    pending=undefined;
    device={status:next};
  }
  async function cancel(){
    if(!pending)return;
    const loginId=pending.id;
    finish('idle');
    await (await connect('chatgpt')).request('account/login/cancel',{loginId});
  }
  async function start(){
    if(pending||await checkAuth('chatgpt'))return;
    const rpc=await connect('chatgpt');
    await rotate('chatgpt',true);
    const login=await rpc.request<DeviceLogin>('account/login/start',{type:'chatgptDeviceCode'});
    const url=new URL(login.verificationUrl);
    if(login.type!=='chatgptDeviceCode'||url.origin!=='https://auth.openai.com')throw Error('MODEL_CONNECTION_FAILED');
    const timeout=15*60_000;
    device={status:'waiting',url:url.href,code:login.userCode,expiresAt:Date.now()+timeout};
    const timer=setTimeout(()=>finish('failed'),timeout).unref();
    const off=rpc.on('account/login/completed',async({loginId,success})=>{
      if(loginId!==login.loginId)return;
      const connected=success&&await checkAuth('chatgpt').catch(()=>false);
      if(pending?.id===loginId)finish(connected?'connected':'failed');
    });
    const closed=rpc.on('closed',()=>finish('failed'));
    pending={id:login.loginId,dispose(){off();closed();clearTimeout(timer);}};
  }
  async function update(raw:unknown){
    const {data}=action.safeParse(raw);
    if(!data)throw Error('BAD_REQUEST');
    switch(data.action){
      case 'set-default':return prefs.save(choice(data,await availableModels()));
      case 'set-profile':return prefs.saveProfile(data.profile,choice(data,await availableModels()));
      case 'clear-profile':return prefs.saveProfile(data.profile,null);
    }
    const apiKey=data.action==='connect-api-key'?await checkOpenAIKey(data.key):undefined;
    try{
      switch(data.action){
        case 'connect-api-key':
          await rotate('api-key',true);
          await (await connect('api-key')).request('account/login/start',{type:'apiKey',apiKey});
          if(!await checkAuth('api-key'))throw Error('MODEL_CONNECTION_FAILED');
          break;
        case 'disconnect-api-key':
          await (await connect('api-key')).request('account/logout');
          await rotate('api-key',false);
          break;
        case 'start-chatgpt-login':await start();break;
        case 'cancel-chatgpt-login':await cancel();break;
        case 'disconnect-chatgpt':
          await cancel();
          await (await connect('chatgpt')).request('account/logout');
          await rotate('chatgpt',false);
          finish('idle');
      }
    }catch(error){
      if(error instanceof Error&&error.message==='SANDBOX_UNAVAILABLE')throw error;
      throw Error('MODEL_CONNECTION_FAILED');
    }
  }
  async function settings(model:ModelState){
    const accounts=await status(),models=await availableModels(accounts);
    return {connected:accounts.connections['api-key'],chatGPTConnected:accounts.connections.chatgpt,chatGPT:device,error:accounts.error,
      defaults:model.defaults??null,profiles:model.profiles??{},inherited:inheritedProfiles(model.defaults,models),models};
  }
  let updates=Promise.resolve();
  function apply(raw:unknown){
    const next=updates.then(()=>update(raw));
    updates=next.catch(()=>{});
    return next;
  }
  return {availableModels,checkAuth,status,settings,apply,quota};
}
