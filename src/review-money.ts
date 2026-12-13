import BigNumber from 'bignumber.js';
import type {Report} from './performance.ts';

export function utc(time:string){
  const subsecond=time.match(/T\d\d:\d\d:\d\d\.(\d+)/i)?.[1]??'';
  return new Date(time).toISOString().slice(0,-1)+subsecond.padEnd(9,'0').slice(3,9)+'Z';
}

export function money(value:string|null){
  if(value===null)return {status:'missing' as const};
  const parts=value.trim().match(/^([+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?)\s+(\S+)$/i);
  if(parts&&Number.isFinite(Number(parts[1])))return {status:'known' as const,amount:new BigNumber(parts[1]),currency:parts[2]};
  return {status:'invalid' as const};
}

type Fill=Report['fills'][number];
export const scopeKey=(report:Report)=>JSON.stringify([report.mode,report.accountId,report.strategyId]);
export function observed(report:Report,time:string){
  const t=utc(time);
  return t<=utc(report.asOf)&&(!report.coverageStart||t>=utc(report.coverageStart));
}

// An order/trade ID can be reused after a session reset. A repeated capture of
// the same execution keeps its exchange time even when the session changes.
export function executions(reports:Report[],period?:{start:string;end:string}){
  const rows=new Map<string,{fill:Fill;owner:string;conflict:boolean;amount:string}>();
  let duplicateCount=0;
  const start=period&&utc(period.start),end=period&&utc(period.end);
  for(const capture of reports)for(const fill of capture.fills){
    const time=utc(fill.time);
    if(!observed(capture,fill.time)||start&&time<start||end&&time>=end)continue;
    const key=JSON.stringify([fill.instrument,fill.orderId,fill.tradeId,time]);
    const m=money(fill.commission);
    const amount=m.status==='known'?m.amount.toString()+' '+m.currency:m.status;
    const previous=rows.get(key);
    if(!previous)rows.set(key,{fill,owner:capture.id,conflict:false,amount});
    else{
      duplicateCount++;
      if(previous.amount!==amount||previous.fill.quantity!==fill.quantity||previous.fill.price!==fill.price)previous.conflict=true;
    }
  }
  return {duplicateCount,unique:[...rows.values()]};
}

export function feeTotals(reports:Report[],period?:{start:string;end:string}){
  return [...Map.groupBy(reports,scopeKey).values()].map(group=>{
    const {mode,accountId,strategyId}=group[0];
    const {unique,duplicateCount}=executions(group,period);
    const totals=new Map<string,{count:number;sum:BigNumber}>();
    let missing=0,invalid=0,conflicts=0,known=0;
    for(const {fill,conflict} of unique){
      if(conflict){conflicts++;continue;}
      const value=money(fill.commission);
      if(value.status==='missing'){missing++;continue;}
      if(value.status==='invalid'){invalid++;continue;}
      known++;
      const row=totals.get(value.currency)??{count:0,sum:new BigNumber(0)};
      row.count++;row.sum=row.sum.plus(value.amount);
      totals.set(value.currency,row);
    }
    const completeCoverage=period?group.some(r=>r.coverageStart&&utc(r.coverageStart)<=utc(period.start)&&utc(r.asOf)>=utc(period.end)):
      group.every(r=>r.coverageStart!==undefined);
    return {ref:group[0].id+'/fee-total',mode,accountId,strategyId,sourceReportIds:group.map(r=>r.id),
      fillCount:unique.length,duplicateCount,known,missing,invalid,conflicts,completeCoverage,
      currencies:[...totals].map(([currency,{count,sum}])=>({currency,count,total:sum.toString()}))};
  });
}
