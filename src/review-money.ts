import {execFile,execFileSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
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


export const scopeKey=(report:Report)=>JSON.stringify([report.mode,report.accountId,report.strategyId]);
export function observed(report:Report,time:string){
  const t=utc(time);
  return t<=utc(report.asOf)&&(!report.coverageStart||t>=utc(report.coverageStart));
}

// Daily review ends exclusively. A broader snapshot cannot supply a daily total.
export function nativeCurrencies(report:Report,period?:{start:string;end:string}){
  if(!period)return report.currencies;
  if(!report.coverageStart||utc(report.coverageStart)!==utc(period.start)||utc(report.asOf)<utc(period.end))return [];
  const end=utc(period.end);
  if(report.fills.some(f=>utc(f.time)>=end)||report.positions.some(p=>p.closed&&utc(p.closed)>=end))return [];
  return report.currencies;
}

type Period={start:string;end:string};
type Row={owner:string;index:number};
export type SnapshotGroup={
  fills:(Row&{conflict:boolean})[];positions:(Row&{closed:boolean})[];
  fees:Pick<Report,'mode'|'accountId'|'strategyId'>&{
    ref:string;sourceReportIds:string[];fillCount:number;duplicateCount:number;known:number;missing:number;
    invalid:number;conflicts:number;completeCoverage:boolean;currencies:{currency:string;total:string;count:number}[];
  };
};
const args=['-I',fileURLToPath(new URL('../quant/nautilus_ext/review.py',import.meta.url))];
const maxBuffer=32*1024*1024;
function payload(input:Report[],period?:Period){
  return JSON.stringify({period:period&&[utc(period.start),utc(period.end)],reports:input.map(r=>({
    id:r.id,mode:r.mode,accountId:r.accountId,strategyId:r.strategyId,coverage:r.coverageStart?utc(r.coverageStart):'',asOf:utc(r.asOf),
    currencies:nativeCurrencies(r,period).map(c=>[c.currency,c.fees]),
    positions:period?r.positions.map(p=>[p.instrument,utc(p.opened),p.side,p.openingTradeId??p.tradeIds[0]??p.id,p.closed&&utc(p.closed)]):[],
    fills:r.fills.map(f=>{
      const m=money(f.commission);
      return [utc(f.time),f.instrument,f.orderId,f.tradeId,f.price,f.quantity,m.status,m.amount,m.currency];
    }),
  }))});
}

// Synchronous entry for offline prompt fixtures. Service jobs always use readSnapshots.
export function snapshotGroups(input:Report[],period?:Period):SnapshotGroup[]{
  return JSON.parse(execFileSync('python3',args,{input:payload(input,period),encoding:'utf8',maxBuffer}));
}
export function readSnapshots(python:string,input:Report[],period:Period|undefined,signal:AbortSignal){
  return new Promise<SnapshotGroup[]>((resolve,reject)=>{
    const child=execFile(python,args,{maxBuffer,signal,timeout:60000},(error,out)=>{
      if(error)return reject(error);
      try{resolve(JSON.parse(out));}catch(e){reject(e);}
    });
    child.stdin!.on('error',reject);
    child.stdin!.end(payload(input,period));
  });
}
