import {execFile} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import type {StudyReceipt} from './strategy.ts';

type Day={date:string;deltaBp:number};
type WorstDay={date:string;baselineBp:number;candidateBp:number};
type FillGroups={baselineGroups:number;candidateGroups:number;bothGroups:number;sameQuantity:number};
type BuyAmounts={groups:number;totalUsd:string;sharedUsd:string};
type ICSample={status:'different'|'unknown';differences:('clockCount'|'utcDays'|'firstAtNs'|'lastAtNs'|'firstHorizonNs'|'pricedPairs')[]};
export type Comparison={
  askToBidSample?:ICSample;bidToAskSample?:ICSample;
  mode:'account'|'signal';samePicks?:number;commonDecisions?:number;rankICDelta:number|null;bidToAskICDelta?:number|null;
  scoredDelta:number|null;pricedDelta:number|null;selectedMeasuredDelta:number|null;
  netDelta:string|null;quoteSidePnlDelta?:string|null;spreadCostDelta:string|null;commissionDelta:string|null;
  meanDeltaBp:number|null;maxGapDays:number|null;extremeDay:Day|null;daily:Day[];excludedDays:number;
  risk?:{
    pairedDays:number;baselineLossDays:number;candidateLossDays:number;bothLossDays:number;lossOverlap:number|null;
    baselineWorst:WorstDay;candidateWorst:WorstDay;baselineMaxDrawdown:number|null;candidateMaxDrawdown:number|null;
  };
  pickCoverage?:{
    both:number;baselineOnly:number;candidateOnly:number;neither:number;missingBaseline:number;missingCandidate:number;
    baselineTies:number;candidateTies:number;
  };
  // Only submissions that actually filled are represented in the native fill ledger.
  fillOverlap?:{identical:boolean|null;bySubmission:FillGroups|null;byFill:FillGroups|null;
    equityBuys?:{sharedGroups:number;baseline:BuyAmounts;candidate:BuyAmounts}|null}|null;
};
const script=fileURLToPath(new URL('../quant/nautilus_ext/comparison.py',import.meta.url));

export async function compareReceipts(python:string,baseline:StudyReceipt,candidate:StudyReceipt,signal?:AbortSignal){
  const a=baseline.metrics,b=candidate.metrics;
  if(baseline.nautilus!==candidate.nautilus||a.first!==b.first||a.endExclusive!==b.endExclusive)
    throw Error('STUDY_COMPARISON_MISMATCH');
  const pair=[a.study,b.study].map(study=>{
    if(!study.costs?.incompleteOrders)return study;
    const {incompleteOrders,...costs}=study.costs;
    return {...study,costs};
  });
  return nativeComparison<Comparison>(python,[],pair,signal);
}

export function controlMask(python:string,metric:string,rows:unknown[],signal:AbortSignal){
  return nativeComparison<boolean[]>(python,['--controls'],[metric,rows],signal);
}

function nativeComparison<T>(python:string,args:string[],payload:unknown,signal?:AbortSignal){
  return new Promise<T>((resolve,reject)=>{
    const child=execFile(python,['-I',script,...args],{signal,maxBuffer:2*1024*1024},(error,out)=>{
      if(error)return reject(Error(error.code===2?'STUDY_COMPARISON_MISMATCH':'STUDY_COMPARISON_FAILED'));
      try{resolve(JSON.parse(out));}catch{reject(Error('STUDY_COMPARISON_FAILED'));}
    });
    child.stdin!.on('error',()=>{});
    child.stdin!.end(JSON.stringify(payload));
  });
}
