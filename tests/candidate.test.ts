import {test} from 'node:test';
import assert from 'node:assert/strict';
import {BACKGROUND_CONTEXT as ctx} from '@earendil-works/chord/context';
import {FactorRecord} from '../src/factor-library.ts';
import {config,scores,success,workflow} from './workflow-fixture.ts';

const reject=(inputCorrection?:object)=>JSON.stringify({
  logic:{pass:true},codeQuality:{pass:false,reason:'Insufficient history',counterexample:'one row',inputCorrection},
});
const plan={fields:['price'],nativeFields:['price'],eventFields:[],operators:[]};
test('format corrections stay in the responsible role, without spending a repair or replaying other roles',async t=>{
  const calls:{id:string;role?:string;prompt:string}[]=[];
  const app=await workflow(t,{contract:'CODER_SIGNATURES',operatorContract:'OPERATOR_SUMMARY',preflight:async()=>({plan})},async(...args)=>{
    const [,,id,prompt,,role]=args;
    calls.push({id,prompt,role});
    if(id==='0.0:generation')return JSON.stringify({code:'impl',inputs:{minHistory:0}});
    return success(...args);
  });
  const c=config();
  c.rules.repairs=0;
  await app.wait(await app.start(c));
  const run=await app.read();
  assert.equal(run.modelSubmissions,calls.length);
  assert.deepEqual(run.generations[0].elites,['0.0']);
  assert.deepEqual(calls.map(c=>c.role),['lead','research','coder','coder','reviewer','reviewer']);
  assert.ok(calls[3].prompt.includes('inputs/minHistory'));
  for(const {role,prompt} of calls){
    assert.equal(prompt.includes('CODER_SIGNATURES'),role==='coder');
    assert.equal(prompt.includes('OPERATOR_SUMMARY'),role==='lead'||role==='research');
    if(role==='coder'||role==='reviewer')assert.ok(!prompt.includes('Price predicts a reversal.'));
  }
  assert.deepEqual(JSON.parse(calls[4].prompt.split('\n').at(-1)!).preflight,plan);
});
test('unavailable design, unsupported implementation and runtime fixes share the same repair budget',async t=>{
  const calls:string[]=[];
  const app=await workflow(t,{preflight:async()=>({failure:'FACTOR_ENTRY'})},async(...args)=>{
    const [,,id,,,role]=args;
    calls.push(id);
    if(id==='0.0:generation:research')return JSON.stringify({...JSON.parse(await success(...args)),fields:['wrong']});
    if(role==='coder'&&id.endsWith(':0'))return JSON.stringify({status:'unsupported',reason:'Missing operator'});
    return success(...args);
  });
  await app.wait(await app.start());
  const row=(await app.read()).generations[0].rows[0];
  assert.equal(row.failure,'FACTOR_ENTRY');
  assert.equal(calls.filter(id=>id.endsWith(':research')).length,3);
  assert.equal(calls.filter(id=>id.includes('runtime_repair')).length,0);
});
for(const [name,before,after] of [
  ['increase',{fields:['price'],minHistory:2},{fields:['price'],minHistory:5,maxAgeSeconds:15}],
  ['decrease',{fields:['price'],minHistory:5},{fields:['price'],minHistory:2}],
  ['remove an erroneous field',{fields:['price','high']},{fields:['price']}],
] as const)test('a reviewed declaration reaches preflight, scoring and storage unchanged — '+name,async t=>{
  const checks:unknown[]=[],scored:unknown[]=[],reviews:string[]=[];
  const app=await workflow(t,{
    preflight:async(_code,_config,_signal,_mode,inputs)=>{checks.push(inputs);return {plan};},
    score:async(_code,_config,_signal,_mode,inputs)=>{scored.push(inputs);return {scores:scores()};},
  },async(...args)=>{
    const [,,id,prompt,,role]=args;
    if(role==='coder')return id==='0.0:generation'?JSON.stringify({code:'first',inputs:before}):
      JSON.stringify({code:'fixed',inputs:after,inputsReason:'A changed window is required.'});
    if(role==='reviewer'){
      reviews.push(prompt);
      if(reviews.length===1)return reject();
    }
    return success(...args);
  });
  await app.wait(await app.start());
  const run=await app.read();
  const revised=run.generations[0].rows[0].revisions.at(-1)!;
  assert.deepEqual(checks,[before,after]);
  assert.ok(scored.length&&scored.every(inputs=>assert.deepEqual(inputs,after)===undefined));
  assert.deepEqual((await app.h.snapshot(FactorRecord,revised.libraryId!,ctx))!.inputs,after);
  const {inputChange}=JSON.parse(reviews[1].split('\n').at(-1)!);
  assert.deepEqual(inputChange,{before,after,reason:'A changed window is required.'});
});
test('a declaration-only correction skips Coder and runs review again before scoring',async t=>{
  let coded=0,reviewed=0;
  const app=await workflow(t,{},async(...args)=>{
    const role=args[5];
    if(role==='coder')coded++;
    if(role==='reviewer'&&reviewed++===0)return reject({minHistory:4,fields:['price']});
    return success(...args);
  });
  await app.wait(await app.start());
  const row=(await app.read()).generations[0].rows[0];
  assert.equal(coded,1);
  assert.equal(row.revisions[1].code,row.revisions[0].code);
  assert.equal(row.revisions[1].inputs.minHistory,4);
  assert.ok(reviewed>=2);
});
