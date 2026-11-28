import {timingSafeEqual} from 'node:crypto';
import {isDeepStrictEqual} from 'node:util';
import type {EvaluationMode} from './method.ts';

export const MAX_DIRECTION_LENGTH=4000;
const settings=['preset','start','end','horizon','seed','provider','model','thinking','speed','parallel','generations','plateauWindow'] as const;
export function isEvaluationMode(value:unknown):value is EvaluationMode{
  return value==='time_series'||value==='cross_sectional';
}
export function researchDirection(raw:unknown){
  if(raw===undefined||raw===null)return '';
  if(typeof raw!=='string'||raw.length>MAX_DIRECTION_LENGTH)throw Error('INVALID_RESEARCH_DIRECTION');
  return raw.trim();
}
export function runAdmission(raw:Record<string,unknown>){
  const result:Record<string,unknown>={direction:researchDirection(raw.direction)};
  if(raw.evaluationMode!==undefined){
    if(!isEvaluationMode(raw.evaluationMode))throw Error('BAD_REQUEST');
    result.evaluationMode=raw.evaluationMode;
  }
  if(raw.data!==undefined){
    if(raw.data===null||typeof raw.data!=='object'||Array.isArray(raw.data))throw Error('BAD_REQUEST');
    result.data=raw.data;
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
  for(const key of settings){
    const val=raw[key];
    if(val===undefined)continue;
    if(val!==null&&typeof val!=='string'&&typeof val!=='number')throw Error('BAD_REQUEST');
    result[key]=val;
  }
  return result;
}
export function sameRunAdmission(a:Record<string,unknown>|undefined,b:Record<string,unknown>){
  // Older runs have no stored request. Keep their IDs reserved and never restart them.
  return !a||isDeepStrictEqual(a,b);
}
type CatalogSelection={data_cls?:string;identifiers?:unknown[]};
export function researchDataSource(data:CatalogSelection){
  // The full query belongs to the catalog and run report. A model needs the
  // market and input schema, without an unbounded file or instrument listing.
  const ids=data.identifiers;
  return {data_cls:data.data_cls??'nautilus_trader.model.data:Bar',
    ...(Array.isArray(ids)?(ids.length<=12?{identifiers:ids}:{instrumentOrBarTypeCount:ids.length}):{})};
}
export function researchPromptContext(input:{direction?:unknown;horizon?:unknown;barSpec?:unknown;data?:CatalogSelection;dataSource?:ReturnType<typeof researchDataSource>;featureColumns?:string[];instrumentField?:unknown;targetField?:unknown;evaluationMode?:EvaluationMode;decisionIntervalSeconds?:number;maxQuoteAgeSeconds?:number;instruments?:number;labelRows?:number;decisionLabelRows?:number}={}){
  const dataSource=input.dataSource??(input.data&&researchDataSource(input.data));
  const aligned=input.decisionIntervalSeconds!==undefined;
  const context={
    objective:aligned?'Test whether the factor predicts subsequent returns in its declared evaluation mode.':
      'Test whether factor scores at each timestamp relate to subsequent per-instrument returns across the available instruments.',
    predictionHorizonMinutes:Number.isSafeInteger(input.horizon)&&Number(input.horizon)>0?input.horizon:null,
    ...(aligned?{evaluationMode:input.evaluationMode,instruments:input.instruments,labelRows:input.labelRows}:{}),
    ...(aligned&&input.evaluationMode!=='time_series'?{decisionIntervalSeconds:input.decisionIntervalSeconds,
      maxQuoteAgeSeconds:input.maxQuoteAgeSeconds,decisionLabelRows:input.decisionLabelRows}:{}),
    ...(dataSource?{catalogQuery:dataSource}:{sourceBars:input.barSpec??null}),
    featureColumns:input.featureColumns??(input.barSpec?['open','high','low','close','volume']:null),
    ...(input.instrumentField?{instrumentField:input.instrumentField}:{}),
    targetField:input.targetField??null,
    researchDirection:typeof input.direction==='string'&&input.direction.trim()?input.direction.trim():null,
  };
  return 'Run research context (JSON): '+JSON.stringify(context)+'\n'+
    (aligned&&input.evaluationMode!=='cross_sectional'?'Use time_series to predict an instrument’s own return, even when applying the signal to many instruments. factor(df) receives every native event in receipt order, including repeated observations.\n':'')+
    (aligned&&input.evaluationMode!=='time_series'?
    'Use cross_sectional to rank instruments at common decisions. A scored decision needs at least five distinct instruments. factor(df) receives one row per available instrument at each decision, with its latest native features and fresh quote_bid, quote_ask, quote_mid and receipt time quote_ts. Labels are forward quote-midpoint returns.\n'+
    'For an event-level feature before ranking, define event_signal(events) returning a Series aligned to the native events. Its latest value is supplied in the decision frame’s event_signal column.\n':'')+
    'Apply the research direction to the hypothesis, generated code and review when present. A prediction horizon is the scoring label interval, not a holding period. Do not equate statistical scores to trading results. Keep the actual data contract. Do not assume unprovided features (including historical market cap), invent data or relax causality. If a constraint cannot be evaluated, say so in the relevant hypothesis or review.';
}
export function agentWriteError(headers:{origin?:string;browser?:string;authorization?:string;localHost:boolean},expected?:string){
  if(headers.origin!==undefined||headers.browser!==undefined)return 'WEB_READ_ONLY';
  if(!expected)return headers.localHost?null:'AGENT_AUTH_REQUIRED';
  const supplied=Buffer.from(headers.authorization??'');
  const wanted=Buffer.from('Bearer '+expected);
  return supplied.length===wanted.length&&timingSafeEqual(supplied,wanted)?null:'AGENT_AUTH_REQUIRED';
}
