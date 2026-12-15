import assert from 'node:assert/strict';
import test from 'node:test';
import {availableModes,designFeasibility} from '../src/design-feasibility.ts';
import {readDesign,readImplementation,readReview} from '../src/candidate-prompts.ts';
import {WorkflowError} from '../src/agent.ts';

const native={native:['close'],index:['ts','instrument'],derived:[],aliases:{}};
const cross={...native,native:['close','native.quote_bid'],derived:['quote_bid','quote_ts','event_signal'],aliases:{'native.quote_bid':'quote_bid'}};
const catalog={fieldCatalog:{time_series:native,cross_sectional:cross},labelRows:10,decisionLabelRows:100};
test('clock, baseline and allowed columns come from the prepared branch, including index and renamed native fields',()=>{
  const fields=['ts','quote_ts','native.quote_bid','instrument'];
  assert.deepEqual(designFeasibility(catalog,'cross_sectional',fields,'baseline','exploratory'),{plan:{
    mode:'cross_sectional',expectedDirection:'exploratory',clock:'decisions',method:'aligned_baseline',baselineId:'baseline',fields,
  }});
  assert.deepEqual(designFeasibility(catalog,'time_series',['close','close'],undefined,'exploratory'),{plan:{
    mode:'time_series',expectedDirection:'exploratory',clock:'observations',method:'predictive_association',fields:['close'],
  }});
  const result=designFeasibility(catalog,'time_series',['quote_ts'],undefined,'exploratory');
  assert.ok('reason' in result&&result.reason.includes('quote_ts'));
  assert.deepEqual(availableModes({...catalog,decisionLabelRows:0}),['time_series']);
});
test('an unknown preflight fact can still be tested, an explicit insufficiency cannot',()=>{
  const facts={supportedModes:[],completeFields:[],modes:{time_series:{status:'unknown'},cross_sectional:{status:'insufficient'}}} as const;
  assert.deepEqual(availableModes({...catalog,preflightFacts:facts}),['time_series']);
});
test('request a mode only for a choice and reject conflicts or invalid review corrections with their field paths',()=>{
  const design={name:'Price',expectedDirection:'positive',formula:'close',hypothesis:'Persistent pressure',rationale:'slow execution',fields:['close']};
  const error=(key:string)=>(e:unknown)=>e instanceof WorkflowError&&e.message==='MODEL_FORMAT'&&e.detail!.includes(key);
  assert.equal(readDesign(design,['time_series'],false).mode,'time_series');
  assert.throws(()=>readDesign({...design,expectedDirection:'random'},['time_series'],false),error('expectedDirection'));
  assert.throws(()=>readDesign(design,['time_series','cross_sectional'],false),error('mode'));
  assert.throws(()=>readDesign(design,['time_series'],true),error('change'));
  const evaluationPlan={mode:'time_series',expectedDirection:'exploratory',clock:'observations',method:'predictive_association',fields:['close']} as const;
  assert.throws(()=>readImplementation({code:'a',inputs:{},evaluationMode:'cross_sectional'},{...design,evaluationPlan}),error('evaluationMode'));
  assert.throws(()=>readReview({codeQuality:{pass:false},logic:{pass:true}}),error('codeQuality.reason'));
  assert.throws(()=>readReview({codeQuality:{pass:false,reason:'x',inputCorrection:{minHistory:-1}},logic:{pass:true}}),error('inputCorrection/minHistory'));
});
