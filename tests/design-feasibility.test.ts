import assert from 'node:assert/strict';
import test from 'node:test';
import {designFeasibility} from '../src/design-feasibility.ts';

const own={mode:'time_series',clock:'observations',method:'predictive_association',fields:['close']};
const cross={mode:'cross_sectional',clock:'decisions',method:'predictive_association',fields:['quote_mid']};
const catalog={featureColumns:['close'],labelRows:12,decisionLabelRows:0};
test('design checks detect unavailable inputs, clocks and scoring methods before implementation',()=>{
  assert.deepEqual(designFeasibility(own,catalog,undefined,false),{plan:own});
  assert.match((designFeasibility({...own,fields:['btc_return']},catalog,undefined,false) as {reason:string}).reason,/btc_return/);
  assert.match((designFeasibility({...own,clock:'seconds'},catalog,undefined,false) as {reason:string}).reason,/clock/);
  assert.match((designFeasibility({...own,method:'matched_cohorts'},catalog,undefined,false) as {reason:string}).reason,/matched-control/);
  assert.match((designFeasibility(cross,catalog,undefined,false) as {reason:string}).reason,/no eligible/);
  assert.match((designFeasibility(own,catalog,'cross_sectional',false) as {reason:string}).reason,/not available/);
  assert.match((designFeasibility({...own,method:'aligned_baseline'},catalog,undefined,false) as {reason:string}).reason,/method/);
  assert.deepEqual(designFeasibility({...own,method:'aligned_baseline'},catalog,undefined,true),
    {plan:{...own,method:'aligned_baseline'}});
  assert.deepEqual(designFeasibility(cross,{...catalog,decisionLabelRows:40},undefined,false),{plan:cross});
});
