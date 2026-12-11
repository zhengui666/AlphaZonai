import assert from 'node:assert/strict';
import {mkdtemp,rm,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {test} from 'node:test';
import {BACKGROUND_CONTEXT as ctx,withAbortSignal} from '@earendil-works/chord/context';
import {createModels} from '@earendil-works/pi-ai/models';
import {Harness,createRegistry} from '@earendil-works/pi-durable';
import {openNodeSqliteStorage} from '@earendil-works/pi-durable/storage/sqlite/node';
import {benchmarkGeneration,improvementVerdict,researchExamples,splitBenchmarkWindow,type BenchmarkResult} from '../src/factor-benchmark.ts';
import {createCogAlpha,Resume,Runs,type Driver} from '../src/extension.ts';
import type {DiscoveredFactor} from '../src/factor-discovery.ts';
import {FactorRecord} from '../src/factor-library.ts';
import {installPublicFactors,publicFactorPins} from '../src/factor-parents.ts';
import {minute,roles,type Candidate} from '../src/method.ts';
import type {PublicFinding} from '../src/public-research.ts';

const parent={id:'change-parent',name:'Price change',formula:'price',hypothesis:'Price change predicts returns.',
  code:'def factor(df):\n    return df.price',evaluationMode:'time_series' as const,inputs:{fields:['price']}};
const controls=['control:price-level','control:one-step-return'];
const span={startNs:'1000000000000000001',endExclusiveNs:'1000000000000004001'};
const windows=splitBenchmarkWindow(span)!;
const describe=async()=>({...span,queryWindow:span});

test('a crossover compares both direct parents and only adds unrelated references on request',async()=>{
  const revision={...parent,stage:'generation'};
  const parents=['old-a','old-b','unused'].map(id=>({id,revisions:[revision]}));
  const row={id:'child',parents:['old-a','old-b'],revisions:[revision],direction:-1} as Candidate;
  const batches:string[][]=[];
  const driver={compare:async(factors,c)=>{
    batches.push(factors.map(f=>f.id));
    const child=factors.find(f=>f.id===row.id)!;
    assert.deepEqual(child.parentIds,row.parents);
    assert.equal(child.direction,-1);
    return {scope:{},standalone:[],comparisons:[]};
  }} as Driver;
  for(const config of [{},{benchmarkComparisons:'all'}])
    await benchmarkGeneration(driver,config,[row],[],parents,'discovery',windows,new AbortController().signal);
  assert.deepEqual(batches,[['old-a','old-b','child'],['old-a','old-b','unused','child']]);
});

test('the holdout gate requires independent provenance and evidence for every reference',()=>{
  assert.equal(windows.confirmation.startNs,'1000000000000003001');
  const baseline:DiscoveredFactor={...parent,reason:'Matching hypothesis.',provenance:[{kind:'public',location:'library'}]};
  const row={id:'0.3',baselineId:parent.id} as Candidate;
  const result:BenchmarkResult={scope:{},standalone:controls.map(id=>({kind:'control',id})),
    comparisons:[parent.id,...controls].map(id=>({candidateId:row.id,referenceId:id,referenceKind:id===parent.id?'baseline':'control',status:'better'}))};
  const group={evaluationMode:'time_series' as const,discovery:result,confirmation:result};
  const verdict=()=>improvementVerdict(row,baseline,group,windows);
  assert.equal(verdict().status,'supported');
  baseline.provenance.push({kind:'run',location:'prior',endExclusiveNs:span.endExclusiveNs});
  assert.equal(verdict().status,'unconfirmed');
  baseline.provenance[1].endExclusiveNs='unreadable';
  assert.equal(verdict().status,'unconfirmed');
  baseline.provenance[1].endExclusiveNs=windows.discovery.endExclusiveNs;
  result.comparisons[1].status='recycled';
  assert.equal(verdict().status,'unsupported');
  result.comparisons.pop();
  result.comparisons[1].status='better';
  assert.equal(verdict().status,'unconfirmed');
});

test('the Lead sees compatible text-only inspiration and frozen definitions with independent source dates',()=>{
  const publicSource={kind:'public' as const,location:'https://example.com/factors'};
  const baseline:DiscoveredFactor={...parent,reason:'Matching hypothesis.',provenance:[publicSource]};
  const source={id:'note',name:'Paper reference',status:'inspiration' as const,reason:'No code',hypothesis:'Opening prices matter.',provenance:[publicSource]};
  const library={selected:[baseline],skipped:[source,{...source,id:'future-run',provenance:[{kind:'run' as const,location:'run',endExclusiveNs:span.endExclusiveNs}]},
    {...source,id:'missing-field',inputs:{fields:['volume']}}]};
  const descriptions=researchExamples(library,windows.confirmation,{featureColumns:['price']});
  assert.deepEqual(descriptions.map(d=>[d.id,d.use]),[[parent.id,'unchanged baseline'],['note','inspiration only']]);
  assert.equal(descriptions[1].citation,publicSource.location);
  const papers=Array.from({length:9},(_,i)=>({...source,id:'paper-'+i,provenance:[{...publicSource,location:publicSource.location+'/'+i}]}));
  const target=papers.at(-1)!;
  assert.equal(researchExamples({selected:[baseline],skipped:papers},windows.confirmation,{featureColumns:['price']},
    [target.provenance[0].location])[0].id,target.id);
});

test('resuming a run uses frozen sources, withholds later observations until drafting ends and rejects a discovery-only gain',async t=>{
  const dir=await mkdtemp(join(tmpdir(),'az-factor-holdout-'));
  t.after(()=>rm(dir,{recursive:true,force:true}));
  const manifest=join(dir,'library.json');
  await writeFile(manifest,JSON.stringify({version:'one',factors:[parent]}));
  const events:string[]=[];
  const driver:Driver={keys:['quality'],contract:'Return a Python factor.',describe,
    prepare:async c=>{
      events.push('prepare '+(c.benchmarkPhase??'full'));
      // The catalog transforms the original native field "ts" into the frame column "native.ts".
      assert.equal(c.targetField,'ts');
      return {rows:100,labelRows:99,columns:['price','native.ts'],targetField:'native.ts',...(c.benchmarkWindow??span)};
    },
    score:async(code,c)=>{
      assert.equal(c.benchmarkPhase,'discovery');
      assert.deepEqual(c.discoveryWindow,windows.discovery);
      assert.equal(c.factorSources,undefined);
      return {scores:{quality:code.includes('derivative')?1:0.5}};
    },
    compare:async(factors,c)=>{
      events.push('measure '+c.benchmarkPhase);
      assert.equal(c.targetField,'native.ts');
      const refs=factors.filter(f=>f.kind==='baseline');
      assert.equal(refs.length,1);
      assert.equal(refs[0].code,parent.code);
      return {scope:{},standalone:controls.map(id=>({id,kind:'control'})),comparisons:factors.filter(f=>f.kind==='candidate').flatMap(f=>{
        if(f.parentId)assert.equal(f.parentId,refs[0].id);
        return [refs[0].id,...controls].map(referenceId=>({candidateId:f.id,referenceId,
          referenceKind:referenceId===refs[0].id?'baseline':'control',
          status:c.benchmarkPhase==='confirmation'&&referenceId===refs[0].id?'no_gain':'better'}));
      })};
    }};
  const {extension,Run}=createCogAlpha({stateDir:dir,nautilusSettings:async()=>({python:'python3',targets:[]})},driver,async(_api,_ctx,id,prompt)=>{
    events.push('ask '+id);
    if(id.startsWith('feedback:'))return '{"summary":"Observed discovery scores."}';
    if(id.includes(':guidance'))return '{"guidance":"Compare price changes."}';
    if(id.includes(':review:')||id.endsWith(':promotion'))return '{"logic":{"pass":true,"reason":"Aligned"},"codeQuality":{"pass":true,"reason":"Causal"}}';
    const derived=prompt.includes('nonempty JSON strings change');
    // A malformed first reply is retried against the same frozen parent.
    if(derived&&!id.includes(':format:'))return JSON.stringify(parent);
    return JSON.stringify({...parent,code:parent.code+(derived?' * 2 # derivative':''),...(derived&&{change:'Double price.',rationale:'Test its scale.'})});
  });
  const registry=createRegistry();registry.install(extension);
  const open=()=>openNodeSqliteStorage(join(dir,'pi.db')).then(store=>Harness.open(store,{registry,models:createModels()},ctx));
  let h=await open();
  try{
    const root=await h.root(ctx),id='bench';
    const task=await root.commit(async tx=>{
      (await tx.doc(Runs,root.id)).runs[id]={id,generations:[],status:'queued',pause:true};
      return tx.createTask(Run,{id,seed:42,targetField:'ts',decisionIntervalSeconds:60,evaluationMode:'time_series',factorSources:{local:[manifest]},
        rules:{...minute,generations:1,initial:1,children:1,repairs:1}},{ownership:{kind:'conversation'}});
    },ctx);
    h.resume();
    const run=async()=>(await h.snapshot(Runs,root.id,ctx))!.runs[id];
    await t.waitFor(async()=>assert.equal((await run()).status,'paused'),{timeout:5000});
    await h.close(ctx);
    await rm(manifest);
    h=await open();
    const reopened=await h.root(ctx);
    await reopened.commit(async tx=>{
      (await tx.doc(Runs,reopened.id)).runs[id].pause=false;
      await tx.signal(task,Resume,'generation:0',{action:'resume'});
    },ctx);
    h.resume();await h.waitForTask(task,withAbortSignal(AbortSignal.timeout(10_000),ctx));
    const report=await run();
    assert.equal(report.status,'completed');
    assert.equal(report.factorLibrary.selected.length,1);
    assert.deepEqual(events.filter(event=>event.startsWith('prepare')),['prepare discovery','prepare confirmation']);
    assert.deepEqual(events.filter(event=>event.startsWith('measure')),['measure discovery','measure confirmation']);
    const [generation,last]=report.generations;
    assert.equal(generation.benchmarks,undefined);
    const derived=last.rows.find(row=>row.baselineId);
    assert.deepEqual(derived.revisions[0].parentRevisionIds,[report.factorLibrary.selected[0].id]);
    assert.equal(derived.benchmark.status,'unsupported');
    assert.equal(derived.promotion,undefined);
    assert.ok(!last.elites.includes(derived.id));
    assert.ok(events.indexOf('ask '+derived.id+':mutation:format:1')<events.indexOf('measure confirmation'));
  }finally{await h.close(ctx);}
});

test('unusable discovery dates keep ordinary candidates on the full snapshot and prevent a holdout claim',async t=>{
  const dir=await mkdtemp(join(tmpdir(),'az-factor-fallback-'));
  t.after(()=>rm(dir,{recursive:true,force:true}));
  const measured:string[]=[];
  const {Run,extension}=createCogAlpha({stateDir:dir,nautilusSettings:async()=>({python:'python3',targets:[]})},{
    keys:['quality'],contract:'Python factor',describe,prepare:async c=>{
      assert.notEqual(c.benchmarkPhase,'confirmation');
      return {...span,labelRows:c.benchmarkPhase==='discovery'?0:40,rows:50,columns:['price'],targetField:'price'};
    },
    score:async (code,c)=>{assert.equal(c.benchmarkPhase,undefined);measured.push(code);return {scores:{quality:1}};},
    compare:async(_factors,c)=>{assert.deepEqual(c.benchmarkWindow,span);return {scope:{},standalone:[],comparisons:[]};},
  },async(_api,_ctx,id)=>{
    if(id.includes(':guidance'))return '{"guidance":"Check changes."}';
    if(id.includes(':review:'))return '{"logic":{"pass":true,"reason":"Measured"},"codeQuality":{"pass":true,"reason":"Current observations"}}';
    if(id.startsWith('feedback:'))return '{"summary":"Full-window scores."}';
    return JSON.stringify({...parent,change:'Double the price.',rationale:'Test its scale.'});
  },async()=>({query:'Price predictors',findings:[{status:'unavailable',url:'https://api.crossref.org/works',
    citation:'Crossref',name:'Crossref',reason:'Search HTTP 503'}]}));
  const registry=createRegistry();registry.install(extension);
  const h=await Harness.open(await openNodeSqliteStorage(join(dir,'pi.db')),{registry,models:createModels()},ctx);
  try{
    const root=await h.root(ctx), id='partial-catalog';
    const task=await root.commit(async tx=>{
      const runs=(await tx.doc(Runs,root.id)).runs;
      runs.prior={id:'prior',input:{end:'1990-01-01'},generations:[{rows:[{id:'0.0',revisions:[parent]}]}]};
      runs[id]={id,generations:[],status:'queued'};
      return tx.createTask(Run,{id,seed:42,decisionIntervalSeconds:60,evaluationMode:'time_series',factorSources:{},webResearch:true,
        rules:{...minute,generations:0,initial:1}},{ownership:{kind:'conversation'}});
    },ctx);
    h.resume();await h.waitForTask(task,withAbortSignal(AbortSignal.timeout(10_000),ctx));
    const report=(await h.snapshot(Runs,root.id,ctx))!.runs[id];
    assert.equal(report.status,'completed');
    assert.ok(report.factorLibrary.skipped.some(item=>item.status==='unavailable'&&item.reason.includes('503')));
    assert.deepEqual(report.benchmarkWindows.discovery,span);
    assert.match(report.benchmarkWindows.confirmationFailure,/NO_RESEARCH_LABELS/);
    const [generation]=report.generations;
    assert.equal(generation.benchmarks[0].confirmation,undefined);
    assert.equal(generation.rows[1].benchmark.status,'unconfirmed');
    assert.equal(generation.rows[0].scores.quality,1);
    assert.equal(measured.length,2);
  }finally{await h.close(ctx);}
});

test('the Lead searches once per distinct gap and later generations use the discovered public comparators',async t=>{
  const dir=await mkdtemp(join(tmpdir(),'az-research-search-'));
  t.after(()=>rm(dir,{recursive:true,force:true}));
  const id='web-research',direction='What explains intraday price reversals?',gap='Bid-ask bounce as an alternative explanation for these reversals';
  const data={data_cls:'TradeTick',identifiers:['BTCUSDT.BINANCE']};
  const paper:PublicFinding={status:'source',url:'https://doi.org/10.1234/reversal',citation:'Intraday Reversals (2020)',
    name:'Intraday reversals',reason:'The study examines short-horizon reversal in traded prices.',
    mechanism:'Temporary liquidity shocks reverse.',requiredInputs:['price'],originalMarket:'US equities',originalHorizon:'Five minutes'};
  const earlierLeads=Array.from({length:9},(_,i)=>({...paper,url:'https://example.org/handbook',name:'Handbook hypothesis '+i}));
  const alternative={...paper,name:'Bid-ask bounce',url:'https://doi.org/10.1234/bounce'};
  const comparator:PublicFinding={...paper,name:'Published bounce proxy',url:'https://github.com/lab/bounce/blob/v1/factors.json',
    citation:'Bounce implementation, v1',version:'v1',reason:'Price changes can isolate the competing bounce explanation.',definition:parent};
  const adapted:PublicFinding={...comparator,name:'One-tick bounce',url:'https://github.com/lab/tick-bounce/blob/v2/factors.json',
    citation:'Tick bounce, v2',version:'v2',adaptation:'Evaluate the published close-to-close difference on native trade prices.',
    definition:{...parent,id:'tick-bounce',formula:'price difference',code:'def factor(df):\n    return df.price.diff()'}};
  const queries:(string|undefined)[]=[],plans=new Map<string,string>();
  const {extension,Run}=createCogAlpha({stateDir:dir,nautilusSettings:async()=>({python:'python3',targets:[]})},{
    keys:['quality'],contract:'Return a Python factor.',prepare:async()=>({...span,rows:100,labelRows:99,columns:['price'],targetField:'price'}),
    score:async()=>({scores:{quality:1}}),
    compare:async factors=>({scope:{},standalone:factors.map(({id,kind})=>({id,kind})),comparisons:[]}),
  },async(_api,_ctx,key,prompt)=>{
    if(key.startsWith('lead:')){
      plans.set(key,prompt);
      return JSON.stringify({briefs:Object.fromEntries(roles.map(role=>[role.name,'Test temporary liquidity shocks.'])),
        ...(key!=='lead:0'&&{evidenceGap:key==='lead:2'?gap.toUpperCase()+'.':gap})});
    }
    if(key.includes(':guidance'))return '{"guidance":"Check reversals."}';
    if(key.includes(':review:')||key.endsWith(':promotion'))return '{"logic":{"pass":true,"reason":"Causal"},"codeQuality":{"pass":true,"reason":"Aligned"}}';
    if(key.startsWith('feedback:'))return '{"summary":"Reversals may also reflect bid-ask bounce."}';
    return JSON.stringify({...parent,change:'Compare tick changes.',rationale:'Test temporary liquidity shocks.'});
  },async(context,evidenceGap)=>{
    queries.push(evidenceGap);
    assert.equal(context.direction,direction);
    assert.deepEqual(context.featureColumns,['price']);
    assert.deepEqual(context.dataSource,data);
    assert.equal(context.horizon,5);
    return {query:evidenceGap??direction,findings:[paper,...earlierLeads,...(evidenceGap?[comparator,adapted,alternative]:[])]};
  });
  const registry=createRegistry();registry.install(extension);
  const h=await Harness.open(await openNodeSqliteStorage(join(dir,'pi.db')),{registry,models:createModels()},ctx);
  try{
    const root=await h.root(ctx);
    const input={id,direction,data,horizon:5,decisionIntervalSeconds:60,evaluationMode:'time_series',seed:42,leadPlanning:true,webResearch:true,factorSources:{},
      rules:{...minute,initial:1,children:1,generations:2,inject:0}};
    const task=await root.commit(async tx=>{
      (await tx.doc(Runs,root.id)).runs[id]={id,input,status:'queued',generations:[]};
      return tx.createTask(Run,input,{ownership:{kind:'conversation'}});
    },ctx);
    h.resume();await h.waitForTask(task,withAbortSignal(AbortSignal.timeout(10_000),ctx));
    const report=(await h.snapshot(Runs,root.id,ctx))!.runs[id];
    assert.equal(report.status,'completed',report.error);
    assert.deepEqual(queries,[undefined,gap]);
    assert.deepEqual(report.webSearches.map(({generation,query})=>[generation,query]),[[0,direction],[1,gap]]);
    assert.ok(plans.get('lead:0')?.includes(paper.url));
    assert.ok(plans.get('lead:1:research')?.includes(comparator.url));
    assert.ok(plans.get('lead:1:research')?.includes(alternative.url));
    assert.ok(plans.get('lead:2')?.includes(adapted.url));
    assert.equal(report.generations[0].benchmarks,undefined);
    const {selected,skipped}=report.factorLibrary;
    const inspirations=skipped.filter(item=>item.status==='inspiration'&&item.provenance[0].location===paper.url);
    assert.deepEqual(inspirations.map(({provenance:[source]})=>[source.citation,source.fitReason,source.originalMarket,source.originalHorizon]),
      [[paper.citation,paper.reason,paper.originalMarket,paper.originalHorizon]]);
    assert.equal(selected.length,2);
    for(const source of [comparator,adapted]){
      const factor=selected.find(item=>item.provenance.some(p=>p.location===source.url));
      assert.ok(factor);
      const pin=await h.snapshot(FactorRecord,factor.libraryId,ctx);
      assert.equal(pin?.source?.version,source.version);
      assert.equal(pin?.code,source.definition!.code);
      assert.equal(factor.adaptation,source.adaptation);
    }
    assert.equal(report.benchmarkWindows.confirmation,undefined);
    assert.ok(report.benchmarkWindows.confirmationFailure);
    const last=report.generations.at(-1);
    assert.deepEqual(last.benchmarks[0].discovery.standalone.filter(item=>item.kind==='baseline').map(item=>item.id).sort(),
      selected.map(item=>item.id).sort());
    const derivatives=last.rows.filter(row=>row.baselineId);
    assert.equal(derivatives.length,2);
    assert.ok(derivatives.every(row=>row.benchmark.status==='unconfirmed'));
  }finally{await h.close(ctx);}
});

test('a manifest-free research run keeps arXiv citations on resume and completes a targeted search through an arXiv outage',async t=>{
  const dir=await mkdtemp(join(tmpdir(),'az-arxiv-run-'));
  t.after(()=>rm(dir,{recursive:true,force:true}));
  const gap='Bid-ask bounce as an alternative to price momentum', doi='10.1234/bounce';
  const preprint='https://arxiv.org/abs/2401.03151v2', unique='https://arxiv.org/abs/2401.04237v1';
  const publication='https://doi.org/'+doi, repo='authors/momentum', sha='19d02af';
  const githubSource='https://github.com/'+repo+'/blob/'+sha+'/README.md';
  const feed=`<feed xmlns="http://www.w3.org/2005/Atom" xmlns:arxiv="http://arxiv.org/schemas/atom">
    <title>arXiv Query</title><id>urn:research-results</id><updated>2024-03-07T00:00:00Z</updated>
    <entry><id>${preprint}</id><updated>2024-03-07T00:00:00Z</updated><published>2024-01-06T00:00:00Z</published>
      <title>Price momentum and bid-ask bounce</title><author><name>Maya Lee</name></author>
      <summary>Bid-ask bounce can explain price momentum.</summary><arxiv:doi>${doi}</arxiv:doi></entry>
    <entry><id>${unique}</id><updated>2024-01-08T00:00:00Z</updated><published>2024-01-08T00:00:00Z</published>
      <title>Momentum in cryptocurrency trades</title><author><name>Lin Chen</name></author>
      <summary>Trade prices reflect temporary liquidity shocks and price momentum.</summary></entry></feed>`;
  const requests:URL[]=[];
  t.mock.method(globalThis,'fetch',async(input:string|URL|Request)=>{
    const url=new URL(input instanceof Request?input.url:input);
    requests.push(url);
    if(url.hostname==='export.arxiv.org')return requests.filter(u=>u.hostname===url.hostname).length===1
      ?new Response(feed,{headers:{'content-type':'application/atom+xml'}}):new Response('',{status:503});
    if(url.hostname==='api.crossref.org')return Response.json({message:{items:url.searchParams.get('query.bibliographic')?.includes(gap)?
      [{DOI:doi,type:'journal-article',title:['Published study of bid-ask bounce'],author:[{given:'Maya',family:'Lee'}],
        published:{'date-parts':[[2025,2,4]]}}]:[]}});
    if(url.pathname==='/search/repositories')return Response.json({items:[{full_name:repo,description:'Price momentum in trade ticks.'}]});
    if(url.pathname.endsWith('/commits'))return Response.json([{sha}]);
    if(url.pathname.endsWith('/trees/'+sha))return Response.json({tree:[{type:'blob',path:'README.md'}]});
    if(url.href==='https://raw.githubusercontent.com/'+repo+'/'+sha+'/README.md')return new Response('Momentum factor = price * 2');
    throw Error('Unexpected test request '+url);
  });
  const plans=new Map<string,string>();
  const {extension,Run}=createCogAlpha({stateDir:dir,nautilusSettings:async()=>({python:'python3',targets:[]})},{
    keys:['quality'],contract:'Return a Python factor.',prepare:async()=>({...span,rows:100,labelRows:99,columns:['price'],targetField:'price'}),
    score:async()=>({scores:{quality:1}}),compare:async factors=>({scope:{},standalone:factors.map(({id,kind})=>({id,kind})),comparisons:[]}),
  },async(_api,_ctx,key,prompt)=>{
    if(key.startsWith('lead:')){
      plans.set(key,prompt);
      return JSON.stringify({briefs:Object.fromEntries(roles.map(r=>[r.name,'Test trade price momentum.'])),...(key!=='lead:0'&&{evidenceGap:gap})});
    }
    if(key.includes(':guidance'))return '{"guidance":"Check price changes."}';
    if(key.includes(':review:')||key.endsWith(':promotion'))return '{"logic":{"pass":true,"reason":"Causal"},"codeQuality":{"pass":true,"reason":"Aligned"}}';
    if(key.startsWith('feedback:'))return '{"summary":"Check the bounce mechanism."}';
    return JSON.stringify({...parent,change:'Compare tick changes.',rationale:'Test price momentum.'});
  });
  const registry=createRegistry();registry.install(extension);
  const open=()=>openNodeSqliteStorage(join(dir,'pi.db')).then(store=>Harness.open(store,{registry,models:createModels()},ctx));
  let h=await open();
  try{
    const id='arxiv-research',root=await h.root(ctx);
    const input={id,direction:'Intraday price momentum',data:{data_cls:'TradeTick',identifiers:['BTCUSDT.BINANCE']},
      horizon:5,decisionIntervalSeconds:60,evaluationMode:'time_series',seed:42,leadPlanning:true,webResearch:true,
      rules:{...minute,initial:2,children:1,generations:2,inject:0}};
    const task=await root.commit(async tx=>{
      (await tx.doc(Runs,root.id)).runs[id]={id,input,status:'queued',pause:true,generations:[]};
      return tx.createTask(Run,input,{ownership:{kind:'conversation'}});
    },ctx);
    h.resume();
    const run=async()=>(await h.snapshot(Runs,root.id,ctx))!.runs[id];
    await t.waitFor(async()=>assert.equal((await run()).status,'paused'),{timeout:10_000});
    assert.ok((await run()).webSearches[0].urls.includes(unique));
    await h.close(ctx);
    h=await open();
    const resumed=await h.root(ctx);
    await resumed.commit(async tx=>{
      (await tx.doc(Runs,resumed.id)).runs[id].pause=false;
      await tx.signal(task,Resume,'generation:0',{action:'resume'});
    },ctx);
    h.resume();await h.waitForTask(task,withAbortSignal(AbortSignal.timeout(20_000),ctx));
    const report=await run();
    assert.equal(report.status,'completed',report.error);
    assert.deepEqual(report.webSearches.map(({generation,gap})=>[generation,gap]),[[0,undefined],[1,gap]]);
    for(const endpoint of ['export.arxiv.org','api.crossref.org','/search/repositories']){
      const searches=requests.filter(u=>u.hostname===endpoint||u.pathname===endpoint);
      assert.equal(searches.length,2,endpoint);
      assert.notEqual(searches[0].search,searches[1].search,endpoint);
    }
    assert.ok(plans.get('lead:0')?.includes(unique));
    const {selected,skipped}=report.factorLibrary;
    const leads=skipped.filter(f=>f.status==='inspiration');
    const linked=leads.filter(f=>f.provenance.some(p=>[preprint,publication].includes(p.location)));
    assert.equal(linked.length,1);
    assert.deepEqual(linked[0].provenance.map(p=>p.location).sort(),[preprint,publication].sort());
    const arxiv=leads.flatMap(f=>f.provenance).find(p=>p.location===unique);
    assert.equal(arxiv?.publication?.arxivId,'2401.04237');
    assert.equal(arxiv?.revision,'v1');
    assert.ok(arxiv?.publication?.published.startsWith('2024-01-08'));
    assert.match(arxiv?.citation??'',/Chen/);
    assert.ok(arxiv?.fitReason);
    assert.ok(skipped.some(f=>f.status==='unavailable'&&f.name==='arXiv'&&f.reason.includes('503')));
    assert.deepEqual(selected.map(f=>f.provenance[0].location),[githubSource]);
    assert.ok(selected[0].adaptation);
    const measured=report.generations.at(-1).benchmarks[0].discovery.standalone;
    assert.deepEqual(measured.filter(f=>f.kind==='baseline').map(f=>f.id),[selected[0].id]);
    assert.ok(plans.get('lead:1:research')?.includes(publication));
  }finally{await h.close(ctx);}
});

test('an explicitly selected public translation stays a canonical parent through exploratory selection and frozen confirmation',async t=>{
  const dir=await mkdtemp(join(tmpdir(),'az-manual-benchmark-'));
  t.after(()=>rm(dir,{recursive:true,force:true}));
  const pin=publicFactorPins[0], id='manual-benchmark';
  const {Run,extension}=createCogAlpha({stateDir:dir,nautilusSettings:async()=>({python:'python3',targets:[]})},{
    keys:['quality'],contract:'Python factor',describe,prepare:async c=>({...c.benchmarkWindow??span,rows:50,labelRows:40,
      columns:['open','high','low','close'],targetField:'close'}),
    score:async(code)=>({scores:{quality:1+Number(code.split('#').at(-1))}}),
    compare:async(factors,c,_signal,mode)=>{
      assert.equal(mode,'time_series');
      const original=factors.find(f=>f.kind==='baseline')!;
      assert.equal(original.code,pin.code);
      return {scope:{},standalone:controls.map(id=>({id,kind:'control'})),comparisons:factors.filter(f=>f.kind==='candidate')
        .flatMap(f=>[original.id,...controls].map(referenceId=>({candidateId:f.id,referenceId,
          referenceKind:referenceId===original.id?'baseline':'control',status:'better'})))};
    },
  },async(_api,_ctx,key)=>{
    if(key.includes(':guidance'))return '{"guidance":"Check OHLC."}';
    if(key.includes(':review:')||key.includes(':promotion'))return '{"logic":{"pass":true,"reason":"Measured"},"codeQuality":{"pass":true,"reason":"Current observations"}}';
    if(key.startsWith('feedback:'))return '{"summary":"Discovery scores."}';
    return JSON.stringify({name:'Adaptation',code:'def factor(df): return df.close #'+key.split(':')[0],formula:'close',
      hypothesis:'The current close predicts returns.',inputs:{fields:['close']},evaluationMode:'time_series',
      change:'Use the current close.',rationale:'Test variation in levels.'});
  });
  const registry=createRegistry();registry.install(extension);
  const h=await Harness.open(await openNodeSqliteStorage(join(dir,'pi.db')),{registry,models:createModels()},ctx);
  try{
    const root=await h.root(ctx);
    const task=await root.commit(async tx=>{
      await installPublicFactors(tx);
      (await tx.doc(Runs,root.id)).runs[id]={id,generations:[],status:'queued'};
      return tx.createTask(Run,{id,seed:42,horizon:5,decisionIntervalSeconds:60,evaluationMode:'time_series',factorSources:{},
        parentRevisionIds:[pin.id],rules:{...minute,generations:1,initial:2,children:3,parents:1}},{ownership:{kind:'conversation'}});
    },ctx);
    h.resume();const settled=await h.waitForTask(task,withAbortSignal(AbortSignal.timeout(10_000),ctx));
    const report=(await h.snapshot(Runs,root.id,ctx))!.runs[id];
    assert.equal(report.status,'completed',report.error??JSON.stringify(settled.state));
    const [baseline]=report.factorLibrary.selected, [first,last]=report.generations;
    assert.equal(baseline.libraryId,pin.id);
    assert.match(baseline.adaptation,/local translation/i);
    assert.deepEqual(report.parentSelection.eligible,[pin.id]);
    const earlier=first.rows[1];
    assert.deepEqual(earlier.parents,[pin.id]);
    assert.deepEqual(earlier.revisions[0].parentRevisionIds,[pin.id]);
    assert.equal(earlier.baselineId,baseline.id);
    assert.equal(earlier.benchmark.status,'unconfirmed');
    assert.deepEqual(first.parents,[earlier.id]);
    const recorded=await h.snapshot(FactorRecord,earlier.revisions[0].libraryId,ctx);
    assert.equal(recorded?.validation,'eligible');
    assert.equal(recorded?.qualification,'absolute_scores');
    assert.equal(recorded?.benchmark?.status,'unconfirmed');
    assert.deepEqual(last.rows[0].parents,[earlier.id]);
    assert.equal(last.rows[1].operation,'crossover');
    assert.equal(last.rows[1].parents.length,2);
    assert.ok(last.rows[1].revisions[0].parentLibraryIds.includes(pin.id));
    const terminal=last.rows.find(row=>row.baselineId===baseline.id);
    assert.deepEqual(terminal.parents,[pin.id]);
    assert.deepEqual(terminal.revisions[0].parentLibraryIds,[pin.id]);
    assert.equal(terminal.benchmark.status,'supported');
    assert.equal(terminal.promotion.status,'confirmed');
    assert.equal((await h.snapshot(FactorRecord,terminal.revisions[0].libraryId,ctx))?.benchmark?.status,'supported');
  }finally{await h.close(ctx);}
});

test('the persisted discovery shortlist controls all holdout reads, signs and independent reviews',async t=>{
  const dir=await mkdtemp(join(tmpdir(),'az-signed-confirmation-'));
  t.after(()=>rm(dir,{recursive:true,force:true}));
  const prepared:string[]=[],heldOut:number[]=[],calls:string[]=[];
  let report:()=>Promise<any>;
  const coverage={rows:100,labelRows:99,columns:['price'],targetField:'price'};
  const driver:Driver={keys:['ic','rank_ic','icir','rank_icir','mi'],contract:'Python factor',describe,
    prepare:async c=>{
      prepared.push(c.benchmarkPhase);
      if(c.benchmarkPhase==='confirmation'){
        const r=await report();
        assert.deepEqual(r.confirmationShortlist,[{id:'0.0',revisionId:'0.0@1',direction:-1},{id:'0.1',revisionId:'0.1@1',direction:-1}]);
      }
      return coverage;
    },
    score:async(code,c)=>{
      const index=Number(code.split('#').at(-1));
      if(index===3)return {failure:'EVALUATOR_TIMEOUT'};
      const confirming=c.benchmarkPhase==='confirmation';
      if(confirming)heldOut.push(index);
      const slope=confirming?[-.5,.6,.2][index]:[-.9,-.8,.1][index];
      return {scores:{ic:slope,rank_ic:slope,rank_icir:null,icir:null,mi:null},
        coverage:{sufficientSupport:true,supportedDirection:Math.sign(slope)}};
    },
  };
  const {extension,Run}=createCogAlpha({stateDir:dir,nautilusSettings:async()=>({python:'python3',targets:[]})},driver,async(_api,_ctx,key)=>{
    calls.push(key);
    if(key.includes(':guidance'))return '{"guidance":"Use price."}';
    if(key.includes(':review:')||key.includes(':promotion'))return '{"logic":{"pass":true,"reason":"Causal"},"codeQuality":{"pass":true,"reason":"Aligned"}}';
    if(key.startsWith('feedback:'))return '{"summary":"Results."}';
    return JSON.stringify({...parent,code:parent.code+' #'+key.split(':')[0].split('.')[1]});
  });
  const registry=createRegistry();registry.install(extension);
  const h=await Harness.open(await openNodeSqliteStorage(join(dir,'pi.db')),{registry,models:createModels()},ctx);
  try{
    const root=await h.root(ctx),id='signed';
    report=async()=>(await h.snapshot(Runs,root.id,ctx))!.runs[id];
    const task=await root.commit(async tx=>{
      (await tx.doc(Runs,root.id)).runs[id]={id,generations:[],status:'queued'};
      return tx.createTask(Run,{id,seed:42,decisionIntervalSeconds:60,evaluationMode:'time_series',
        rules:{...minute,qualified:.25,generations:0,initial:4}},{ownership:{kind:'conversation'}});
    },ctx);
    h.resume();await h.waitForTask(task,withAbortSignal(AbortSignal.timeout(10000),ctx));
    const r=await report();
    assert.equal(r.status,'completed',r.error);
    const [generation]=r.generations,[inverse,flipped,other,timeout]=generation.rows;
    assert.deepEqual(generation.confirmationShortlist,r.confirmationShortlist);
    assert.deepEqual(prepared,['discovery','confirmation']);
    assert.deepEqual(heldOut,[0,1]);
    assert.deepEqual(generation.elites,[inverse.id]);
    assert.equal(inverse.rawScores.rank_ic,-.9);
    assert.equal(inverse.confirmation.scores.rank_ic,.5);
    assert.equal(flipped.confirmation.scores.rank_ic,-.6);
    assert.equal(flipped.confirmation.status,'failed');
    assert.equal(other.confirmation.status,'unconfirmed');
    assert.equal(timeout.failure,'EVALUATOR_TIMEOUT');
    assert.equal(timeout.revisions.length,1);
    assert.equal(calls.some(c=>c.includes('repair')),false);
    assert.deepEqual(calls.filter(c=>c.endsWith(':promotion')),[inverse.id+':promotion']);
  }finally{await h.close(ctx);}
});

test('opt-in fixed return control gates ordinary candidates at discovery and at held-out settlement',async t=>{
  const {runAdmission,sameRunAdmission}=await import('../src/research-context.ts');
  const admission=runAdmission({fixedReturnControlLag:3});
  assert.equal(admission.fixedReturnControlLag,3);
  assert.equal(sameRunAdmission(admission,runAdmission({fixedReturnControlLag:5})),false);
  assert.equal(runAdmission({}).fixedReturnControlLag,undefined);
  for(const val of [false,1,1.5,257,'3'])assert.throws(()=>runAdmission({fixedReturnControlLag:val}),/BAD_REQUEST/);
  const dir=await mkdtemp(join(tmpdir(),'az-fixed-control-'));
  t.after(()=>rm(dir,{recursive:true,force:true}));
  const phases:string[]=[],calls:string[]=[];
  const fixed='control:trailing-return:3';
  const receipt=(phase:'discovery'|'confirmation')=>({schema:1 as const,modes:['time_series' as const],
    digest:(phase==='discovery'?'a':'b').repeat(64),spec:{
      benchmarkPhase:phase,benchmarkWindow:windows[phase],horizon:1,
      decisionIntervalSeconds:60,maxQuoteAgeSeconds:60,fixedReturnControlLag:3
    },
  });
  const support=(id:string)=>({factorIds:[id,...controls,fixed],scoredRows:50,pairedRows:52,sufficientSupport:true});
  const score=(index:number)=>({ic:1-index/10,rank_ic:1-index/10,icir:null,rank_icir:null,mi:null});
  const driver:Driver={keys:['ic','rank_ic','icir','rank_icir','mi'],contract:'Python factor',describe,
    prepare:async c=>({rows:100,labelRows:99,columns:['price'],targetField:'price',preparedBenchmarkReceipt:receipt(c.benchmarkPhase)}),
    score:async(code)=>({scores:score(Number(code.split('#').at(-1))),coverage:{sufficientSupport:true,supportedDirection:1}}),
    compare:async(factors,c)=>{
      assert.equal(c.fixedReturnControlLag,3);
      assert.ok(factors.every(f=>f.kind==='candidate'));
      const confirm=c.benchmarkPhase==='confirmation';
      const ids=factors.map(f=>f.id);
      phases.push((confirm?'confirmation':'discovery')+':'+ids.join(','));
      if(confirm)assert.equal(c.directions[fixed],1);
      return {scope:{evaluationMode:'time_series',...receipt(c.benchmarkPhase).spec,verifiedBenchmarkReceipt:receipt(c.benchmarkPhase)},standalone:[
        ...controls.map(id=>({id,kind:'control',direction:1 as const})),
        {id:fixed,kind:'control',version:'1',direction:1 as const,code:'trusted code'},
        ...ids.map(id=>({id,kind:'candidate',direction:1 as const,rawScores:score(Number(id.split('.')[1]))}))
      ],comparisons:ids.flatMap(id=>[...controls,fixed].map(referenceId=>({
        candidateId:id,referenceId,referenceKind:'control',
        status: referenceId===fixed&&id==='0.0'?'recycled':referenceId===fixed&&confirm&&id==='0.1'?'no_gain':'better',
        candidate:{scores:{rank_ic:.8}},reference:{scores:{rank_ic:.1}},delta:{rank_ic:.7},
        coverage:referenceId===fixed&&confirm&&id==='0.2'?{factorIds:[id,fixed],pairedRows:50,scoredRows:0}:support(id),
      })))};
    },
  };
  const {extension,Run}=createCogAlpha({stateDir:dir,nautilusSettings:async()=>({python:'python3',targets:[]})},driver,async(_api,_ctx,key)=>{
    calls.push(key);
    if(key.includes(':guidance'))return '{"guidance":"Use price."}';
    if(key.includes(':review:')||key.includes(':promotion'))return '{"logic":{"pass":true,"reason":"Causal"},"codeQuality":{"pass":true,"reason":"Aligned"}}';
    if(key.startsWith('feedback:'))return '{"summary":"Results."}';
    return JSON.stringify({...parent,code:parent.code+' #'+key.split(':')[0].split('.')[1]});
  });
  const registry=createRegistry();registry.install(extension);
  const h=await Harness.open(await openNodeSqliteStorage(join(dir,'pi.db')),{registry,models:createModels()},ctx);
  try{
    const root=await h.root(ctx),id='fixed';
    const task=await root.commit(async tx=>{
      (await tx.doc(Runs,root.id)).runs[id]={id,generations:[],status:'queued',admission};
      return tx.createTask(Run,{id,...admission,seed:42,horizon:1,decisionIntervalSeconds:60,maxQuoteAgeSeconds:60,evaluationMode:'time_series',
        rules:{...minute,elite:.15,qualified:.15,generations:0,initial:6}},{ownership:{kind:'conversation'}});
    },ctx);
    h.resume();await h.waitForTask(task,withAbortSignal(AbortSignal.timeout(10000),ctx));
    const report=(await h.snapshot(Runs,root.id,ctx))!.runs[id];
    assert.equal(report.status,'completed',report.error);
    const [generation]=report.generations;
    assert.equal(generation.rows[0].benchmark.status,'unsupported');
    assert.equal(generation.rows[1].confirmation.status,'failed');
    assert.equal(generation.rows[2].benchmark.status,'unconfirmed');
    assert.equal(generation.rows[3].confirmation.status,'passed');
    assert.deepEqual(generation.elites,['0.3','0.4']);
    assert.deepEqual(phases,['discovery:0.0,0.1,0.2,0.3,0.4,0.5','confirmation:0.1,0.2,0.3,0.4']);
    assert.deepEqual(calls.filter(key=>key.endsWith(':promotion')).sort(),['0.3:promotion','0.4:promotion']);
  }finally{await h.close(ctx);}
});

test('fixed-control verdict binds both evaluator receipts to prepared evidence and score arithmetic',()=>{
  const fixed='control:trailing-return:3',id='candidate';
  const row={id} as Candidate;
  const prepared=(phase:'discovery'|'confirmation')=>({schema:1 as const,modes:['time_series' as const],
    digest:(phase==='discovery'?'a':'b').repeat(64),spec:{benchmarkPhase:phase,benchmarkWindow:windows[phase],
      horizon:1,decisionIntervalSeconds:60,maxQuoteAgeSeconds:60,fixedReturnControlLag:3}});
  const phase=(p:'discovery'|'confirmation'):BenchmarkResult=>({
    scope:{...prepared(p).spec,evaluationMode:'time_series',verifiedBenchmarkReceipt:prepared(p)},
    standalone:[...controls.map(id=>({kind:'control',id})),{kind:'control',id:fixed,direction:1,code:'trusted control',version:'1'}],
    comparisons:[...controls,fixed].map(referenceId=>({candidateId:id,referenceId,referenceKind:'control',status:'better',
      coverage:{factorIds:[id,fixed],sufficientSupport:true,scoredRows:40,pairedRows:50},
      candidate:{scores:{rank_ic:.8}},reference:{scores:{rank_ic:.1}},delta:{rank_ic:.7}})),
  });
  const make=()=>({evaluationMode:'time_series' as const,discovery:phase('discovery'),confirmation:phase('confirmation'),
    prepared:{discovery:prepared('discovery'),confirmation:prepared('confirmation')}});
  const verdict=(g:ReturnType<typeof make>)=>improvementVerdict(row,undefined,g,windows,[],false,3).status;
  assert.equal(verdict(make()),'supported');
  for(const invalidate of [
    (g:ReturnType<typeof make>)=>delete g.confirmation.scope.verifiedBenchmarkReceipt,
    (g:ReturnType<typeof make>)=>g.confirmation.scope.verifiedBenchmarkReceipt=g.discovery.scope.verifiedBenchmarkReceipt,
    (g:ReturnType<typeof make>)=>g.confirmation.scope.benchmarkWindow=windows.discovery,
    (g:ReturnType<typeof make>)=>g.confirmation.scope.evaluationMode='cross_sectional',
    (g:ReturnType<typeof make>)=>g.confirmation.scope.maxQuoteAgeSeconds=61,
    (g:ReturnType<typeof make>)=>g.confirmation.scope.verifiedBenchmarkReceipt={...g.prepared.confirmation,digest:'f'.repeat(64)},
    (g:ReturnType<typeof make>)=>g.confirmation.comparisons.at(-1)!.delta!.rank_ic=.77,
    (g:ReturnType<typeof make>)=>g.confirmation.comparisons.at(-1)!.delta!.rank_ic=Infinity,
    (g:ReturnType<typeof make>)=>delete g.confirmation.comparisons.at(-1)!.coverage!.sufficientSupport,
    (g:ReturnType<typeof make>)=>g.confirmation.standalone.push(g.confirmation.standalone.at(-1)!),
    (g:ReturnType<typeof make>)=>g.confirmation.comparisons.push(g.confirmation.comparisons.at(-1)!),
    (g:ReturnType<typeof make>)=>{
      g.prepared.confirmation.spec.horizon=2;
      g.confirmation.scope.horizon=2;
      g.confirmation.scope.verifiedBenchmarkReceipt=structuredClone(g.prepared.confirmation);
    },
  ]){
    const g=make(); invalidate(g); assert.equal(verdict(g),'unconfirmed');
  }
});

test('seed-only resumes and completes generation zero with repairs and confirmation but no inherited definitions',async t=>{
  const dir=await mkdtemp(join(tmpdir(),'az-independent-seed-'));
  t.after(()=>rm(dir,{recursive:true,force:true}));
  const hidden={...parent,id:'prior',name:'PRIVATE_DEFINITION_SENTINEL',hypothesis:'PRIVATE_DEFINITION_SENTINEL'};
  const manifest=join(dir,'library.json');
  await writeFile(manifest,JSON.stringify({version:'one',factors:[hidden]}));
  const calls:string[]=[], scores:string[]=[], preparations:string[]=[];
  const registry=createRegistry();
  const {Run,extension}=createCogAlpha({stateDir:dir,nautilusSettings:async()=>({python:'python3',targets:[]})},{
    keys:['ic','rank_ic'],contract:'Return Python',describe,
    prepare:async c=>{
      preparations.push(c.benchmarkPhase);
      return {rows:100,labelRows:99,columns:['price'],snapshotId:c.benchmarkPhase};
    },
    preflight:async code=>code.includes('bad_seed')?{failure:'FACTOR_INPUT',detail:'Synthetic preflight failure'}:{},
    score:async(code,c)=>{
      scores.push(c.benchmarkPhase);
      assert.ok(code.includes('fixed_seed'));
      assert.equal(c.factorSources,undefined);
      return {scores:{ic:1,rank_ic:1}};
    }
  },async(_api,_ctx,id,prompt,_sampling,_role,target)=>{
    calls.push(id);
    assert.doesNotMatch(prompt,/PRIVATE_DEFINITION_SENTINEL|search_public_research|search_local_factors|unchanged parent/);
    assert.equal(target?.localFactorSearch,undefined);
    assert.equal(target?.publicSearch,undefined);
    if(id.startsWith('lead:')){
      assert.match(prompt,/using the requested scope and available inputs/);
      assert.doesNotMatch(prompt,/chosen from prior scores/);
      return JSON.stringify({briefs:Object.fromEntries(roles.map(({name})=>[name,'Rank observed prices.']))});
    }
    if(id.startsWith('feedback:'))return '{"summary":"Seed measured."}';
    if(id.endsWith(':guidance'))return '{"guidance":"Rank observed prices"}';
    if(id.includes(':review:')||id.endsWith(':promotion'))return '{"logic":{"pass":true,"reason":"Aligned"},"codeQuality":{"pass":true,"reason":"Causal"}}';
    const code=id.includes('_repair:')?'def factor(df):\n    return df.price # fixed_seed':'bad_seed';
    return JSON.stringify({...parent,code});
  },async()=>assert.fail('No public or prior-library discovery in seed-only mode'));
  registry.install(extension);
  const open=()=>openNodeSqliteStorage(join(dir,'pi.db')).then(store=>Harness.open(store,{registry,models:createModels()},ctx));
  let h=await open();
  try{
    const root=await h.root(ctx),id='isolated-seed';
    const task=await root.commit(async tx=>{
      const runs=(await tx.doc(Runs,root.id)).runs;
      runs.previous={id:'previous',input:{end:'1990-01-01'},generations:[{rows:[{id:'0.0',revisions:[hidden]}]}]};
      runs[id]={id,input:{seedOnly:true},generations:[],status:'queued',pause:true};
      return tx.createTask(Run,{id,seed:42,seedOnly:true,decisionIntervalSeconds:60,evaluationMode:'time_series',
        leadPlanning:true,webResearch:true,leadWebSearch:true,localFactorSearch:true,factorSources:{local:[manifest]},
        rules:{...minute,generations:0,initial:1,repairs:1}},{ownership:{kind:'conversation'}});
    },ctx);
    h.resume();
    const run=async()=>(await h.snapshot(Runs,root.id,ctx))!.runs[id];
    await t.waitFor(async()=>assert.equal((await run()).status,'paused'),{timeout:5000});
    assert.deepEqual(calls,[]);
    assert.equal((await run()).factorLibrary,undefined);
    await h.close(ctx);
    h=await open();
    const reopened=await h.root(ctx);
    await reopened.commit(async tx=>{
      (await tx.doc(Runs,reopened.id)).runs[id].pause=false;
      await tx.signal(task,Resume,'generation:0',{action:'resume'});
    },ctx);
    h.resume();
    await h.waitForTask(task,withAbortSignal(AbortSignal.timeout(10_000),ctx));
    const report=await run();
    assert.equal(report.status,'completed');
    assert.equal(report.input.seedOnly,true);
    assert.deepEqual(report.generations.map(g=>g.index),[0]);
    assert.equal(report.factorLibrary,undefined);
    assert.equal(report.generations[0].rows.length,1);
    const [row]=report.generations[0].rows;
    assert.equal(row.operation,'seed');
    assert.deepEqual(row.parents,[]);
    assert.equal(row.revisions.length,2);
    assert.deepEqual(row.revisions[0].parentLibraryIds,[]);
    assert.deepEqual(row.revisions[1].parentLibraryIds,[row.revisions[0].libraryId]);
    assert.ok(calls.some(id=>id.includes('_repair:')));
    assert.ok(!calls.some(id=>/^(?:lead:|feedback:)?1(?:[.:]|$)|(?:mutation|crossover)/.test(id)));
    assert.deepEqual(preparations,['discovery','confirmation']);
    assert.deepEqual(scores,['discovery','confirmation']);
    assert.equal(row.confirmation.status,'passed',row.confirmation.detail);
  }finally{await h.close(ctx);}
});
