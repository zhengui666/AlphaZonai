import {createModels,getSupportedThinkingLevels,type Models} from '@earendil-works/pi-ai/models';
import {openaiProvider} from '@earendil-works/pi-ai/providers/openai';
import {openaiCodexProvider} from '@earendil-works/pi-ai/providers/openai-codex';
import type {Credential,CredentialStore,ModelThinkingLevel} from '@earendil-works/pi-ai';
import type {settingsStore} from './settings.ts';
import {observeResearchProvider} from './provider-timings.ts';

export type ServiceTier='default'|'priority'|'ultrafast';
export type ModelProvider='openai'|'openai-codex';
export type ModelChoice={provider:ModelProvider;model:string;thinking:ModelThinkingLevel;speed:ServiceTier|null};
export const researchProfileNames=['lead','research','coder','reviewer'] as const;
export type ResearchProfile=typeof researchProfileNames[number];
export type ResearchProfiles=Record<ResearchProfile,ModelChoice>;
export type ModelState=Partial<Record<ModelProvider,Credential>> & {defaults?:ModelChoice;profiles?:Partial<ResearchProfiles>};
const providerId=(id:string):id is ModelProvider=>id==='openai'||id==='openai-codex';
// Pi supplies model IDs. Speed support is published at https://developers.openai.com/codex/speed/ and https://openai.com/api-fast-mode/.
const ultrafast=new Set(['gpt-6.2-astra','gpt-6.2-sol','gpt-6-astra','gpt-6.1-sol']);
const fast=new Set(['gpt-6.1-terra','gpt-6-sol','gpt-6-luna','gpt-5.6-sol','gpt-5.6-terra','gpt-5.6-luna']);
const apiFast=new Set([
  'gpt-5.5','gpt-5.4-mini','gpt-5.4','gpt-5.2','gpt-5.1',
  'gpt-5','gpt-5-mini','gpt-5.1-codex','gpt-5-codex','gpt-4.1','gpt-4.1-mini','gpt-4.1-nano',
  'gpt-4o','gpt-4o-2024-11-20','gpt-4o-2024-08-06','gpt-4o-2024-05-13','gpt-4o-mini','o3','o4-mini',
]);
type SpeedModel={id?:string;provider:string;api:string};
export function speedTiers({provider,api,id=''}:SpeedModel):ServiceTier[]{
  const apiModel=provider==='openai'&&api==='openai-responses';
  if(!apiModel&&!(provider==='openai-codex'&&api==='openai-codex-responses'))return [];
  if(ultrafast.has(id))return ['default','priority','ultrafast'];
  if(fast.has(id)||(apiModel&&apiFast.has(id)))return ['default','priority'];
  return ['default'];
}
export function modelView(model:Parameters<typeof getSupportedThinkingLevels>[0]){
  return {id:model.id,provider:model.provider,name:model.name,thinking:getSupportedThinkingLevels(model),speed:speedTiers(model)};
}
export function choice(raw:any, available:ReturnType<typeof modelView>[]):ModelChoice{
  if(typeof raw?.model!=='string'||!raw.model)throw Error('MODEL_REQUIRED');
  const matches=available.filter(m=>m.id===raw.model&&(raw.provider===undefined||m.provider===raw.provider));
  if(matches.length>1)throw Object.assign(Error('MODEL_PROVIDER_REQUIRED'),{field:'provider'});
  const m=matches[0];
  if(!m||!providerId(m.provider))throw Error('MODEL_UNKNOWN');
  const thinking=m.thinking.find(level=>level===(raw.thinking??m.thinking[0]));
  if(!thinking)throw Object.assign(Error('THINKING_UNSUPPORTED'),{field:'thinking',params:{available:m.thinking}});
  const speed=raw.speed??null;
  if(speed!==null&&!m.speed.includes(speed))throw Object.assign(Error('SPEED_UNSUPPORTED'),{field:'speed',params:{available:m.speed}});
  return {provider:m.provider,model:m.id,thinking,speed};
}
export function runModel(raw:Record<string,unknown>,base:ModelChoice|null|undefined,available:ReturnType<typeof modelView>[]){
  if(raw.model!==undefined)return choice(raw,available);
  return choice({...base,...(raw.thinking!==undefined&&{thinking:raw.thinking}),
    ...(raw.speed!==undefined&&{speed:raw.speed})},available);
}
export function resolveResearchProfiles(defaults:ModelChoice,overrides:Partial<ResearchProfiles>|undefined,
  available:ReturnType<typeof modelView>[]):ResearchProfiles {
  const profiles={} as ResearchProfiles;
  for(const role of researchProfileNames){
    const override=overrides?.[role];
    profiles[role]=override?choice(override,available):defaults;
  }
  return profiles;
}
export function recordedStrategyModel(run:{provider?:string;model:string;thinking?:string;speed?:string|null},
  available:ReturnType<typeof modelView>[]):ModelChoice {
  return choice(run,available);
}
export function providerSpeed(payload:Record<string,unknown>, model:SpeedModel, speed:unknown){
  return speedTiers(model).some(tier=>tier===speed)
    ? {...payload,service_tier:speed} : payload;
}
// Pi delegates client creation to the OpenAI SDK, which reads these independently
// of Pi's authContext. Isolate them once at process startup, before any request.
export function isolateModelEnvironment(){
  for(const key of ['API_KEY','ADMIN_KEY','ORG_ID','PROJECT_ID','BASE_URL','CUSTOM_HEADERS','LOG'])
    delete process.env['OPENAI_'+key];
}
export function createSettingsModels(credentials:CredentialStore){
  const models=createModels({credentials,authContext:{env:async()=>undefined,fileExists:async()=>false}});
  models.setProvider(observeResearchProvider(openaiProvider()));
  models.setProvider(observeResearchProvider(openaiCodexProvider()));
  return models;
}
export function modelStore(store:ReturnType<typeof settingsStore>){
  const read=async()=>(await store.read()).model;
  const credentials:CredentialStore={
    read:async id=>providerId(id)?(await read())[id]:undefined,
    list:async()=>{const s=await read();return (['openai','openai-codex'] as const).flatMap(id=>s[id]?[{providerId:id,type:s[id].type}]:[]);},
    modify:async(id,fn,options)=>{
      if(!providerId(id))throw Error('MODEL_UNKNOWN');
      return store.edit(async ({model})=>{
        options?.signal?.throwIfAborted();
        const out=await fn(model[id]);
        if(out)model[id]=out;
        return model[id];
      });
    },
    delete:async id=>{if(providerId(id))await store.edit(({model})=>{delete model[id];});},
  };
  return {credentials,
    defaults:async()=>(await read()).defaults??null,
    save:async(defaults:ModelChoice)=>store.edit(({model})=>{model.defaults=defaults;return defaults;}),
    saveProfile:async(profile:ResearchProfile,value:ModelChoice|null)=>store.edit(({model})=>{
      if(!researchProfileNames.includes(profile))throw Error('BAD_REQUEST');
      if(value)(model.profiles??={})[profile]=value;
      else delete model.profiles?.[profile];
    }),
  };
}
export async function checkOpenAIKey(value:unknown){
  if(typeof value!=='string'||value!==value.trim()||!/^[!-~]{16,512}$/.test(value))throw Error('MODEL_KEY_INVALID');
  let r:Response;
  try{
    r=await fetch('https://api.openai.com/v1/models',{headers:{Authorization:'Bearer '+value},
      redirect:'error',signal:AbortSignal.timeout(10_000)});
  }catch{throw Error('MODEL_CONNECTION_FAILED');}
  await r.body?.cancel();
  if(r.status===401)throw Error('MODEL_KEY_INVALID');
  if(r.status===403)throw Error('MODEL_LIST_FORBIDDEN');
  if(!r.ok)throw Error('MODEL_CONNECTION_FAILED');
  return value;
}

type DeviceView={status:'idle'|'starting'|'waiting'|'connected'|'failed';code?:string;url?:string;expiresAt?:number};
export function chatGPTLogin(models:Models){
  let view:DeviceView={status:'idle'};
  let active:AbortController|undefined;
  return {
    view:()=>view,
    start(){
      if(active)return;
      const abort=new AbortController();
      active=abort;view={status:'starting'};
      const signal=AbortSignal.any([abort.signal,AbortSignal.timeout(16*60_000)]);
      void models.login('openai-codex','oauth',{
        signal,
        async prompt(p){
          if(p.type==='select'&&p.options.some(x=>x.id==='device_code'))return 'device_code';
          throw Error('Unexpected login prompt');
        },
        notify(event){
          if(active!==abort||event.type!=='device_code')return;
          const url=new URL(event.verificationUri);
          if(url.origin!=='https://auth.openai.com')throw Error('Unexpected verification host');
          view={status:'waiting',code:event.userCode,url:url.toString(),expiresAt:Date.now()+1000*(event.expiresInSeconds??900)};
        },
      }).then(()=>{if(active===abort)view={status:'connected'};},
        ()=>{if(active===abort)view={status:'failed'};})
        .finally(()=>{if(active===abort)active=undefined;});
    },
    cancel(){active?.abort();active=undefined;view={status:'idle'};},
  };
}
