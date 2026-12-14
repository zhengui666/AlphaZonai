import {test} from 'node:test';
import assert from 'node:assert/strict';
import {ctx} from '../src/store.ts';
import {FactorRecord} from '../src/factor-library.ts';
import {config,prepared,scores,success,workflow} from './workflow-fixture.ts';

const reject=(inputCorrection?:object)=>JSON.stringify({
  logic:{pass:true},codeQuality:{pass:false,reason:'Insufficient history',counterexample:'one row',inputCorrection},
});
const plan={fields:['price'],nativeFields:['price'],eventFields:[],operators:[]};
test('format corrections stay in the responsible role, without spending a repair or replaying other roles',async t=>{
  const calls:{id:string;role?:string;prompt:string}[]=[];
  const app=await workflow(t,{contract:'CODER_SIGNATURES',operatorContract:'OPERATOR_SUMMARY',preflight:async()=>({plan})},async(...args)=>{
    const [,,id,prompt,role]=args;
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
    const [,,id,,role]=args;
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
  ['exact source time',{fields:['price'],maxAgeSeconds:0.001},{fields:['price'],maxAgeSeconds:0}],
  ['remove an erroneous field',{fields:['price','high']},{fields:['price']}],
] as const)test('a reviewed declaration reaches preflight, scoring and storage unchanged — '+name,async t=>{
  const checks:unknown[]=[],scored:unknown[]=[],reviews:string[]=[];
  const app=await workflow(t,{
    preflight:async(_code,_config,_signal,_mode,inputs)=>{checks.push(inputs);return {plan};},
    score:async(_code,_config,_signal,_mode,inputs)=>{scored.push(inputs);return {scores:scores()};},
  },async(...args)=>{
    const [,,id,prompt,role]=args;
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
    const role=args[4];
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

test('Reviewer reconsiders unread fields without changing inputs or adding a revision',async t=>{
  const checked:unknown[]=[],reviews:string[]=[];
  const app=await workflow(t,{preflight:async(_code,_config,_signal,_mode,inputs)=>{
    checked.push(inputs);
    return {plan};
  }},async(...args)=>{
    if(args[4]==='reviewer'&&args[2].includes(':review:')){
      reviews.push(args[3]);
      if(reviews.length===1)return reject({fields:['price','ts','high'],minHistory:72});
    }
    return success(...args);
  });
  await app.wait(await app.start());
  const row=(await app.read()).generations[0].rows[0];
  assert.ok(row.scores);
  assert.equal(row.revisions.length,1);
  assert.deepEqual(checked,[{fields:['price']}]);
  assert.match(reviews[1],/ts, high/);
});

test('a unit missing on an aliased native field ends review without redesign',async t=>{
  const cross={native:['native.quote_bid'],derived:['quote_bid'],index:['ts','instrument'],aliases:{'native.quote_bid':'quote_bid'}};
  const app=await workflow(t,{prepare:async()=>({...prepared,columns:['quote_bid'],fieldCatalog:{cross_sectional:cross}})},async(...args)=>{
    const reply=JSON.parse(await success(...args));
    if(args[4]==='research')Object.assign(reply,{formula:'native.quote_bid',fields:cross.native});
    if(args[4]==='coder')reply.inputs={fields:['quote_bid']};
    if(args[4]==='reviewer')Object.assign(reply,{missingUnit:cross.native[0],logic:{pass:false,reason:'Unknown units'}});
    return JSON.stringify(reply);
  });
  await app.wait(await app.start(config('test',{evaluationMode:'cross_sectional'})));
  const row=(await app.read()).generations[0].rows[0];
  assert.equal(row.failure,'DATA_UNIT_UNKNOWN');
  assert.match(row.detail!,/quote_bid/);
});

test('one Lead lens yields per-branch briefs and concurrent identical designs reach Coder once',async t=>{
  const coded:string[]=[],briefs=new Map<string,string>();
  let attempts=0;
  const app=await workflow(t,{},async(...args)=>{
    const [,,id,prompt,role,target]=args;
    const reply=JSON.parse(await success(...args));
    if(role==='lead'){
      const {branches,lenses}=JSON.parse(prompt.split('\n').find(line=>line.startsWith('{"branches":'))!);
      assert.equal(lenses.length,1);
      assert.equal(new Set(branches.map(item=>item.variation)).size,8);
      for(const b of reply.briefs)b.hypothesis='Proposal '+b.branchId;
      reply.briefs.reverse();
    }
    if(role==='research'){
      const request=JSON.parse(prompt.split('\n').at(-1)!);
      if(id.includes('logic_improvement'))attempts++;
      else briefs.set(target!.candidateId!,request.brief);
      reply.formula=id.startsWith('0.0')?'lag(price,3)':'lag(price, 3)';
      reply.fields=id.startsWith('0.0')?['high','price']:['price','high'];
    }
    if(role==='coder')coded.push(target!.candidateId!);
    return JSON.stringify(reply);
  });
  const c=config();
  Object.assign(c.rules,{initial:8,parallel:8});
  await app.wait(await app.start(c));
  const [generation]=(await app.read()).generations;
  assert.equal(coded.length,1);
  assert.equal(attempts,7);
  for(const row of generation.rows){
    assert.equal(briefs.get(row.id),'Proposal '+row.id);
    if(row.id===coded[0])continue;
    assert.equal(row.failure,'DUPLICATE_DESIGN');
    assert.equal(row.duplicateOf,coded[0]);
    assert.equal(row.revisions.length,0);
  }
  assert.deepEqual(generation.elites,coded);
});

test('an alternate calculation or declared sign is distinct and an adverse association cannot change the prediction',async t=>{
  const app=await workflow(t,{score:async()=>({scores:scores(-.3)})},async(...args)=>{
    const reply=JSON.parse(await success(...args));
    if(args[4]==='research'){
      reply.formula=args[2].includes('logic_improvement')?'lag(price, 2)':'lag(price, 1)';
      reply.expectedDirection=args[2].startsWith('0.0:')?'positive':'negative';
    }
    return JSON.stringify(reply);
  });
  const c=config();
  Object.assign(c.rules,{initial:3,parallel:3});
  await app.wait(await app.start(c));
  const [g]=(await app.read()).generations;
  const [positive,...negative]=g.rows;
  assert.equal(positive.direction,1);
  assert.equal(positive.scores?.rank_ic,-.3);
  assert.equal(positive.rawScores?.rank_ic,-.3);
  assert.equal(g.reasons[positive.id],'DIRECTION_OR_FLOOR');
  assert.equal(positive.confirmation?.detail,'NOT_SHORTLISTED');
  assert.equal(new Set(negative.map(row=>row.revisions[0].formula)).size,2);
  for(const row of negative){
    assert.equal(row.direction,-1);
    assert.equal(row.scores?.rank_ic,.3);
    assert.equal(row.rawScores?.rank_ic,-.3);
    const entry=await app.h.snapshot(FactorRecord,row.revisions[0].libraryId!,ctx);
    assert.equal(entry?.evaluationPlan?.expectedDirection,'negative');
  }
  const selected=negative.find(row=>row.confirmation?.status==='passed')!;
  assert.equal(selected.confirmation?.direction,-1);
});

test('missing final review keeps the measured revision without marking it rejected or eligible',async t=>{
  const app=await workflow(t,{},async(...args)=>args[2].includes(':promotion')?'invalid':success(...args));
  await app.wait(await app.start());
  const [g]=(await app.read()).generations;
  const [row]=g.rows;
  assert.equal(row.confirmation?.status,'passed');
  assert.equal(row.promotion?.status,'unconfirmed');
  assert.equal(g.reasons[row.id],'REVIEW_UNCONFIRMED');
  assert.deepEqual(g.elites,[]);
  const entry=await app.h.snapshot(FactorRecord,row.revisions[0].libraryId!,ctx);
  assert.equal(entry?.validation,'evaluated');
  assert.equal(entry?.validationDetail,row.promotion?.detail);
  assert.equal(entry?.evaluation?.scores?.rank_ic,.2);
});

test('renaming an already scored crossover is not a mutation',async t=>{
  const coded:string[]=[];
  const app=await workflow(t,{},async(...args)=>{
    const [,,id,,role,target]=args;
    const reply=JSON.parse(await success(...args));
    if(role==='research')reply.hypothesis='Alternative wording '+id;
    if(role==='coder')coded.push(target!.candidateId!);
    return JSON.stringify(reply);
  });
  const c=config();
  Object.assign(c.rules,{initial:4,children:3,generations:2});
  await app.wait(await app.start(c));
  const row=(await app.read()).generations[1].rows.find(r=>r.operation==='crossover_mutation')!;
  assert.equal(coded.filter(id=>id===row.id).length,1);
  assert.equal(row.failure,'DUPLICATE_DESIGN');
  assert.equal(row.duplicateOf,row.revisions[0].revisionId);
});

test('restarting a generation keeps design ownership and a duplicate cannot hide a scorer outage',async t=>{
  const entered=Promise.withResolvers<void>();
  const coded:string[]=[];
  let resumed=false;
  const app=await workflow(t,{
    score:async()=>{throw Error('QUANT_WORKER_FAILED');},
  },async(...args)=>{
    const [api,,id,,role]=args;
    if(id==='0.1:generation:research'&&!resumed){
      entered.resolve();
      await new Promise((_,reject)=>api.signal.addEventListener('abort',()=>reject(api.signal.reason),{once:true}));
    }
    if(role==='coder')coded.push(id);
    const reply=JSON.parse(await success(...args));
    if(role==='research')reply.formula='price';
    return JSON.stringify(reply);
  });
  const c=config();
  Object.assign(c.rules,{initial:2,parallel:1,repairs:0});
  const task=await app.start(c);
  await entered.promise;
  resumed=true;
  await app.restart();
  assert.equal((await app.wait(task)).status,'failed');
  const run=await app.read();
  assert.equal(run.error,'QUANT_WORKER_FAILED');
  assert.deepEqual(coded,['0.0:generation']);
  assert.equal(run.generations[0].rows[1].duplicateOf,'0.0');
});
