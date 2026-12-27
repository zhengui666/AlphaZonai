import {utc,observed,type SnapshotGroup,nativeCurrencies,scopeKey} from './review-money.ts';
import type {Report} from './performance.ts';

export type ReviewPeriod={start:string;end:string;date?:string};
type Fill=Report['fills'][number];
type Position=Report['positions'][number];

function dayBounds(period:ReviewPeriod,capture:Report){
  const start=utc(period.start),end=utc(period.end);
  const inside=(t:string)=>observed(capture,t)&&utc(t)>=start&&utc(t)<end;
  const carried=(p:Position)=>observed(capture,end)&&utc(p.opened)<end&&(!p.closed||utc(p.closed)>=end);
  return {inside,carried};
}

export function hasDailyActivity(report:Report,period:ReviewPeriod){
  if(Date.parse(report.asOf)<Date.parse(period.start)||report.coverageStart&&Date.parse(report.coverageStart)>=Date.parse(period.end))return false;
  const {inside,carried}=dayBounds(period,report);
  return report.fills.some(f=>inside(f.time))||report.positions.some(p=>
    (p.closed&&inside(p.closed))||carried(p)||(!p.closed&&inside(report.asOf)&&Date.parse(p.opened)<=Date.parse(report.asOf)));
}

export function dailySources(reports:Report[],period:ReviewPeriod,groups:SnapshotGroup[]){
  const start=Date.parse(period.start),end=Date.parse(period.end);
  const scopes=Map.groupBy(reports,scopeKey);
  return [...scopes.values()].map((captures,i)=>{
    captures.sort((a,b)=>utc(b.asOf).localeCompare(utc(a.asOf))||a.id.localeCompare(b.id));
    const primary=captures[0],owners=new Map<Fill|Position,string>();
    const byId=new Map(captures.map(r=>[r.id,r]));
    const closed:Position[]=[],atEnd:Position[]=[],contributors=new Set<string>();
    for(const {owner,index,closed:done} of groups[i].positions){
      const position=byId.get(owner)!.positions[index];
      owners.set(position,owner);contributors.add(owner);
      (done?closed:atEnd).push(position);
    }
    const fills=groups[i].fills.map(({owner,index,conflict})=>{
      const fill=byId.get(owner)!.fills[index];
      const row=conflict?{...fill,commission:null}:fill;
      owners.set(row,owner);contributors.add(owner);
      return row;
    });
    const config=captures.find(r=>r.parameters&&Date.parse(r.asOf)>=start&&Date.parse(r.asOf)<end);
    if(config)contributors.add(config.id);
    contributors.add(primary.id);
    const partialOpen=Date.parse(primary.asOf)<end?primary.positions.filter(p=>!p.closed&&Date.parse(p.opened)<=Date.parse(primary.asOf)):[];
    const report:Report={...primary,parameters:config?.parameters,balances:[],fills,positions:closed,currencies:captures.length===1?nativeCurrencies(primary,period):[]};
    return {report,atEnd,partialOpen,owners,parameterOwner:config?.id,parameterAsOf:config?.asOf,sourceReportIds:[...contributors],
      endObserved:captures.some(r=>observed(r,period.end)),
      hasDayCapture:captures.some(r=>r.coverageStart&&observed(r,period.start)&&observed(r,period.end))};
  });
}
export type DailySource=ReturnType<typeof dailySources>[number];
