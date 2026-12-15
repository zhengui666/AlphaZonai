import type {Report} from './performance.ts';

export function utc(time:string){
  const subsecond=time.match(/T\d\d:\d\d:\d\d\.(\d+)/i)?.[1]??'';
  return new Date(time).toISOString().slice(0,-1)+subsecond.padEnd(9,'0').slice(3,9)+'Z';
}

export function money(value:string|null){
  if(value===null)return {status:'missing' as const};
  const parts=value.trim().match(/^([+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?)\s+(\S+)$/i);
  if(parts&&Number.isFinite(Number(parts[1])))return {status:'known' as const,amount:parts[1],currency:parts[2]};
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
    const native=group.length===1?nativeCurrencies(group[0],period):[];
    const currencies=native.map(({currency,fees})=>({currency,total:fees,
      count:unique.filter(({fill})=>money(fill.commission).currency===currency).length}));
    const conflicts=unique.filter(row=>row.conflict).length;
    const statuses=unique.filter(row=>!row.conflict).map(({fill})=>money(fill.commission).status);
    const count=(status:string)=>statuses.filter(value=>value===status).length;
    return {ref:group[0].id+'/fee-total',mode,accountId,strategyId,sourceReportIds:group.map(r=>r.id),
      fillCount:unique.length,duplicateCount,known:count('known'),missing:count('missing'),invalid:count('invalid'),
      conflicts,completeCoverage:Boolean(currencies.length&&group[0].coverageStart),currencies};
  });
}

// Daily review ends exclusively. A broader snapshot cannot supply a daily total.
export function nativeCurrencies(report:Report,period?:{start:string;end:string}){
  if(!period)return report.currencies;
  if(!report.coverageStart||utc(report.coverageStart)!==utc(period.start)||utc(report.asOf)<utc(period.end))return [];
  const end=utc(period.end);
  if(report.fills.some(f=>utc(f.time)>=end)||report.positions.some(p=>p.closed&&utc(p.closed)>=end))return [];
  return report.currencies;
}
