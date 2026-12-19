import {execFile} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import type {StudyReceipt} from './strategy.ts';

type Day={date:string;deltaBp:number};
type ICSample={status:'different'|'unknown';differences:('clockCount'|'utcDays'|'firstAtNs'|'lastAtNs'|'firstHorizonNs'|'pricedPairs')[]};
export type Comparison={
  midpointSample?:ICSample;askToBidSample?:ICSample;
  mode:'account'|'signal';samePicks?:number;commonDecisions?:number;rankICDelta:number|null;midpointICDelta:number|null;
  scoredDelta:number|null;pricedDelta:number|null;selectedMeasuredDelta:number|null;
  netDelta:string|null;midpointDelta:string|null;spreadCostDelta:string|null;commissionDelta:string|null;
  meanDeltaBp:number|null;maxGapDays:number|null;extremeDay:Day|null;daily:Day[];excludedDays:number;
};
const script=fileURLToPath(new URL('../quant/nautilus_ext/comparison.py',import.meta.url));

export async function compareReceipts(python:string,baseline:StudyReceipt,candidate:StudyReceipt,signal?:AbortSignal){
  const a=baseline.metrics,b=candidate.metrics;
  if(baseline.nautilus!==candidate.nautilus||a.first!==b.first||a.endExclusive!==b.endExclusive)
    throw Error('STUDY_COMPARISON_MISMATCH');
  return new Promise<Comparison>((resolve,reject)=>{
    const child=execFile(python,['-I',script],{signal,maxBuffer:2*1024*1024},(error,out)=>{
      if(error)return reject(Error(error.code===2?'STUDY_COMPARISON_MISMATCH':'STUDY_COMPARISON_FAILED'));
      try{resolve(JSON.parse(out));}catch{reject(Error('STUDY_COMPARISON_FAILED'));}
    });
    child.stdin!.on('error',()=>{});
    child.stdin!.end(JSON.stringify([a.study,b.study]));
  });
}
