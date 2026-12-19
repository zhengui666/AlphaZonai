import {test} from 'node:test';
import assert from 'node:assert/strict';
import {benchmarkProfiles,questions} from './bench-harness.mjs';
import {evaluate,result} from './bench-judge.mjs';

const development=questions(false),holdout=questions(true);
const defaults={connection:'chatgpt',model:'default',effort:'medium',serviceTier:null};
const accepted={correct:true,complete:true,grounded:true,reason:'回答与材料一致。'};

test('five roles each have 40 development and 20 holdout questions with rubrics',()=>{
  const all=[...development,...holdout];
  assert.equal(new Set(all.map(q=>q.group+'/'+q.name)).size,300);
  assert.equal(new Set(all.map(q=>JSON.stringify(q.prompt))).size,300);
  for(const [rows,count] of [[development,40],[holdout,20]] as const){
    const groups=Map.groupBy(rows,q=>q.group==='repair'?'factor':q.group);
    assert.deepEqual([...groups.keys()].sort(),['diagnosis','factor','literature','plan','review']);
    for(const group of groups.values())assert.equal(group.length,count);
  }
  for(const q of all){
    assert.ok(q.rubric?.trim(),q.name);
    assert.equal(q.check({}),false,q.name);
  }
});

test('a correct action with an unsupported rationale fails blind assessment',async()=>{
  const q=development.find(row=>row.name==='ask-to-bid rank IC 2024-01-01')!;
  assert.deepEqual(q.prompt.feedback.map(row=>row.role),['candidate','baseline']);
  assert.ok(q.prompt.feedback.every(row=>!('id' in row)));
  const answer={action:'improve',topic:'bid ask spread',diagnosis:'The baseline has higher ask-to-bid rank IC.'};
  const client={
    createThread:async()=>'review',
    async execute({prompt,decode}){
      assert.deepEqual(JSON.parse(prompt),{task:q.prompt,rubric:q.rubric,submission:answer});
      return {text:decode(JSON.stringify({...accepted,correct:false,reason:'候选的秩相关系数更高。'}))};
    },
    unsubscribe:async()=>{},
  };
  const [score]=await evaluate(async()=>client,defaults,[{q,answer}]);
  assert.ok(score.program&&!score.semantic&&!score.passed);
  for(const flag of ['complete','grounded'])assert.ok(!result(q,answer,{...accepted,[flag]:false}).passed);
  assert.throws(()=>result(q,answer,null),/Missing assessment/);
  assert.ok(!result(q,null,null).passed);
});

test('a favorable assessment cannot override a wrong value or a valid but unrelated citation',()=>{
  const q=development.find(row=>row.name.startsWith('native / What was realized P&L in USD'))!;
  const [usd,eur]=JSON.parse(q.prompt.split('\n').at(-1)).reports[0].currencies;
  const answer={answer:'-18.45 USD',refs:[usd.ref]};
  assert.ok(result(q,answer,accepted).passed);
  for(const wrong of [{...answer,answer:'18.45 USD'},{...answer,refs:[eur.ref]}]){
    const score=result(q,wrong,accepted);
    assert.ok(!score.program&&score.semantic&&!score.passed);
  }
});

test('native data gaps are neutral but a factor runtime failure overrides a favorable assessment',()=>{
  const q=development.find(row=>row.name==='fix-price')!;
  const {error,...broken}=q.prompt.repair;
  const fixed={...broken,source:broken.source.replace('bid_px','bid_price')};
  assert.ok(result(q,fixed,accepted).passed);
  assert.ok(result(q,fixed,accepted,{status:'unavailable',reason:'No local data'}).passed);
  assert.ok(q.check(broken));
  const score=result(q,broken,accepted,{status:'error',code:'STRATEGY_FACTOR_ERROR',detail:error});
  assert.ok(!score.program&&score.semantic&&!score.passed);
});

test('benchmarks use role settings and omit account identifiers',()=>{
  const coder={...defaults,model:'coder',effort:'xhigh',serviceTier:'priority'};
  const profiles=benchmarkProfiles({defaults,profiles:{coder:{...coder,authRef:'private'}}},development);
  assert.deepEqual(profiles,{coder,lead:defaults,research:defaults,diagnostician:defaults,reviewer:defaults});
});
