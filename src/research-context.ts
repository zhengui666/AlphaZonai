import {timingSafeEqual} from 'node:crypto';
import {isDeepStrictEqual} from 'node:util';
import type {EvaluationMode} from './method.ts';

export const MAX_DIRECTION_LENGTH=4000;
export const barColumns=['open','high','low','close','volume'];
const settings=['preset','start','end','horizon','seed','provider','model','thinking','speed','parallel','generations','plateauWindow'] as const;
export function isEvaluationMode(value:unknown):value is EvaluationMode{
  return value==='time_series'||value==='cross_sectional';
}
export function researchDirection(raw:unknown){
  if(raw===undefined||raw===null)return '';
  if(typeof raw!=='string'||raw.length>MAX_DIRECTION_LENGTH)throw Error('INVALID_RESEARCH_DIRECTION');
  return raw.trim();
}
export function runAdmission(raw:Record<string,unknown>,existingRun=false){
  const result:Record<string,unknown>={direction:researchDirection(raw.direction)};
  if(raw.parentRevisionIds!==undefined){
    const ids=raw.parentRevisionIds;
    if(!Array.isArray(ids)||ids.length>32||ids.some(id=>typeof id!=='string'||!id.trim()||id.length>512))
      throw Error('BAD_REQUEST');
    if(ids.length)result.parentRevisionIds=[...new Set(ids)];
  }
  if(raw.seedOnly!==undefined&&typeof raw.seedOnly!=='boolean')throw Error('BAD_REQUEST');
  if(raw.seedOnly===true){
    if(result.parentRevisionIds||raw.factorSources!==undefined||raw.factorLibrary!==undefined||
       (raw.generations!==undefined&&raw.generations!==0))throw Error('BAD_REQUEST');
    result.seedOnly=true;
  }
  if(raw.evaluationMode!==undefined){
    if(!isEvaluationMode(raw.evaluationMode))throw Error('BAD_REQUEST');
    result.evaluationMode=raw.evaluationMode;
  }
  if(raw.benchmarkComparisons!==undefined){
    if(raw.benchmarkComparisons!=='all')throw Error('BAD_REQUEST');
    result.benchmarkComparisons='all';
  }
  if(raw.fixedReturnControlLag!==undefined){
    const lag=raw.fixedReturnControlLag;
    if(typeof lag!=='number'||!Number.isSafeInteger(lag)||lag<2||lag>256)throw Error('BAD_REQUEST');
    result.fixedReturnControlLag=lag;
  }
  if(raw.data!==undefined){
    if(raw.data===null||typeof raw.data!=='object'||Array.isArray(raw.data))throw Error('BAD_REQUEST');
    result.data=raw.data;
  }
  if(raw.fieldUnits!==undefined){
    const units=raw.fieldUnits;
    if(!units||typeof units!=='object'||Array.isArray(units))throw Error('BAD_REQUEST');
    const entries=Object.entries(units);
    if(entries.some(([field,unit])=>!field.trim()||typeof unit!=='string'||!unit.trim()))throw Error('BAD_REQUEST');
    if(entries.length)result.fieldUnits=Object.fromEntries(entries.map(([field,unit])=>[field,(unit as string).trim()]));
  }
  for(const key of ['instrumentField','targetField']){
    const value=raw[key];
    if(value===undefined)continue;
    if(typeof value!=='string'||!value.trim())throw Error('BAD_REQUEST');
    result[key]=value;
  }
  for(const key of ['decisionIntervalSeconds','maxQuoteAgeSeconds']){
    const value=raw[key];
    if(value===undefined)continue;
    if(typeof value!=='number'||!Number.isSafeInteger(value)||value<1)throw Error('BAD_REQUEST');
    result[key]=value;
  }
  if(raw.walkForwardFolds!==undefined){
    const n=raw.walkForwardFolds;
    if(typeof n!=='number'||!Number.isSafeInteger(n)||n<0||n>1000)throw Error('BAD_REQUEST');
    if(existingRun)result.walkForwardFolds=n;
    else if(n!==0)throw Error('WALK_FORWARD_REMOVED');
  }
  for(const key of settings){
    const val=raw[key];
    if(val===undefined||key==='generations'&&result.seedOnly)continue;
    if(val!==null&&typeof val!=='string'&&typeof val!=='number')throw Error('BAD_REQUEST');
    result[key]=val;
  }
  return result;
}
export function sameRunAdmission(a:Record<string,unknown>|undefined,b:Record<string,unknown>){
  // Older runs have no stored request. Keep their IDs reserved and never restart them.
  if(!a)return b.seedOnly!==true;
  const {walkForwardFolds:previousFolds=0,...previous}=a;
  // A retry of a historical validation run may have relied on its three-fold default.
  const {walkForwardFolds:requestedFolds=previousFolds?3:0,...request}=b;
  return previousFolds===requestedFolds&&isDeepStrictEqual(previous,request);
}
type CatalogSelection={data_cls?:string;identifiers?:unknown[]};
export function researchDataSource(data:CatalogSelection){
  // The full query belongs to the catalog and run report. A model needs the
  // market and input schema, without an unbounded file or instrument listing.
  const ids=data.identifiers;
  return {data_cls:data.data_cls??'nautilus_trader.model.data:Bar',
    ...(Array.isArray(ids)?(ids.length<=12?{identifiers:ids}:{instrumentOrBarTypeCount:ids.length}):{})};
}
export function researchPromptContext(input:{direction?:unknown;horizon?:unknown;barSpec?:unknown;data?:CatalogSelection;dataSource?:ReturnType<typeof researchDataSource>;featureColumns?:string[];fieldUnits?:Record<string,string>;instrumentField?:unknown;targetField?:unknown;evaluationMode?:EvaluationMode;decisionIntervalSeconds?:number;maxQuoteAgeSeconds?:number;instruments?:number;labelRows?:number;decisionLabelRows?:number;discoveryWindow?:{startNs:string;endExclusiveNs:string}}={}){
  const dataSource=input.dataSource??(input.data&&researchDataSource(input.data));
  const aligned=input.decisionIntervalSeconds!==undefined;
  const context={
    objective:aligned?'Measure how well the factor predicts forward returns in its declared evaluation mode.':
      'At each shared timestamp, compare factor values across instruments with their subsequent returns.',
    predictionHorizonMinutes:Number.isSafeInteger(input.horizon)&&Number(input.horizon)>0?input.horizon:null,
    ...(input.discoveryWindow&&{discoveryWindow:input.discoveryWindow}),
    ...(aligned?{evaluationMode:input.evaluationMode,instruments:input.instruments,labelRows:input.labelRows}:{}),
    ...(aligned&&input.evaluationMode!=='time_series'?{decisionIntervalSeconds:input.decisionIntervalSeconds,
      maxQuoteAgeSeconds:input.maxQuoteAgeSeconds,decisionLabelRows:input.decisionLabelRows}:{}),
    ...(dataSource?{catalogQuery:dataSource}:{sourceBars:input.barSpec??null}),
    featureColumns:input.featureColumns??(input.barSpec?barColumns:null),
    ...(input.fieldUnits&&{fieldUnits:Object.fromEntries(Object.entries(input.fieldUnits)
      .filter(([field])=>!input.featureColumns||input.featureColumns.includes(field)))}),
    ...(input.instrumentField?{instrumentField:input.instrumentField}:{}),
    targetField:input.targetField??null,
    researchDirection:typeof input.direction==='string'&&input.direction.trim()?input.direction.trim():null,
  };
  return 'Research inputs\n'+JSON.stringify(context)+'\n'+
    (aligned&&input.evaluationMode!=='cross_sectional'?
    'In time_series mode, factor(df) receives every native event in receipt order, including repeated observations. The evaluator compares each instrument’s factor values with its own forward returns.\n':'')+
    (aligned&&input.evaluationMode!=='time_series'?
    'In cross_sectional mode, the evaluator compares instruments at the same decision time. factor(df) gets one row per available instrument with its latest native features and a fresh quote (quote_bid, quote_ask, quote_mid, quote_ts). The reserved ts field is the decision time in UTC nanoseconds; instrument is the decision-row instrument. quote_ts is quote receipt or availability time, not the decision or exchange event time. The label is the forward return between fresh midpoints. A scored decision needs factor and return pairs for at least five distinct instruments.\n'+
    'To calculate a feature on individual events before ranking, define event_signal(events) and return a Series with the native event index. The decision row carries its latest value in the event_signal column.\n':'')+
    'The label is the forward return over predictionHorizonMinutes; entry and exit rules set its holding period, not the factor.\n'+
    (context.researchDirection?'Use researchDirection to choose what to test. Check its conditions when writing and reviewing the factor. ':'')+
    'Field units are facts about this catalog selection only. Do not infer base quantity, quote notional, or other economic units from column names. If a formula requires a unit that is not documented, choose a unit-independent formula or report that dependency.\n'+
    'Use fields available at the time of the prediction. If a requested condition cannot be tested, explain why in the hypothesis or review. A historical market-cap filter, for example, needs market cap as it was known then.';
}
export function agentWriteError(headers:{origin?:string;browser?:string;authorization?:string;localHost:boolean},expected?:string){
  if(headers.origin!==undefined||headers.browser!==undefined)return 'WEB_READ_ONLY';
  if(!expected)return headers.localHost?null:'AGENT_AUTH_REQUIRED';
  const supplied=Buffer.from(headers.authorization??'');
  const wanted=Buffer.from('Bearer '+expected);
  return supplied.length===wanted.length&&timingSafeEqual(supplied,wanted)?null:'AGENT_AUTH_REQUIRED';
}
