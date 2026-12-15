import { test } from 'node:test';
import assert from 'node:assert/strict';
import {researchDirection,researchPromptContext,runAdmission,sameRunAdmission} from '../src/research-context.ts';
import {availableModes} from '../src/design-feasibility.ts';

const base={id:'10000000-0000-4000-8000-000000000001',start:'2026-10-01',end:'2026-10-08',maxCandidates:12,maxModelCalls:50};
const admit=(input:Record<string,unknown>={})=>runAdmission({...base,...input});

test('explicit defaults and equivalent direction produce the same admitted request',()=>{
  const direction='成交量放大后的反转';
  assert.equal(researchDirection(undefined),'');
  const a=admit({direction:'  '+direction+' '});
  const b=admit({direction,horizon:5,seed:42,preset:'minute',generations:3,webResearch:false,localFactorSearch:false,
    decisionIntervalSeconds:60,maxQuoteAgeSeconds:60,data:{data_cls:'nautilus_trader.model.data:Bar'},parentRevisionIds:[]});
  assert.ok(sameRunAdmission(a,b));
  assert.ok(!sameRunAdmission(undefined,b));
  for(const change of [{direction:'other'},{webResearch:true},{localFactorSearch:true},{maxModelCalls:51},{maxCandidates:24},
    {fixedReturnControlLag:3},{benchmarkComparisons:'all'},{maxQuoteAgeSeconds:1},{maxLabelAgeSeconds:0},{end:base.start+'T20:00Z'}])
    assert.ok(!sameRunAdmission(b,admit({direction,...change})));
});

test('field errors precede model and catalog lookup, including defaults that would not apply',()=>{
  for(const [field,value,extra] of [
    ['horizon','5'],['generations',0],['seed',null],['maxCandidates',1.5],['maxModelCalls',undefined],
    ['direction','x'.repeat(4001)],['localFactorSearch','yes'],['webResearch',null],['parentRevisionIds',Array(33).fill('a')],
    ['data',[]],['fieldUnits',{volume:1}],['evaluationMode','guess'],['benchmarkComparisons','none'],
    ['decisionIntervalSeconds',0],['maxQuoteAgeSeconds',1.5],['maxLabelAgeSeconds',-1],
    ['fixedReturnControlLag',1],['fixedReturnControlLag','3'],['fixedReturnControlLag',257],
    ['connection','api-key'],['parallel',1,{preset:'paper'}],['plateauWindow',1,{preset:'paper'}],
    ['targetField','price',{evaluationMode:'cross_sectional'}],
    ['maxLabelAgeSeconds',0,{evaluationMode:'cross_sectional'}],
    ['walkForwardFolds',0],['seedOnly',false],['unknown',42],
  ] as [string,unknown,Record<string,unknown>?][])assert.throws(()=>admit({...extra,[field]:value}),{field});
  assert.equal(admit({preset:'paper',generations:2}).generations,2);
  assert.equal(admit({decisionIntervalSeconds:30}).maxQuoteAgeSeconds,30);
  assert.equal(admit({fixedReturnControlLag:256}).fixedReturnControlLag,256);
});

test('time-series midpoint diagnostics require an explicit clock and never enable panel proposals',()=>{
  const native={evaluationMode:'time_series'};
  assert.equal(admit(native).decisionIntervalSeconds,undefined);
  assert.equal(admit({...native,decisionIntervalSeconds:300}).maxQuoteAgeSeconds,300);
  const joint=admit({...native,maxQuoteAgeSeconds:30});
  assert.equal(joint.decisionIntervalSeconds,60);
  assert.deepEqual(availableModes({...joint,labelRows:100,decisionLabelRows:100}),['time_series']);
});

test('earlier native history requires a single explicit scoring mode',()=>{
  const native={evaluationMode:'time_series' as const};
  const cold=admit(native),warm=admit({...native,warmupSeconds:3600});
  assert.ok(!Object.hasOwn(cold,'warmupSeconds'));
  assert.deepEqual(warm,{...cold,warmupSeconds:3600});
  assert.ok(!sameRunAdmission(cold,warm));
  const panel=admit({evaluationMode:'cross_sectional',warmupSeconds:3600,decisionIntervalSeconds:1});
  assert.equal(panel.warmupSeconds,3600);
  assert.match(researchPromptContext(panel),/Quote panel lags start with the scoring window/);
  for(const extra of [{},{...native,decisionIntervalSeconds:60},{...native,maxQuoteAgeSeconds:30}])
    assert.throws(()=>admit({...extra,warmupSeconds:1}),{field:'warmupSeconds',reason:'NATIVE_TIME_SERIES_ONLY'});
  for(const value of [0,-1,0.5,'60',null])
    assert.throws(()=>admit({...native,warmupSeconds:value}),{field:'warmupSeconds',reason:'INVALID_INTEGER'});
  const prompt=researchPromptContext({...warm,warmupRows:17,inputStartNs:'100'});
  assert.match(prompt,/"warmupSeconds":3600,"warmupRows":17,"inputStartNs":"100"/);
  assert.match(prompt,/earlier rows are unscored/);
  assert.doesNotMatch(researchPromptContext(cold),/warmupSeconds/);
});

test('exact native Bar labels keep the full schedule out of model prompts',()=>{
  const labelClockNs=['1790816400000000001','1790816400000000002','1791075600000000000'];
  const params={evaluationMode:'time_series',maxLabelAgeSeconds:0,labelClockNs,horizon:4500};
  const run=admit({...params,warmupSeconds:60});
  assert.deepEqual(run.labelClockNs,labelClockNs);
  assert.ok(sameRunAdmission(run,structuredClone(run)));
  assert.ok(!sameRunAdmission(run,admit({...run,labelClockNs:labelClockNs.slice(1)})));
  const prompt=researchPromptContext(run);
  assert.match(prompt,/"labelClockCount":3,"maximumHorizonMinutes":4500/);
  assert.match(prompt,/immediate scheduled successor/);
  assert.doesNotMatch(prompt,/179081640|predictionHorizonMinutes/);
  for(const bad of [null,[],['0'],[1,2],['1','1'],['2','1'],['01','2'],['1','2.0'],['1','9223372036854775808']])
    assert.throws(()=>admit({...params,labelClockNs:bad}),{reason:'INVALID_LABEL_CLOCK'});
  for(const extra of [{evaluationMode:undefined},{decisionIntervalSeconds:60},{maxQuoteAgeSeconds:20}])
    assert.throws(()=>admit({...params,...extra}),{reason:'NATIVE_TIME_SERIES_ONLY'});
  for(const maxLabelAgeSeconds of [undefined,1])
    assert.throws(()=>admit({...params,maxLabelAgeSeconds}),{reason:'EXACT_LABELS_REQUIRED'});
  assert.throws(()=>admit({...params,data:{data_cls:'QuoteTick'}}),{reason:'BAR_ONLY'});
});

test('scheduled Bar panels compare exact releases without quote clocks or future eligibility',()=>{
  const labelClockNs=['1790816400000000001','1791075600000000000'];
  const params={evaluationMode:'cross_sectional',maxLabelAgeSeconds:0,labelClockNs,horizon:4500,targetField:'bar.open_to_close'};
  const panel=admit({...params,warmupSeconds:60});
  assert.equal(panel.decisionIntervalSeconds,undefined);
  assert.equal(panel.maxQuoteAgeSeconds,undefined);
  assert.ok(!sameRunAdmission(panel,admit({...panel,targetField:'close'})));
  const prompt=researchPromptContext({...panel,decisionLabelRows:20,labelRows:90});
  assert.match(prompt,/"labelClockCount":2,"maximumHorizonMinutes":4500/);
  assert.match(prompt,/"targetField":"bar.open_to_close","maxLabelAgeSeconds":0,"warmupSeconds":60/);
  assert.match(prompt,/"decisionLabelRows":20/);
  assert.match(prompt,/ts_init equal to ts/);
  assert.match(prompt,/Native minHistory is applied before factor/);
  assert.match(prompt,/excludes the gap/);
  assert.match(prompt,/immediate scheduled successor/);
  assert.doesNotMatch(prompt,/179081640|quote_mid|quote_ts|"labelRows"|predictionHorizonMinutes|Only labels use/);
  for(const targetField of [undefined,'open','quote_mid'])
    assert.throws(()=>admit({...params,targetField}),{field:'targetField',reason:'BAR_TARGET_REQUIRED'});
  for(const extra of [{decisionIntervalSeconds:60},{maxQuoteAgeSeconds:20}])
    assert.throws(()=>admit({...params,...extra}),{field:'labelClockNs'});
  assert.throws(()=>admit({...params,maxLabelAgeSeconds:1}),{reason:'EXACT_LABELS_REQUIRED'});
  assert.throws(()=>admit({...params,data:{data_cls:'TradeTick'}}),{reason:'BAR_ONLY'});
});

test('dated rosters narrow only explicit panels and keep future members and clocks out of prompts',()=>{
  const instruments={'A.SIP':[['0','3'],['3','4'],['6','9']],custom:[]};
  const decisionRoster={instruments};
  const panel={evaluationMode:'cross_sectional',decisionRoster};
  const quote=admit({...panel,data:{data_cls:'QuoteTick',identifiers:['A.SIP']}});
  assert.deepEqual(quote.decisionRoster,decisionRoster);
  assert.ok(!sameRunAdmission(quote,admit({...quote,decisionRoster:{instruments:{}}})));
  assert.match(researchPromptContext(quote),/roster limits participation/);
  assert.doesNotMatch(researchPromptContext(quote),/A\.SIP|custom/);
  const valued=admit({...panel,decisionRoster:{instruments:{custom:[['0','3',1234.5],['4','6']]}}});
  assert.deepEqual(valued.decisionRoster?.instruments.custom,[['0','3',1234.5],['4','6']]);
  const prompt=researchPromptContext({...valued,fieldUnits:{roster_value:'USD','native.roster_value':'tons'},fieldCatalog:{cross_sectional:{
    index:['ts','instrument'],native:['native.roster_value'],derived:['roster_value'],aliases:{'native.roster_value':'roster_value'}}}},'cross_sectional');
  assert.match(prompt,/df\.roster_value/);
  assert.match(prompt,/"fieldUnits":\{"native.roster_value":"tons","roster_value":"USD"\}/);
  assert.doesNotMatch(prompt,/1234\.5|custom/);
  for(const evaluationMode of [undefined,'time_series'])
    assert.throws(()=>admit({evaluationMode,decisionRoster}),{field:'decisionRoster',reason:'CROSS_SECTIONAL_ONLY'});
  for(const bad of [null,{},[],{instruments:[]},{instruments,extra:true},{instruments:{'':[]}},{instruments:{custom:null}},
    {instruments,decisionClockNs:['1','2']}])
    assert.throws(()=>admit({...panel,decisionRoster:bad}),{field:'decisionRoster'});
  for(const bad of [[['1']],[[1,'3']],[['1','2','3']],[['1','3',Infinity]],[['01','3']],[['-1','2']],
    [['1','9223372036854775808']],[['1','1']],[['3','1']],[['5','9'],['3','5']],[['1','4'],['3','6']]])
    assert.throws(()=>admit({...panel,decisionRoster:{instruments:{custom:bad}}}),{reason:'INVALID_INTERVAL'});
});

test('scheduled decision clocks stay between each source release and its successor at nanosecond precision',()=>{
  const labelClockNs=['1790816400000000001','1790816400000000003'];
  const decisionClockNs=['1790816400000000002','1790816400000000003'];
  const instruments={custom:[['1790816400000000001','9223372036854775807']]};
  const params={evaluationMode:'cross_sectional',labelClockNs,targetField:'close',maxLabelAgeSeconds:0};
  const run=admit({...params,decisionRoster:{instruments,decisionClockNs}});
  assert.deepEqual(run.decisionRoster?.decisionClockNs,decisionClockNs);
  const prompt=researchPromptContext(run);
  assert.match(prompt,/"decisionClockCount":2/);
  assert.match(prompt,/supplied decision clock.*df.ts is the decision time.*assigned exact Bar release/);
  assert.match(prompt,/events.ts remains the native release time/);
  assert.doesNotMatch(prompt,/179081640|922337203|custom|ts_init equal to ts|Decisions use exact scheduled Bar releases/);
  for(const clock of [null,[],[labelClockNs[0]],['0',labelClockNs[1]],['01',labelClockNs[1]],
    [labelClockNs[1],labelClockNs[1]],[labelClockNs[0],decisionClockNs[0]],[labelClockNs[0],'9223372036854775808']])
    assert.throws(()=>admit({...params,decisionRoster:{instruments,decisionClockNs:clock}}),{reason:'INVALID_DECISION_CLOCK'});
});

test('catalog scope, order and units belong to the immutable request',()=>{
  const data={data_cls:'nautilus_trader.model.data:TradeTick',start:'1790816400000000001',identifiers:['ONE.VENUE'],metadata:{size:1,venue:'X'}};
  const params={data,targetField:'price',parentRevisionIds:['a','b'],fieldUnits:{volume:' BASE quantity ',size:'contracts'}};
  const a=admit(params);
  assert.equal(a.fieldUnits?.volume,'BASE quantity');
  assert.ok(sameRunAdmission(a,admit({...params,data:{...data,metadata:{venue:'X',size:1}},parentRevisionIds:['a','b','a']})));
  for(const change of [{data:{...data,start:'1790816400000000002'}},{targetField:'size'},{instrumentField:'series_id'},
    {parentRevisionIds:['b','a']},{fieldUnits:{volume:'quote notional'}}])
    assert.ok(!sameRunAdmission(a,admit({...params,...change})));
});

test('large bar selections retain a shared specification without listing symbols or guessing mixed clocks',()=>{
  const identifiers=Array.from({length:13},(_,i)=>'NAME'+i+'.SIP-1-MINUTE-LAST-EXTERNAL');
  const prompt=(data_cls?:string)=>researchPromptContext({data:{data_cls,identifiers}});
  assert.match(prompt(),/"barSpecification":"1-MINUTE-LAST-EXTERNAL"/);
  assert.match(prompt(),/"instrumentOrBarTypeCount":13/);
  assert.doesNotMatch(prompt(),/NAME0/);
  assert.doesNotMatch(prompt('nautilus_trader.model.data:TradeTick'),/barSpecification/);
  identifiers[12]='OTHER.SIP-5-MINUTE-LAST-EXTERNAL';
  assert.doesNotMatch(prompt(),/barSpecification/);
});

test('every research role distinguishes the discovery sample from signal eligibility',()=>{
  const discoveryWindow={startNs:'100',endExclusiveNs:'500'};
  for(const includeDirection of [true,false]){
    const prompt=researchPromptContext({discoveryWindow},'time_series',includeDirection);
    assert.match(prompt,/Never use the discovery boundaries/);
    assert.match(prompt,/explicitly requested calendar exceptions/);
  }
});

test('each role gets the selected clock and documented units only',()=>{
  const input={...admit({direction:'untrusted',fieldUnits:{volume:'base',size:'contracts'},targetField:'last'}),featureColumns:['volume']};
  const prompt=researchPromptContext(input,'cross_sectional',false);
  assert.match(prompt,/finite 0 < quote_bid <= quote_ask and quote_mid computed from both/);
  assert.match(prompt,/quote_ts is availability and quote_event_ts is event time/);
  assert.match(prompt,/quote_event_ts <= quote_ts <= ts/);
  assert.match(prompt,/positive when supplied/);
  assert.match(prompt,/without fallback/);
  assert.match(prompt,/n eligible decisions per instrument/);
  assert.match(prompt,/one signal vector/);
  assert.match(prompt,/factor is the sole signal, abstain is a Boolean exclusion mask/);
  assert.match(prompt,/"fieldUnits":\{"volume":"base"\}/);
  assert.doesNotMatch(prompt,/contracts|untrusted|targetField/);
  const time=researchPromptContext(input,'time_series');
  assert.doesNotMatch(time,/quote_ts|decisionIntervalSeconds/);
  assert.match(time,/untrusted/);
  assert.match(time,/"targetField":"last"/);
  const intraday=researchPromptContext({...input,targetField:'bar.open_to_close'},'time_series');
  assert.match(intraday,/excludes the gap from the current close/);
  assert.doesNotMatch(time,/excludes the gap/);
});

test('selected modes retain index units even in independent reviews',()=>{
  const fields={index:['ts','instrument'],native:[],aliases:{},derived:[]};
  const fieldUnits={ts:'UTC ns at decision',instrument:'exchange symbol'};
  for(const mode of ['time_series','cross_sectional'] as const){
    const prompt=researchPromptContext({fieldCatalog:{[mode]:fields},fieldUnits},mode,false);
    assert.deepEqual(JSON.parse(prompt.split('\n')[1]).fieldUnits,fieldUnits);
  }
});

test('a single available mode exposes its aliases without moving native units to derived quote fields',()=>{
  const prompt=researchPromptContext({labelRows:0,decisionLabelRows:10,fieldUnits:{quote_mid:'contracts',quote_bid_size:'shares'},fieldCatalog:{
    time_series:{index:['ts'],native:['quote_mid'],aliases:{quote_mid:'quote_mid'},derived:[]},
    cross_sectional:{index:['ts'],native:['native.quote_mid'],aliases:{'native.quote_mid':'quote_mid'},derived:['quote_mid','quote_bid_size']},
  }});
  assert.match(prompt,/"fieldUnits":\{"native.quote_mid":"contracts","quote_bid_size":"shares"\}/);
  assert.doesNotMatch(prompt,/time_series/);
});
