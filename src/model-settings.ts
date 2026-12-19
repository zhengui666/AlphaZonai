import type {Connection} from './codex/client.ts';
import type {settingsStore} from './settings.ts';

export type {Connection};
export type ModelChoice={connection:Connection;model:string;effort:string;serviceTier:string|null;authRef?:string};
export const researchProfileNames=['lead','research','coder','diagnostician','reviewer','translator'] as const;
export type ResearchProfile=typeof researchProfileNames[number];
export type ResearchProfiles=Record<ResearchProfile,ModelChoice>;
export type ModelState={references?:Partial<Record<Connection,string>>;defaults?:ModelChoice;profiles?:Partial<ResearchProfiles>};

export function bindAccount(choice:ModelChoice,state:ModelState){
  const authRef=state.references?.[choice.connection];
  if(!authRef)throw Error('MODEL_CREDENTIAL');
  return {...choice,authRef};
}

export function concurrency(_connection:Connection){
  const limit=Number(process.env.ALPHA_MODEL_CONCURRENCY);
  return Number.isSafeInteger(limit)&&limit>0?limit:8;
}

export type CatalogModel={
  model:string;displayName:string;supportedReasoningEfforts:{reasoningEffort:string}[];
  defaultReasoningEffort:string;serviceTiers:{id:string}[];defaultServiceTier:string|null;
};
export function modelView(connection:Connection,m:CatalogModel){
  return {connection,id:m.model,name:m.displayName,
    efforts:m.supportedReasoningEfforts.map(item=>item.reasoningEffort),defaultEffort:m.defaultReasoningEffort,
    serviceTiers:m.serviceTiers.map(tier=>tier.id),defaultServiceTier:m.defaultServiceTier};
}
export type ModelView=ReturnType<typeof modelView>;

export function profileEffort(m:ModelView,profile:unknown){
  return profile==='translator'&&m.efforts.includes('low')?'low':m.defaultEffort;
}

export function inheritedProfiles(defaults:ModelChoice|undefined,models:ModelView[]):Partial<ResearchProfiles>{
  if(!defaults)return {};
  const m=models.find(m=>m.connection===defaults.connection&&m.id===defaults.model);
  return m?{translator:{...defaults,effort:profileEffort(m,'translator')}}:{};
}

export function choice(raw:Record<string,unknown>,available:ModelView[]):ModelChoice{
  if(typeof raw.model!=='string'||!raw.model)throw Error('MODEL_REQUIRED');
  const matches=available.filter(m=>m.id===raw.model&&(raw.connection===undefined||m.connection===raw.connection));
  if(matches.length>1)throw Object.assign(Error('MODEL_CONNECTION_REQUIRED'),{field:'connection'});
  const m=matches[0];
  if(!m)throw Error('MODEL_UNKNOWN');
  const effort=raw.effort===undefined?profileEffort(m,raw.profile):raw.effort;
  if(typeof effort!=='string'||!m.efforts.includes(effort))
    throw Object.assign(Error('EFFORT_UNSUPPORTED'),{field:'effort',params:{available:m.efforts}});
  const serviceTier=raw.serviceTier===undefined?m.defaultServiceTier:raw.serviceTier;
  if(serviceTier!==null&&(typeof serviceTier!=='string'||!m.serviceTiers.includes(serviceTier)))
    throw Object.assign(Error('SERVICE_TIER_UNSUPPORTED'),{field:'serviceTier',params:{available:m.serviceTiers}});
  return {connection:m.connection,model:m.id,effort,serviceTier};
}
export function modelStore(store:ReturnType<typeof settingsStore>){
  return {
    defaults:async()=>(await store.read()).model.defaults??null,
    save:async(defaults:ModelChoice)=>store.edit(({model})=>{model.defaults=defaults;}),
    saveProfile:async(profile:ResearchProfile,value:ModelChoice|null)=>store.edit(({model})=>{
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
