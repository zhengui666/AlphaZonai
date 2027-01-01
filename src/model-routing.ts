import type {QuotaWindow} from './model-routes.ts';
import type {QuotaThresholds} from './model-settings.ts';

// Match a model-specific bucket when the provider explicitly names it; otherwise
// use the ordinary Codex bucket. Unknown/expired readings do not imply exhaustion.
export function quotaDeadline(windows:QuotaWindow[],model:string,limits:QuotaThresholds,now:number){
  const bucket=(w:QuotaWindow)=>w.id.replace(/\/\d+$/,'').toLowerCase();
  const active=windows.filter(w=>w.resetsAt==null||w.resetsAt*1000>now);
  const exact=active.filter(w=>bucket(w)===model.toLowerCase()||w.name.toLowerCase()===model.toLowerCase());
  const relevant=exact.length?exact:active.filter(w=>bucket(w)==='codex');
  let until=0;
  for(const w of relevant){
    const threshold=w.minutes===300?limits.fiveHourThreshold:w.minutes===7*24*60?limits.weeklyThreshold:100;
    const reset=w.resetsAt==null?null:w.resetsAt*1000;
    if(Number.isFinite(w.used)&&w.used>=threshold&&(reset===null||reset>now))
      until=Math.max(until,reset??now+5*60_000);
  }
  return until;
}
type Reading={at:number;windows:QuotaWindow[]};
const readings=new Map<string,Reading>();
const inflight=new Map<string,Promise<Reading>>();
export async function cachedQuota(key:string,read:()=>Promise<QuotaWindow[]>,now:number){
  const previous=readings.get(key);
  if(previous&&now-previous.at<5*60_000&&previous.windows.every(w=>w.resetsAt==null||w.resetsAt*1000>now))return previous.windows;
  if(!inflight.has(key)){
    const pending=Promise.race([read(),new Promise<never>((_,reject)=>{const timer=setTimeout(()=>reject(Error('Quota lookup timeout')),5000);timer.unref();})])
      .then(windows=>{
        const merged=new Map((previous?.windows??[]).filter(w=>w.resetsAt!=null&&w.resetsAt*1000>now).map(w=>[w.id,w]));
        for(const w of windows){const old=merged.get(w.id);merged.set(w.id,old&&old.resetsAt===w.resetsAt&&old.used>w.used?old:w);}
        return {at:now,windows:[...merged.values()]};
      }).catch(()=>({at:now,windows:(previous?.windows??[]).filter(w=>w.resetsAt!=null&&w.resetsAt*1000>now)}))
      .then(value=>{readings.set(key,value);return value;}).finally(()=>inflight.delete(key));
    inflight.set(key,pending);
  }
  return (await inflight.get(key)!).windows;
}
export function invalidateQuota(key:string){readings.delete(key);}
