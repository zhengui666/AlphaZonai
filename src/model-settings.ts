import type {Connection} from './codex/client.ts';
import type {DirectProvider} from './direct-provider.ts';
import type {settingsStore} from './settings.ts';

export type {Connection};
export const defaultDirectBaseUrl='https://api.openai.com/v1';
export const directEfforts=['none','low','medium','high','xhigh','max','ultra','persistent'];
export const validDirectModelId=(id:unknown):id is string=>typeof id==='string'&&id.trim().length>0&&id.length<=200&&!/[\x00-\x1f\x7f]/.test(id);
export function directModelView(connection:Connection,id:string):ModelView{
  return {connection,id,name:id,efforts:directEfforts,defaultEffort:'none',serviceTiers:[],defaultServiceTier:null};
}
function configuredDirect(state:ModelState|undefined,connection:unknown){
  return state?.providers?.find(p=>connection===`provider:${p.id}`&&state.references?.[`provider:${p.id}`]);
}
export type ModelChoice={connection:Connection;model:string;effort:string;serviceTier:string|null;authRef?:string;fallbacks?:ModelChoice[];routing?:QuotaThresholds};
export const researchProfileNames=['lead','research','coder','diagnostician','reviewer','translator'] as const;
export type ResearchProfile=typeof researchProfileNames[number];
export type ResearchProfiles=Record<ResearchProfile,ModelChoice>;
export type QuotaThresholds={fiveHourThreshold:number;weeklyThreshold:number};
export type RoutingSettings=QuotaThresholds&{enabled:boolean;order:Connection[]};
export type ModelState={references?:Partial<Record<Connection,string>>;defaults?:ModelChoice;profiles?:Partial<ResearchProfiles>;
  providers?:DirectProvider[];routing?:RoutingSettings};
export function routingSettings(state:ModelState):RoutingSettings{
  const known:Connection[]=['chatgpt','api-key',...(state.providers??[]).map(p=>`provider:${p.id}` as const)];
  const configured=state.routing?.order?.filter(c=>known.includes(c));
  const order=[...new Set(configured??known)];
  return {enabled:!!(state.routing?.enabled&&order.length),order:order.length?order:['chatgpt','api-key'],fiveHourThreshold:state.routing?.fiveHourThreshold??95,
    weeklyThreshold:state.routing?.weeklyThreshold??98};
}
export function routeChoice(selected:ModelChoice,state:ModelState,available:ModelView[]):ModelChoice{
  const routing=routingSettings(state);
  if(!routing.enabled)return bindAccount(choice(selected,available,state),state);
  const matches=routing.order.flatMap(connection=>{
    if(!state.references?.[connection])return [];
    const provider=configuredDirect(state,connection);
    if(provider){
      // Direct APIs intentionally have no model catalogue requirement. An explicit mapping
      // is used only when switching to that provider, never to replace its own selected model.
      if(connection!==selected.connection&&provider.fallbackModel)
        return [bindAccount(choice({connection,model:provider.fallbackModel,effort:provider.fallbackEffort??'none',serviceTier:null},available,state),state)];
      if(!validDirectModelId(selected.model)||!directEfforts.includes(selected.effort))return [];
      // A native service tier cannot be assumed on an arbitrary OpenAI-compatible endpoint.
      return [bindAccount(choice({...selected,connection,serviceTier:null},available,state),state)];
    }
    const entry=available.find(m=>m.connection===connection&&m.id===selected.model&&m.efforts.includes(selected.effort)&&
      (selected.serviceTier===null||m.serviceTiers.includes(selected.serviceTier)));
    return entry?[bindAccount(choice({...selected,connection},available,state),state)]:[];
  });
  if(!matches.length)throw Error('MODEL_UNKNOWN');
  const [primary,...fallbacks]=matches;
  return {...primary,fallbacks,routing:{fiveHourThreshold:routing.fiveHourThreshold,weeklyThreshold:routing.weeklyThreshold}};
}
export function routeCandidates(model:ModelChoice){return [model,...model.fallbacks??[]];}
export function effectiveRoute(model:ModelChoice,connection:Connection|undefined){
  return routeCandidates(model).find(c=>c.connection===connection)??model;
}

export function bindAccount(choice:ModelChoice,state:ModelState){
  const authRef=state.references?.[choice.connection];
  if(!authRef)throw Error('MODEL_CREDENTIAL');
  return {...choice,authRef};
}

export function concurrency(_connection:Connection){
  const limit=Number(process.env.ALPHA_MODEL_CONCURRENCY);
  return Number.isSafeInteger(limit)&&limit>0?limit:4;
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

export function choice(raw:Record<string,unknown>,available:ModelView[],state?:ModelState):ModelChoice{
  if(typeof raw.model!=='string'||!raw.model)throw Error('MODEL_REQUIRED');
  const matches=available.filter(m=>m.id===raw.model&&(raw.connection===undefined||m.connection===raw.connection));
  if(matches.length>1)throw Object.assign(Error('MODEL_CONNECTION_REQUIRED'),{field:'connection'});
  const m=configuredDirect(state,raw.connection)&&validDirectModelId(raw.model)?directModelView(raw.connection as Connection,raw.model):matches[0];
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
