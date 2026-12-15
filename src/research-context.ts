import {isDeepStrictEqual} from 'node:util';
import type {JSONType as JsonValue} from 'zod';
import type {EvaluationMode} from './method.ts';
import type {Coverage} from './driver.ts';
import type {DiscoveryControl} from './run-state.ts';
import {availableModes} from './design-feasibility.ts';

export const MAX_DIRECTION_LENGTH=4000;
export const askToBidTarget='quote.ask_to_bid';
export function isEvaluationMode(value:unknown):value is EvaluationMode{
  return value==='time_series'||value==='cross_sectional';
}
function invalid(field:string,reason:string,code='BAD_REQUEST'):never{
  throw Object.assign(Error(code),{field,reason});
}
function integer(value:unknown,field:string,min=1,max=Number.MAX_SAFE_INTEGER){
  if(typeof value!=='number'||!Number.isSafeInteger(value)||value<min||value>max)invalid(field,'INVALID_INTEGER');
  return value;
}
function text(value:unknown,field:string){
  if(typeof value!=='string'||!value.trim())invalid(field,'REQUIRED');
  return value.trim();
}
function flag(value:unknown,field:string){
  if(value===undefined)return false;
  if(typeof value!=='boolean')invalid(field,'BOOLEAN_REQUIRED');
  return value;
}
export function researchDirection(raw:unknown){
  if(raw===undefined)return '';
  if(typeof raw!=='string'||raw.length>MAX_DIRECTION_LENGTH)invalid('direction','INVALID_TEXT','INVALID_RESEARCH_DIRECTION');
  return raw.trim();
}

export type DecisionRoster={
  instruments:Record<string,([string,string]|[string,string,number])[]>;
  decisionClockNs?:string[];
  quoteAudit?:{maxAgeSeconds:number;entryDelaySeconds?:number;windowsNs:([string,string]|null)[]};
};
function unixNs(t:unknown):t is string{
  return typeof t==='string'&&/^(0|[1-9]\d{0,18})$/.test(t)&&BigInt(t)<=9223372036854775807n;
}
function validateRoster(value:unknown,mode?:EvaluationMode,labels?:string[]):asserts value is DecisionRoster{
  if(mode!=='cross_sectional')invalid('decisionRoster','CROSS_SECTIONAL_ONLY');
  if(!value||typeof value!=='object'||Array.isArray(value)||
    Object.keys(value).some(k=>k!=='instruments'&&k!=='decisionClockNs'&&k!=='quoteAudit'))invalid('decisionRoster','INVALID_ROSTER');
  const {instruments,decisionClockNs,quoteAudit}=value as DecisionRoster;
  if(!instruments||typeof instruments!=='object'||Array.isArray(instruments))invalid('decisionRoster','INVALID_ROSTER');
  for(const [id,ranges] of Object.entries(instruments)){
    if(!id||!Array.isArray(ranges))invalid('decisionRoster','INVALID_ROSTER');
    let end=0n;
    for(const pair of ranges){
      if(!Array.isArray(pair)||(pair.length!==2&&!(pair.length===3&&Number.isFinite(pair[2])))||
        !unixNs(pair[0])||!unixNs(pair[1])||
        BigInt(pair[0])<end||BigInt(pair[1])<=BigInt(pair[0]))invalid('decisionRoster','INVALID_INTERVAL');
      end=BigInt(pair[1]);
    }
  }
  if(decisionClockNs!==undefined&&(!labels||!Array.isArray(decisionClockNs)||decisionClockNs.length!==labels.length||
    decisionClockNs.some((t,i)=>!unixNs(t)||BigInt(t)<BigInt(labels[i])||
      (i+1<labels.length&&BigInt(t)>=BigInt(labels[i+1])))))invalid('decisionRoster','INVALID_DECISION_CLOCK');
  if(quoteAudit!==undefined){
    if(!labels||!decisionClockNs||!quoteAudit||typeof quoteAudit!=='object'||Array.isArray(quoteAudit)||
      Object.keys(quoteAudit).some(k=>k!=='maxAgeSeconds'&&k!=='entryDelaySeconds'&&k!=='windowsNs'))invalid('decisionRoster','INVALID_QUOTE_AUDIT');
    integer(quoteAudit.maxAgeSeconds,'decisionRoster');
    const {windowsNs,entryDelaySeconds}=quoteAudit;
    const delayNs=entryDelaySeconds===undefined?0n:BigInt(integer(entryDelaySeconds,'decisionRoster'))*1_000_000_000n;
    if(!Array.isArray(windowsNs)||windowsNs.length!==labels.length-1)invalid('decisionRoster','INVALID_QUOTE_AUDIT');
    for(const [i,pair] of windowsNs.entries()){
      if(pair===null)continue;
      if(!Array.isArray(pair)||pair.length!==2||!unixNs(pair[0])||!unixNs(pair[1])||
        BigInt(pair[0])<BigInt(decisionClockNs[i])||BigInt(pair[0])+delayNs>=BigInt(pair[1])||
        BigInt(pair[1])>=BigInt(labels[i+1]))invalid('decisionRoster','INVALID_QUOTE_WINDOW');
    }
  }
}

export const scopeFields=['start','end','horizon','data','fieldUnits','instrumentField','targetField',
  'decisionIntervalSeconds','maxQuoteAgeSeconds','maxLabelAgeSeconds','warmupSeconds','labelClockNs','decisionRoster'] as const;
const runFields=new Set<string>([...scopeFields,'id','preset','direction','seed','generations','parallel','plateauWindow',
  'maxCandidates','maxModelCalls','localFactorSearch','webResearch','parentRevisionIds','evaluationMode',
  'benchmarkComparisons','fixedReturnControlLag','singleModel','model','connection','effort','serviceTier']);

// Keep native Nautilus query options and nanosecond timestamp strings intact.
export function researchScope(raw:Record<string,unknown>,mode?:EvaluationMode){
  function timestamp(key:'start'|'end'){
    const value=raw[key];
    if(typeof value==='number'&&Number.isSafeInteger(value))return value;
    if(typeof value==='string'&&value.trim())return value.trim();
    invalid(key,'TIMESTAMP_REQUIRED','INVALID_DATES');
  }
  if(raw.data!==undefined&&(!raw.data||typeof raw.data!=='object'||Array.isArray(raw.data)))invalid('data','OBJECT_REQUIRED');
  const fieldUnits:Record<string,string>={};
  if(raw.fieldUnits!==undefined){
    if(!raw.fieldUnits||typeof raw.fieldUnits!=='object'||Array.isArray(raw.fieldUnits))invalid('fieldUnits','OBJECT_REQUIRED');
    for(const [field,unit] of Object.entries(raw.fieldUnits)){
      if(!field.trim()||field==='__proto__')invalid('fieldUnits','INVALID_FIELD');
      fieldUnits[field]=text(unit,'fieldUnits');
    }
  }
  const {labelClockNs,decisionRoster}=raw;
  const scheduledPanel=mode==='cross_sectional'&&labelClockNs!==undefined;
  const quotes=(!scheduledPanel&&mode!=='time_series')||raw.decisionIntervalSeconds!==undefined||raw.maxQuoteAgeSeconds!==undefined;
  if(scheduledPanel&&quotes)invalid('labelClockNs','QUOTE_CLOCK_CONFLICT');
  if(quotes&&labelClockNs!==undefined)invalid('labelClockNs','NATIVE_TIME_SERIES_ONLY');
  if(quotes&&mode!=='cross_sectional'&&raw.warmupSeconds!==undefined)invalid('warmupSeconds','NATIVE_TIME_SERIES_ONLY');
  if(labelClockNs!==undefined){
    const {data_cls='Bar'}=(raw.data??{}) as {data_cls?:string};
    if(!['Bar','bar','nautilus_trader.model.data:Bar'].includes(data_cls))invalid('labelClockNs','BAR_ONLY');
    if(raw.maxLabelAgeSeconds!==0)invalid('maxLabelAgeSeconds','EXACT_LABELS_REQUIRED');
    if(!Array.isArray(labelClockNs)||labelClockNs.length<2||labelClockNs.some((t,i)=>
      !unixNs(t)||(i>0&&BigInt(t)<=BigInt(labelClockNs[i-1]))))invalid('labelClockNs','INVALID_LABEL_CLOCK');
  }
  if(decisionRoster!==undefined)validateRoster(decisionRoster,mode,labelClockNs);
  const targetField=raw.targetField===undefined?undefined:text(raw.targetField,'targetField');
  if(scheduledPanel){
    if(targetField!=='close'&&targetField!=='bar.open_to_close')invalid('targetField','BAR_TARGET_REQUIRED');
  }else if(mode==='cross_sectional'){
    if(targetField!==undefined&&targetField!==askToBidTarget)invalid('targetField','TIME_SERIES_ONLY');
    if(raw.maxLabelAgeSeconds!==undefined)invalid('maxLabelAgeSeconds','TIME_SERIES_ONLY');
  }else if(targetField===askToBidTarget)invalid('targetField','CROSS_SECTIONAL_ONLY');
  const interval=raw.decisionIntervalSeconds===undefined?60:integer(raw.decisionIntervalSeconds,'decisionIntervalSeconds');
  return {
    start:timestamp('start'),end:timestamp('end'),horizon:integer(raw.horizon===undefined?5:raw.horizon,'horizon'),
    ...(raw.data!==undefined&&{data:raw.data as Record<string,JsonValue>}),
    ...(Object.keys(fieldUnits).length>0&&{fieldUnits}),
    ...(raw.instrumentField!==undefined&&{instrumentField:text(raw.instrumentField,'instrumentField')}),
    ...(targetField!==undefined&&{targetField}),
    ...(quotes&&{decisionIntervalSeconds:interval,
      maxQuoteAgeSeconds:raw.maxQuoteAgeSeconds===undefined?interval:integer(raw.maxQuoteAgeSeconds,'maxQuoteAgeSeconds')}),
    ...(raw.maxLabelAgeSeconds!==undefined&&{maxLabelAgeSeconds:integer(raw.maxLabelAgeSeconds,'maxLabelAgeSeconds',0)}),
    ...(raw.warmupSeconds!==undefined&&{warmupSeconds:integer(raw.warmupSeconds,'warmupSeconds')}),
    ...(labelClockNs!==undefined&&{labelClockNs:labelClockNs as string[]}),
    ...(decisionRoster!==undefined&&{decisionRoster}),
  };
}

export function runAdmission(raw:Record<string,unknown>){
  if(!raw||typeof raw!=='object'||Array.isArray(raw))invalid('request','OBJECT_REQUIRED');
  for(const key of Object.keys(raw))if(!runFields.has(key))invalid(key,'UNKNOWN_FIELD');
  const {id,preset='minute',seed=42,generations=3,evaluationMode,benchmarkComparisons,parentRevisionIds:ids=[]}=raw;
  if(typeof id!=='string'||!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(id))invalid('id','INVALID_UUID');
  if(preset!=='paper'&&preset!=='minute')invalid('preset','UNKNOWN_PRESET');
  if(preset==='paper'){
    for(const key of ['parallel','plateauWindow'])if(raw[key]!==undefined)invalid(key,'MINUTE_ONLY');
  }
  if(evaluationMode!==undefined&&!isEvaluationMode(evaluationMode))invalid('evaluationMode','UNKNOWN_MODE');
  if(benchmarkComparisons!==undefined&&benchmarkComparisons!=='all')invalid('benchmarkComparisons','UNKNOWN_COMPARISON');
  if(!Array.isArray(ids)||ids.length>32||ids.some(id=>typeof id!=='string'||!id.trim()||id.length>512))
    invalid('parentRevisionIds','INVALID_REVISION_IDS');
  if(raw.connection!==undefined&&raw.model===undefined)invalid('connection','MODEL_REQUIRED');
  const scope=researchScope(raw,evaluationMode);
  return {
    id,preset,...scope,data:{data_cls:'nautilus_trader.model.data:Bar',...scope.data},
    direction:researchDirection(raw.direction),seed:integer(seed,'seed',Number.MIN_SAFE_INTEGER),
    generations:integer(generations,'generations'),maxCandidates:integer(raw.maxCandidates,'maxCandidates'),
    maxModelCalls:integer(raw.maxModelCalls,'maxModelCalls'),
    webResearch:flag(raw.webResearch,'webResearch'),localFactorSearch:flag(raw.localFactorSearch,'localFactorSearch'),
    ...(raw.parallel!==undefined&&{parallel:integer(raw.parallel,'parallel')}),
    ...(raw.plateauWindow!==undefined&&{plateauWindow:integer(raw.plateauWindow,'plateauWindow',0)}),
    ...(ids.length>0&&{parentRevisionIds:[...new Set<string>(ids)]}),
    ...(evaluationMode&&{evaluationMode}),
    ...(benchmarkComparisons&&{benchmarkComparisons:'all' as const}),
    ...(raw.fixedReturnControlLag!==undefined&&{fixedReturnControlLag:integer(raw.fixedReturnControlLag,'fixedReturnControlLag',2,256)}),
    ...(flag(raw.singleModel,'singleModel')&&{singleModel:true}),
    ...(raw.model!==undefined&&{model:text(raw.model,'model')}),
    ...(raw.connection!==undefined&&{connection:text(raw.connection,'connection')}),
    ...(raw.effort!==undefined&&{effort:text(raw.effort,'effort')}),
    ...(raw.serviceTier!==undefined&&{serviceTier:raw.serviceTier===null?null:text(raw.serviceTier,'serviceTier')}),
  };
}

export function sameRunAdmission(a:Record<string,unknown>|undefined,b:Record<string,unknown>){
  return !!a&&isDeepStrictEqual(a,b);
}
type CatalogSelection={data_cls?:string;identifiers?:unknown[]};
export function researchDataSource(data:CatalogSelection){
  // The full query belongs to the catalog and run report. A model needs the
  // market and input schema, without an unbounded file or instrument listing.
  const {data_cls='nautilus_trader.model.data:Bar',identifiers:ids}=data;
  if(!Array.isArray(ids)||ids.length<=12)return {data_cls,...(Array.isArray(ids)&&{identifiers:ids})};
  const suffix=data_cls==='nautilus_trader.model.data:Bar'&&typeof ids[0]==='string'&&
    ids[0].match(/-\d+-[A-Z_]+-[A-Z_]+-(?:EXTERNAL|INTERNAL)$/)?.[0];
  return {data_cls,instrumentOrBarTypeCount:ids.length,
    ...(suffix&&ids.every(id=>typeof id==='string'&&id.endsWith(suffix))&&{barSpecification:suffix.slice(1)})};
}
type PromptInputs={
  direction?:unknown;horizon?:unknown;data?:CatalogSelection;dataSource?:ReturnType<typeof researchDataSource>;
  medianPositiveNativeGapSeconds?:number|null;discoveryControls?:DiscoveryControl[];preflightFacts?:Coverage['preflightFacts'];
  featureColumns?:string[];fieldUnits?:Record<string,string>;fieldCatalog?:Coverage['fieldCatalog'];instrumentField?:unknown;targetField?:unknown;
  evaluationMode?:EvaluationMode;decisionIntervalSeconds?:number;maxQuoteAgeSeconds?:number;maxLabelAgeSeconds?:number;
  warmupSeconds?:number;warmupRows?:number;inputStartNs?:string;labelClockNs?:string[];decisionRoster?:DecisionRoster;
  instruments?:number;labelRows?:number;decisionLabelRows?:number;discoveryWindow?:{startNs:string;endExclusiveNs:string};
};

export const researchInputs='Research inputs';
export function researchPromptContext(input:PromptInputs={},mode=input.evaluationMode,includeDirection=true){
  if(!mode){
    const modes=availableModes(input);
    if(modes.length===1)mode=modes[0];
  }
  const series=mode!=='cross_sectional',panel=mode!=='time_series';
  const scheduledPanel=mode==='cross_sectional'&&!!input.labelClockNs;
  const roster=input.decisionRoster;
  const retimed=scheduledPanel&&!!roster?.decisionClockNs;
  const source=input.dataSource??(input.data&&researchDataSource(input.data));
  const native=series||scheduledPanel;
  const askToBid=!native&&input.targetField===askToBidTarget;
  const selected=mode&&input.fieldCatalog?.[mode];
  const catalog=mode?selected:input.fieldCatalog;
  const fields=selected?.native??input.featureColumns;
  const units=input.fieldUnits;
  const valued=selected?.derived.includes('roster_value');
  const exposed=selected?[...selected.index,...selected.native,...selected.derived.filter(k=>k==='roster_value'||!Object.values(selected.aliases).includes(k))]:fields;
  const fieldUnits=units&&Object.fromEntries((exposed??Object.keys(units)).flatMap(name=>{
    const alias=selected?.aliases[name];
    const source=valued&&alias==='roster_value'?name:alias??name;
    return Object.hasOwn(units,source)?[[name,units[source]]]:[];
  }));
  const context={
    ...(includeDirection&&{researchDirection:researchDirection(input.direction)||null}),
    evaluationMode:mode,...(input.labelClockNs?{labelClockCount:input.labelClockNs.length,
      maximumHorizonMinutes:input.horizon}:{predictionHorizonMinutes:input.horizon}),discoveryWindow:input.discoveryWindow,
    catalogQuery:roster&&source&&'identifiers' in source?
      {data_cls:source.data_cls,instrumentOrBarTypeCount:source.identifiers?.length}:source,
    ...(roster&&{decisionRoster:{instrumentCount:Object.keys(roster.instruments).length,
      ...(roster.decisionClockNs&&{decisionClockCount:roster.decisionClockNs.length})}}),
    instruments:input.instruments,medianPositiveNativeGapSeconds:input.medianPositiveNativeGapSeconds,...(catalog?{fieldCatalog:catalog}:{featureColumns:fields}),instrumentField:input.instrumentField,
    fieldUnits,
    ...(series&&{labelRows:input.labelRows}),
    ...((native||askToBid)&&{targetField:input.targetField}),
    ...(native&&{maxLabelAgeSeconds:input.maxLabelAgeSeconds}),
    ...(input.warmupSeconds&&{warmupSeconds:input.warmupSeconds,warmupRows:input.warmupRows,inputStartNs:input.inputStartNs}),
    ...(panel&&!scheduledPanel&&{decisionIntervalSeconds:input.decisionIntervalSeconds,maxQuoteAgeSeconds:input.maxQuoteAgeSeconds}),
    ...(panel&&{decisionLabelRows:input.decisionLabelRows}),
  };
  const lines=[researchInputs,JSON.stringify(context)];
  if(input.discoveryWindow)lines.push(
    'The platform applies discoveryWindow when selecting data and runs the same formula on later dates. Never use the discovery boundaries as signal inputs or eligibility cutoffs. Keep recurring session rules and explicitly requested calendar exceptions. Reject a formula or implementation that would abstain simply because discovery ended.');
  const controls=includeDirection&&input.discoveryControls?.filter(c=>!mode||c.mode===mode);
  if(controls&&controls.length)lines.push(
    'Discovery-only controls with raw signs. Try an omitted source of information at this same decision time. Explain why its effect might last beyond the first price update.'+
    (scheduledPanel?'':' The evaluator checks delay separately.')+' Do not copy, flip or tune a control to these scores.',
    JSON.stringify({discoveryControls:controls}));
  if(series)lines.push('time_series compares each stream with its own forward returns. ts is receipt time in UTC nanoseconds. Native events keep receipt order, including ties.');
  if(roster)lines.push('The dated roster limits participation at each decision before ranking. Native history and future labels remain on the same instrument across roster gaps. Panel lags count eligible decisions.');
  if(valued)lines.push('df.roster_value is the numeric value supplied for the active membership interval at this decision. It is missing on unvalued intervals and unavailable to native event functions. Use it only in the panel and omit it from inputs.fields.');
  if(input.labelClockNs)lines.push((retimed?
    'Decisions use the supplied decision clock. In factor(df), df.ts is the decision time and df.ts_init is the assigned exact Bar release at or before that time. In event_signal_ functions, events.ts remains the native release time. The horizon is measured between releases. ':
    scheduledPanel?'Decisions use exact scheduled Bar releases. ':'Only labels use the exact UTC schedule. ')+
    'A scheduled Bar needs its immediate scheduled successor for the same instrument and bar type within maximumHorizonMinutes. Missing successors stay unpriced. '+
    (scheduledPanel?'The schedule does not specify trades.':'The schedule does not filter inputs or specify trades.'));
  if(input.warmupSeconds)lines.push('Each scoring window can use up to warmupSeconds of earlier native history for calculations and input eligibility. These earlier rows are unscored. History may be shorter for individual streams.'+
    (native?'':' Only event_signal_ functions see earlier history. Quote panel lags start with the scoring window.'));
  if(native&&input.targetField==='bar.open_to_close')lines.push('The target is the selected future bar’s close divided by its own open minus one. It excludes the gap from the current close. Current price controls use close. The target is not a feature or an execution price.');
  if(scheduledPanel&&input.targetField==='close')lines.push('The target is the next scheduled close divided by the current close minus one, including any gap.');
  if(panel)lines.push('cross_sectional compares at least five instruments at each UTC decision time ts (ns). '+
    (scheduledPanel?(retimed?'':'Only Bars with ts_init equal to ts participate. ')+
    'Missing releases are never carried forward. Rank before checking future availability. Panel lags count each instrument’s eligible scheduled releases. Native histories can include off-schedule Bars. The fixed-minute delay check is unavailable.':
    'Each decision row pairs the latest native features with a fresh quote. The three prices are always present together: finite 0 < quote_bid <= quote_ask and quote_mid computed from both. quote_spread subtracts ask minus bid before float conversion, preserving equal tick widths. Direct subtraction of float prices can change ties and is appropriate for explicit comparisons with earlier formulas. Displayed quote_bid_size and quote_ask_size must be finite and positive when supplied. quote_ts is availability and quote_event_ts is event time (UTC ns). Require quote_event_ts <= quote_ts <= ts and both ages within maxQuoteAgeSeconds. Last arrival wins ties. Invalid latest quotes omit the row without fallback. Lags can be missing during warm-up. Snapshots do not show intervening order flow. Quote freshness does not imply native feature freshness. '+
    (askToBid?'The target is future fresh bid / current ask − 1 before depth, fill risk and commissions. Never condition eligibility or ranking on future outcomes or their availability.':'Returns use fresh midpoints.'))+
    ' For separate native histories define event_signal_<name>(events) functions. Read each latest value as df.event_signal_<name> at decisions. List the source fields only.'+
    ' Native minHistory is applied before factor(df) receives eligible decisions. A full n-row window inside factor still needs n eligible decisions per instrument. Mark its initial cumsum(1) < n as warm-up with abstain=true and a NaN factor.');
  lines.push('Use only observations available then. Lags count available rows. A typical positive native gap is descriptive. Tied timestamps and session gaps preclude exact conversions to elapsed time. Return one signal vector. A DataFrame with factor and abstain is valid: factor is the sole signal, abstain is a Boolean exclusion mask. Known exclusions require abstain=true and a NaN factor. Missing inputs alone require abstain=false and a NaN factor. Units apply to this selection only. Flag any missing data or units needed to test the hypothesis.');
  return lines.join('\n');
}
