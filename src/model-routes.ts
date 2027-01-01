import {randomUUID} from 'node:crypto';
import {z} from 'zod';
import type {Tx} from './store.ts';
import type {Request} from './model-log.ts';
import {client} from './codex/client.ts';
import {directTransport,validateDirectProvider,type DirectProvider} from './direct-provider.ts';
import {checkOpenAIKey,choice,defaultDirectBaseUrl,directModelView,validDirectModelId,inheritedProfiles,modelStore,modelView,researchProfileNames,routingSettings,
  type CatalogModel,type Connection,type ModelState,type ModelView} from './model-settings.ts';
import type {settingsStore} from './settings.ts';

const profile=z.enum(researchProfileNames);
const startupError=(e:unknown)=>e instanceof Error&&['SANDBOX_UNAVAILABLE','CODEX_BINARY_UNAVAILABLE'].includes(e.message);
const connectionId=z.custom<Connection>(c=>typeof c==='string'&&/^(?:chatgpt|api-key|provider:[a-zA-Z0-9_-]{1,64})$/.test(c));
const selection={connection:connectionId,model:z.string().min(1),
  effort:z.string().optional(),serviceTier:z.string().nullable().optional()};
const action=z.discriminatedUnion('action',[
  z.strictObject({action:z.literal('connect-api-key'),key:z.string()}),
  z.strictObject({action:z.enum(['disconnect-api-key','start-chatgpt-login','cancel-chatgpt-login','disconnect-chatgpt'])}),
  z.strictObject({action:z.literal('set-default'),...selection}),
  z.strictObject({action:z.literal('set-profile'),profile,...selection}),
  z.strictObject({action:z.literal('clear-profile'),profile}),
  z.strictObject({action:z.literal('save-provider'),id:z.string().regex(/^[a-zA-Z0-9_-]{1,64}$/),name:z.string().trim().min(1).max(120),
    baseUrl:z.string().max(2048).optional(),apiKey:z.string().max(4096).optional(),protocol:z.enum(['responses','chat-completions']),
    models:z.array(z.string().max(200)).max(100).optional(),
    structuredOutput:z.enum(['json-schema','json-object','prompt']).optional(),fallbackModel:z.string().max(200).optional(),
    fallbackEffort:z.enum(['none','low','medium','high','xhigh','max','ultra','persistent']).optional()}),
  z.strictObject({action:z.literal('delete-provider'),id:z.string().regex(/^[a-zA-Z0-9_-]{1,64}$/)}),
  z.strictObject({action:z.literal('set-routing'),enabled:z.boolean(),order:z.array(connectionId).min(1).max(102),
    fiveHourThreshold:z.int().min(1).max(100),weeklyThreshold:z.int().min(1).max(100)}),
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
const directClients=new Map<Connection,{provider:DirectProvider;transport:ReturnType<typeof directTransport>}>();
function loadProviders(state:ModelState){
  const next=new Map<Connection,DirectProvider>((state.providers??[]).map(p=>[`provider:${p.id}`,p]));
  for(const c of directClients.keys())if(!next.has(c))directClients.delete(c);
  for(const [connection,provider] of next){
    const old=directClients.get(connection);
    if(!old||JSON.stringify(old.provider)!==JSON.stringify(provider))
      directClients.set(connection,{provider,transport:directTransport(provider)});
  }
}
export async function connectModel(connection:Connection){
  if(connection==='chatgpt'||connection==='api-key')return client(connection);
  const current=directClients.get(connection);
  if(!current)throw Error('MODEL_CREDENTIAL');
  return current.transport;
}
export type QuotaWindow={id:string;name:string;used:number;minutes:number|null;resetsAt:number|null};
let quotaRead:()=>Promise<QuotaWindow[]>=async()=>[];
export function readRoutingQuota(){return quotaRead();}

export function authorizedRef(tx:Tx,{ownerType,ownerId,model}:Request){
  const current=references[model.connection];
  if(!current)return undefined;
  const allowed=tx.db.prepare('SELECT auth_ref FROM model_authorizations WHERE owner_type=? AND owner_id=? AND connection=?')
    .get(ownerType,ownerId,model.connection);
  return (allowed?.auth_ref??model.authRef)===current?current:undefined;
}
export function authReady(tx:Tx,request:Request){return !!authorizedRef(tx,request);}
export function allowReauth(tx:Tx,{ownerType,ownerId,model}:Request){
  const current=references[model.connection];
  if(!current)throw Error('MODEL_CREDENTIAL');
  tx.db.prepare('INSERT OR REPLACE INTO model_authorizations(owner_type,owner_id,connection,auth_ref) VALUES(?,?,?,?)')
    .run(ownerType,ownerId,model.connection,current);
}

export function modelRoutes(store:ReturnType<typeof settingsStore>,initial:ModelState={},connect:(c:Connection)=>Promise<AccountClient>=client){
  const prefs=modelStore(store);
  references={...initial.references};
  loadProviders(initial);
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
    if(connection.startsWith('provider:'))return directClients.has(connection);
    try{
      const rpc=await connect(connection);
      const {account}=await rpc.request<{account:{type:string}|null}>('account/read',{refreshToken:false});
      return account?.type===(connection==='chatgpt'?'chatgpt':'apiKey');
    }catch(error){
      if(startupError(error))throw error;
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
  quotaRead=quota;
  async function status(){
    let error:string|undefined;
    const unavailable=(failure:Error)=>{error=failure.message;return false;};
    const [chatgpt,apiKey]=await Promise.all([checkAuth('chatgpt').catch(unavailable),checkAuth('api-key').catch(unavailable)]);
    const connections:Partial<Record<Connection,boolean>>={chatgpt,'api-key':apiKey};
    for(const c of directClients.keys())connections[c]=!!references[c];
    return {connections,error};
  }
  async function availableModels(known?:Awaited<ReturnType<typeof status>>){
    const {connections,error}=known??await status();
    const catalogs=await Promise.all((['chatgpt','api-key'] as const).map(async connection=>{
      if(!connections[connection])return [];
      try{return await listModels(connection,await connect(connection));}
      catch{return [];}
    }));
    const models=catalogs.flat();
    const {model}=await store.read();
    const saved=[model.defaults,...Object.values(model.profiles??{})];
    for(const [connection,{provider}] of directClients)if(connections[connection]){
      // An optional legacy list and configured choices are suggestions, not a restriction.
      const ids=[...(provider.models??[]),provider.fallbackModel,...saved.filter(m=>m?.connection===connection).map(m=>m?.model)];
      for(const id of new Set(ids.filter(validDirectModelId)))models.push(directModelView(connection,id));
    }
    if(!known&&error&&!models.length&&!Object.entries(connections).some(([connection,connected])=>connection.startsWith('provider:')&&connected))throw Error(error);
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
      case 'set-default':return prefs.save(choice(data,await availableModels(),(await store.read()).model));
      case 'set-profile':return prefs.saveProfile(data.profile,choice(data,await availableModels(),(await store.read()).model));
      case 'clear-profile':return prefs.saveProfile(data.profile,null);
      case 'set-routing':{
        return store.edit(({model})=>{
          const known=routingSettings({...model,routing:undefined}).order;
          if(new Set(data.order).size!==data.order.length||data.order.some(c=>!known.includes(c)))
            throw Error('BAD_REQUEST');
          model.routing={enabled:data.enabled,order:data.order,fiveHourThreshold:data.fiveHourThreshold,weeklyThreshold:data.weeklyThreshold};
        });
      }
      case 'save-provider':{
        const {action:_,...input}=data;
        const next=await store.edit(({model})=>{
          const old=model.providers?.find(p=>p.id===input.id);
          const {apiKey,...fields}=input;
          const provider=validateDirectProvider({...fields,baseUrl:fields.baseUrl??old?.baseUrl??defaultDirectBaseUrl,
            models:fields.models??old?.models,apiKey:apiKey||old?.apiKey||''});
          if(old&&!apiKey&&provider.baseUrl!==old.baseUrl)throw Error('DIRECT_PROVIDER_KEY_REQUIRED');
          const connection=`provider:${provider.id}` as const;
          const identity=({name,models,fallbackModel,fallbackEffort,...p}:DirectProvider)=>p;
          const changed=!old||JSON.stringify(identity(old))!==JSON.stringify(identity(provider));
          const priorRouting=routingSettings(model);
          model.providers=[...(model.providers??[]).filter(p=>p.id!==provider.id),provider];
          model.routing=priorRouting;
          if(changed)(model.references??={})[connection]=randomUUID();
          model.routing=routingSettings(model);
          return model;
        });
        references={...next.references};loadProviders(next);return;
      }
      case 'delete-provider':{
        const next=await store.edit(({model})=>{
          const connection=`provider:${data.id}` as const;
          model.providers=(model.providers??[]).filter(p=>p.id!==data.id);
          delete model.references?.[connection];
          model.routing=routingSettings(model);
          return model;
        });
        references={...next.references};loadProviders(next);return;
      }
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
      if(startupError(error))throw error;
      throw Error('MODEL_CONNECTION_FAILED');
    }
  }
  async function settings(model:ModelState){
    const accounts=await status(),models=await availableModels(accounts);
    return {connected:!!accounts.connections['api-key'],chatGPTConnected:!!accounts.connections.chatgpt,chatGPT:device,error:accounts.error,
      providers:(model.providers??[]).map(({apiKey,...p})=>p),routing:routingSettings(model),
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
