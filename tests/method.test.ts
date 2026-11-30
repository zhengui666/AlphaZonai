import {test} from 'node:test';
import assert from 'node:assert/strict';
import {factorInputs,metrics,orientScores,paper,roles,select, type Candidate} from '../src/method.ts';
import {eliteCandidates,factorExport,loadOperator,operatorFor,revisionLineage} from '../src/evolution.ts';
import type {FactorLibrary} from '../src/factor-discovery.ts';
const row=(id:string,v:number[])=>({id,parents:[],operation:'seed',role:'test',mode:'test',revisions:[],reviews:[],scores:Object.fromEntries(metrics.map((k,i)=>[k,v[i]]))} as Candidate);
test('all seven role tiers and 21 roles',()=>{assert.equal(roles.length,21);assert.equal(new Set(roles.map(x=>x.tier)).size,7);});
test('selection uses oriented rank IC, sign agreement and independent support',()=>{
  const a=row('a',[.3,.3,0,0,0]), b=row('b',[.1,.1,0,0,0]);
  const inverse={...row('inverse',[0,0,0,0,0]),...orientScores({ic:-.6,rank_ic:-.7,icir:-.2,rank_icir:null,mi:null})};
  assert.equal(inverse.direction,-1);
  assert.equal(inverse.rawScores.ic,-.6);
  assert.deepEqual(inverse.scores,{ic:.6,rank_ic:.7,icir:.2,rank_icir:null,mi:null});
  const sparse={...a,id:'sparse',coverage:{sufficientSupport:false}};
  const opposite=row('opposite',[-.5,.8,0,0,0]);
  const selected=select([a,b,inverse,sparse,opposite],[],paper);
  assert.deepEqual(selected.parents,[inverse]);
  assert.deepEqual(selected.unscored,[sparse]);
  assert.deepEqual(select([a],[],paper).parents,[a]);
  assert.deepEqual(select([a,{...a,id:'tie'}],[],paper).parents,[]);
  const flipped=orientScores({ic:.6,rank_ic:.7},inverse.direction);
  assert.deepEqual(select([{...inverse,...flipped}],[],paper).parents,[]);
  assert.deepEqual(select([{...inverse,confirmation:{status:'failed'}}],[],paper).parents,[]);
});

test('discovery scores alone cannot promote or carry an external-parent derivative',()=>{
  const derivative={...row('derived',metrics.map(()=>1)),baselineId:'parent'};
  const other=row('ordinary',metrics.map(()=>0.1));
  for(const result of [undefined,'unconfirmed','unsupported','supported'] as const){
    const candidate={...derivative,...(result&&{benchmark:{status:result,detail:'paired measurements'}})};
    const {parents,elites}=select([other,candidate],[candidate],paper);
    const expected=result==='supported'?[candidate.id]:[];
    assert.deepEqual(parents.map(r=>r.id),expected);
    assert.deepEqual(elites.map(r=>r.id),expected);
  }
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
  const child={...row('1.0',[1,1,1,1,1]),parents:[old.id,other.id],operation:'crossover_mutation',
    rawScores:{ic:-1,rank_ic:-1},direction:-1 as const,confirmation:{status:'passed' as const}};
  child.revisions.push({...draft,stage:'crossover',...revisionLineage(child,'factor-crossover',[old,other])});
  child.reviews.push({revisionId:'1.0@1',stage:'crossover:code_quality:0',pass:false,reason:'Index mismatch.'});
  child.revisions.push({...draft,stage:'crossover:code_repair:0',...revisionLineage(child,'factor-repair',[old,other])});
  child.revisions.push({...draft,stage:'mutation',...revisionLineage(child,'factor-mutate',[old,other])});
  const run={id:'first-run',generations:[{elites:[other.id],rows:[old,other,unused]},{elites:[child.id],rows:[child]}]};
  assert.deepEqual(eliteCandidates(run).map(x=>x.id),['0.1','1.0']);
  const {factors,lineage}=factorExport(run);
  assert.deepEqual(factors.map(f=>[f.id,f.revisionId]),[['0.1','0.1@1'],['1.0','1.0@3']]);
  assert.equal(factors[1].direction,-1);
  assert.deepEqual(factors[1].rawScores,child.rawScores);
  assert.deepEqual(factors[1].confirmation,child.confirmation);
  assert.deepEqual(lineage.map(r=>[r.revisionId,r.parentRevisionIds]),[
    ['0.0@1',[]],['0.0@2',['0.0@1']],['0.1@1',[]],['0.2@1',[]],['1.0@1',['0.0@2','0.1@1']],['1.0@2',['1.0@1']],['1.0@3',['1.0@2']],
  ]);
  assert.equal(lineage[0].operator,undefined);
  assert.equal(lineage[4].reviews?.[0].reason,'Index mismatch.');
  assert.deepEqual(lineage[4].parentLibraryIds,['local:first-run:0.0@2','local:first-run:0.1@1']);
  assert.equal(lineage.at(-1)?.operator,'factor-mutate');
});

test('factor export keeps the unchanged source and evidence for an unpromoted derivative',()=>{
  const baseline={id:'source-momentum',libraryId:'public:momentum:v1',name:'Momentum',hypothesis:'trend',formula:'x',code:'original',
    evaluationMode:'time_series' as const,inputs:{fields:['price']},reason:'Matched trend',
    provenance:[{kind:'public' as const,location:'https://example.org/factors.json',revision:'v1'}]};
  const derivative={...row('0.0',[1,1,1,1,1]),baselineId:baseline.id,parents:[baseline.id],
    benchmark:{status:'unsupported' as const,detail:'Recycled output'}};
  derivative.revisions.push({stage:'mutation',name:'Shifted',hypothesis:'trend',formula:'x + 1',code:'shifted',
    change:'Add an offset',rationale:'Explore absolute levels'});
  const result={scope:{evaluationMode:'time_series'},standalone:[{id:derivative.id,kind:'candidate'}],
    comparisons:[{candidateId:derivative.id,referenceId:baseline.id,referenceKind:'baseline' as const,
      status:'recycled' as const,coverage:{scoredRows:87},delta:{rank_ic:0}}]};
  const measurement={evaluationMode:'time_series' as const,discovery:result,confirmation:result};
  const factorLibrary:FactorLibrary={selected:[baseline],skipped:[{status:'unavailable',reason:'Source not found',
    provenance:[{kind:'local',location:'/factors/missing.json'}]}]};
  const confirmationShortlist=[{id:derivative.id,revisionId:'0.0@1',direction:1 as const}];
  const exported=factorExport({id:'second-run',factorLibrary,confirmationShortlist,
    generations:[{index:0,elites:[],rows:[derivative],benchmarks:[measurement],confirmationShortlist}]});
  assert.deepEqual(exported.factors,[]);
  assert.deepEqual(exported.factorLibrary,factorLibrary);
  assert.deepEqual(exported.benchmarks?.[0].evaluations,[measurement]);
  assert.deepEqual(exported.confirmationShortlist,confirmationShortlist);
  assert.deepEqual(exported.benchmarks?.[0].confirmationShortlist,confirmationShortlist);
  const item=exported.benchmarks?.[0].candidates[0];
  assert.equal(item?.baselineId,baseline.id);
  assert.equal(item?.libraryId,'local:second-run:0.0@1');
  assert.equal(item?.benchmark?.status,'unsupported');
  const definition=exported.lineage.find(revision=>revision.revisionId===item?.revisionId);
  assert.deepEqual(definition?.parentRevisionIds,[baseline.id]);
  assert.deepEqual(definition?.parentLibraryIds,[baseline.libraryId]);
  assert.equal(definition?.change,'Add an offset');
});
