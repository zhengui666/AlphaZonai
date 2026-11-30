import {test} from 'node:test';
import assert from 'node:assert/strict';
import {factorInputs,metrics,paper,roles,select, type Candidate} from '../src/method.ts';
import {eliteCandidates,factorExport,loadOperator,operatorFor,revisionLineage} from '../src/evolution.ts';
const row=(id:string,v:number[])=>({id,parents:[],operation:'seed',role:'test',mode:'test',revisions:[],reviews:[],scores:Object.fromEntries(metrics.map((k,i)=>[k,v[i]]))} as Candidate);
test('all seven role tiers and 21 roles',()=>{assert.equal(roles.length,21);assert.equal(new Set(roles.map(x=>x.tier)).size,7);});
test('selects per metric; invalid and tied candidates do not silently enter',()=>{
  const a=row('a',[1,1,1,1,1]), b=row('b',[.1,.1,.1,.1,.1]), c=row('c',[20,20,20,20,0]);
  const first=select([a,b,c],[],paper);
  assert.deepEqual(first.parents,[]);
  const second=select([a,b],[],paper);
  assert.deepEqual(second.elites.map(x=>x.id),['a']);
  assert.deepEqual(select([b,a],[],paper).elites,second.elites);
  assert.deepEqual(select([a],[],paper).parents,[]);
  assert.deepEqual(select([b],second.elites,paper).parents.map(x=>x.id),['a']);
  const partial=row('partial',[10,10,10,10,10]);
  partial.scores!.mi=null;
  const mixed=select([a,b,partial],[partial],paper);
  assert.deepEqual(mixed.eligible,[a,b]);
  assert.deepEqual(mixed.parents,[a]);
  assert.deepEqual(mixed.unscored,[partial]);
  assert.deepEqual(mixed.negative,[b]);
  const uncovered={...partial,id:'uncovered',failure:'INSUFFICIENT_INPUT_COVERAGE',scores:undefined};
  const feedback=select([a,b,partial,uncovered],[],paper);
  assert.deepEqual(feedback.unscored,[uncovered,partial]);
  assert.deepEqual(feedback.negative,[]);
});

test('factor input declarations accept subsecond freshness and whole observation counts',()=>{
  assert.ok(factorInputs.check({fields:['price'],minHistory:2,windowSeconds:1,maxAgeSeconds:0.05}));
  assert.ok(factorInputs.check({}));
  for(const invalid of [{minHistory:1.5},{maxAgeSeconds:0},{fields:'price'},{unknown:3}]){
    assert.equal(factorInputs.check(invalid),false);
  }
});

test('draft stages dispatch the packaged factor skills',async()=>{
  const stages=[
    ['generation','seed','factor-seed'],['generation','inject','factor-inject'],
    ['mutation','crossover_mutation','factor-mutate'],['crossover','crossover_mutation','factor-crossover'],
    ['final:code_repair:0','seed','factor-repair'],['crossover:runtime_repair:1','crossover','factor-repair'],
    ['crossover:logic_improvement:0','crossover','factor-improve'],
  ];
  for(const [stage,operation,expected] of stages){
    const operator=operatorFor(stage,operation);
    assert.equal(operator,expected);
    assert.ok((await loadOperator(operator)).startsWith('---\nname: '+operator+'\n'));
  }
});

test('exports separate elites from the full run lineage and resolve historical aliases',()=>{
  const draft={stage:'generation',name:'factor',hypothesis:'effect',formula:'x',code:'x'};
  const old=row('0.0',[1,1,1,1,1]), other=row('0.1',[1,1,1,1,1]), unused=row('0.2',[0,0,0,0,0]);
  old.revisions.push(draft,{...draft,stage:'final:code_repair:0'});
  other.revisions.push({...draft,...revisionLineage(other,'factor-seed',[])});
  unused.revisions.push(draft);
  const child={...row('1.0',[1,1,1,1,1]),parents:[old.id,other.id],operation:'crossover_mutation'};
  child.revisions.push({...draft,stage:'crossover',...revisionLineage(child,'factor-crossover',[old,other])});
  child.reviews.push({revisionId:'1.0@1',stage:'crossover:code_quality:0',pass:false,reason:'Index mismatch.'});
  child.revisions.push({...draft,stage:'crossover:code_repair:0',...revisionLineage(child,'factor-repair',[old,other])});
  child.revisions.push({...draft,stage:'mutation',...revisionLineage(child,'factor-mutate',[old,other])});
  const run={id:'first-run',generations:[{elites:[other.id],rows:[old,other,unused]},{elites:[child.id],rows:[child]}]};
  assert.deepEqual(eliteCandidates(run).map(x=>x.id),['0.1','1.0']);
  const {factors,lineage}=factorExport(run);
  assert.deepEqual(factors.map(f=>[f.id,f.revisionId]),[['0.1','0.1@1'],['1.0','1.0@3']]);
  assert.deepEqual(lineage.map(r=>[r.revisionId,r.parentRevisionIds]),[
    ['0.0@1',[]],['0.0@2',['0.0@1']],['0.1@1',[]],['0.2@1',[]],['1.0@1',['0.0@2','0.1@1']],['1.0@2',['1.0@1']],['1.0@3',['1.0@2']],
  ]);
  assert.equal(lineage[0].operator,undefined);
  assert.equal(lineage[4].reviews?.[0].reason,'Index mismatch.');
  assert.deepEqual(lineage[4].parentLibraryIds,['local:first-run:0.0@2','local:first-run:0.1@1']);
  assert.equal(lineage.at(-1)?.operator,'factor-mutate');
});
