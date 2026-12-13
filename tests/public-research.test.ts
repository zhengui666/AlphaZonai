import assert from 'node:assert/strict';
import test from 'node:test';
import {Store} from '../src/store.ts';
import {ctx} from '../src/store.ts';
import {searchExactPublicResearch} from '../src/public-research.ts';
import {discoverFactors} from '../src/factor-discovery.ts';
import {PublicResearchSearch,leadSearches,prepareSearch,resolveSources} from '../src/research-tools.ts';
import {designPrompt} from '../src/candidate-prompts.ts';
import {RunRecord} from '../src/run-state.ts';

const manifestURL='https://example.org/factors.json';
const full='authors/pressure',ref='a5b0e7d';
const code='def factor(df):\n    return df["bid_size"] - df["ask_size"]';
const definition={id:'pressure',name:'Quote pressure',formula:'bid_size - ask_size',code,
  evaluationMode:'time_series',inputs:{fields:['bid_size','ask_size']}};
const native=['bid_size','bidsize','ask_size'];
const study={runId:'example',fieldCatalog:{time_series:{native,index:['ts','instrument'],derived:[],aliases:Object.fromEntries(native.map(name=>[name,name]))}},check:async()=>({})};
const github=(manifest:unknown,date='1970-01-01T00:00:00Z')=>async(input:string)=>{
  const url=new URL(input);
  if(url.pathname==='/search/repositories')return Response.json({items:[{full_name:full,description:'Order flow and quote pressure.'}]});
  if(url.pathname.endsWith('/commits'))return Response.json([{sha:ref,commit:{committer:{date}}}]);
  if(url.pathname.includes('/git/trees/'))return Response.json({tree:[{type:'blob',path:'README.md'},{type:'blob',path:'examples/factors.json'}]});
  if(url.pathname.endsWith('factors.json'))return Response.json(manifest);
  if(url.pathname.endsWith('README.md'))return new Response('Quote pressure = bidSize - ask_size');
  throw Error('Unexpected URL '+input);
};

test('a README equation stays a quotation and adapted manifests never become originals through GitHub',async t=>{
  const manifest={version:'1.5',factors:[{...definition,adapted:true}]};
  t.mock.method(globalThis,'fetch',github(manifest));
  const findings=await searchExactPublicResearch('github','"order flow" in:description');
  assert.equal(findings.length,2);
  const readme=findings.find(f=>f.url.endsWith('README.md'))!;
  assert.match(readme.mechanism!,/bidSize - ask_size/);
  assert.equal(readme.definition,undefined);
  const [direct,search]=await Promise.all([
    discoverFactors({...study,sources:{public:[manifestURL]}}),
    discoverFactors({...study,findings}),
  ]);
  for(const inventory of [direct,search]){
    assert.deepEqual(inventory.selected,[]);
    const source=inventory.skipped.find(s=>s.code==='SOURCE_ADAPTED')!.provenance[0];
    assert.equal(source.revision,'1.5');
    assert.equal(source.adapted,true);
    assert.equal(source.formula,definition.formula);
    assert.equal(source.codeSha256?.length,64);
  }
});

test('versioned originals retain their code and must pass preflight before comparison',async t=>{
  t.mock.method(globalThis,'fetch',github({version:'7',factors:[definition]}));
  const findings=await searchExactPublicResearch('github','order flow');
  const result=await discoverFactors({...study,findings});
  assert.equal(result.selected.length,1);
  assert.equal(result.selected[0].code,code);
  assert.match(result.selected[0].provenance[0].location,/a5b0e7d/);
  assert.equal(result.selected[0].canDerive,false);
  const rejected=await discoverFactors({...study,findings,check:async()=>({failure:'FACTOR_INPUT',detail:'Unknown field.'})});
  assert.deepEqual(rejected.selected,[]);
  assert.ok(rejected.skipped.some(s=>s.code==='PREFLIGHT_FAILED'&&s.reason.includes('FACTOR_INPUT')));
});

test('GitHub respects the exclusive cutoff across searches, cache hits and reused definitions',async t=>{
  const session=new Store(':memory:',[]),sessionKey=crypto.randomUUID();
  t.after(()=>session.close(ctx));
  const api={sessionKey,snapshot:session.snapshot.bind(session),commit:session.commit.bind(session)};
  const date='2024-02-10T12:00:00Z',cutoff=BigInt(Date.parse(date))*1000000n;
  const query='"order flow"    in:description';
  const fetch=t.mock.method(globalThis,'fetch',github({version:'7',factors:[definition]},date));
  const search=async(confirmationStartNs?:string)=>{
    await session.commit(tx=>prepareSearch(tx,sessionKey,{runId:'study',generation:0,context:{confirmationStartNs}}),ctx);
    return JSON.parse(await PublicResearchSearch.execute({provider:'github',query},api,ctx));
  };
  const current=await search();
  assert.equal(current.results.length,2);
  // Even if the API ignores until, a commit at the exact start cannot be cited.
  assert.equal((await search(String(cutoff))).status,'no_match');
  assert.equal(await session.commit(tx=>resolveSources(tx,sessionKey,[current.results[0].id]),ctx),undefined);
  const later=String(cutoff+1n);
  const historic=await search(later);
  assert.equal(historic.results.length,2);
  assert.deepEqual(await search(later),historic);
  const urls=fetch.mock.calls.map(call=>new URL(String(call.arguments[0])));
  assert.deepEqual(urls.filter(u=>u.pathname.endsWith('/commits')).map(u=>u.searchParams.get('until')),
    [null,'2024-02-10T11:59:59Z',date]);
  assert.ok(urls.filter(u=>u.pathname==='/search/repositories').every(u=>u.searchParams.get('q')===query));
  const [{findings}]=await session.commit(tx=>leadSearches(tx,sessionKey),ctx);
  assert.equal((await discoverFactors({...study,findings,confirmationStartNs:String(cutoff)})).selected.length,0);
  assert.equal((await discoverFactors({...study,findings,confirmationStartNs:later})).selected.length,1);
  assert.deepEqual(await search(),current);
  assert.equal(fetch.mock.callCount(),urls.length);
});

test('historical GitHub lookups never fall back to the current repository description',async t=>{
  const source=github({});
  let missing=true;
  t.mock.method(globalThis,'fetch',async(input:string)=>new URL(input).pathname.endsWith('/commits')?
    missing?Response.json([]):new Response('',{status:503}):source(input));
  const search=(start?:string)=>searchExactPublicResearch('github','unrelated',undefined,start);
  assert.match((await search())[0].mechanism!,/Order flow/);
  assert.deepEqual(await search('200'),[]);
  missing=false;
  const failed=await search('200');
  assert.deepEqual(failed.map(f=>f.status),['unavailable']);
  assert.match(failed[0].reason,/503/);
});

test('provider queries preserve exact text, avoid unrelated downloads and keep abstracts as literature',async t=>{
  const paper={DOI:'10.1234/OFI',title:['Quote imbalance'],published:{'date-parts':[[2022]]},author:[{family:'Lee'}],
    abstract:'<jats:p>Quote pressure = bidSize - ask_size</jats:p>'};
  const query='ti:"liquidity    reversal"';
  const fetch=t.mock.method(globalThis,'fetch',async (input:string)=>{
    const url=new URL(input);
    if(url.hostname==='api.crossref.org'){
      assert.equal(url.searchParams.get('query.bibliographic'),query);
      return Response.json({message:{items:[paper,{...paper,DOI:paper.DOI.toLowerCase()}]}});
    }
    if(url.pathname==='/search/repositories')return Response.json({items:[{full_name:full,description:'Other method'}]});
    throw Error('Unexpected URL '+input);
  });
  const papers=await searchExactPublicResearch('crossref',query);
  assert.equal(papers.length,1);
  assert.match(papers[0].mechanism!,/Quote pressure/);
  assert.equal(papers[0].definition,undefined);
  assert.equal(papers[0].publication?.doi,'10.1234/ofi');
  const results=await searchExactPublicResearch('github','portfolio optimization');
  assert.equal(results.length,1);
  assert.equal(fetch.mock.callCount(),2);
  await assert.rejects(searchExactPublicResearch('github','test',AbortSignal.abort()),{name:'AbortError'});
});

test('Lead and Research share public results, reject private queries and cite only visible sources',async t=>{
  const session=new Store(':memory:',[]);
  t.after(()=>session.close(ctx));
  const runId='test-run-23145';
  await session.commit(tx=>tx.edit(RunRecord,runId,{id:runId,researchSearches:[]}),ctx);
  const create=async(candidateId?:string)=>{
    const sessionKey=await session.commit(async tx=>{
      const id=crypto.randomUUID();
      await prepareSearch(tx,id,{runId,generation:0,candidateId,context:{confirmationStartNs:'200'}});
      return id;
    },ctx);
    const api={sessionKey,snapshot:session.snapshot.bind(session),commit:session.commit.bind(session)};
    return {id:sessionKey,search:async(query:string)=>{
      const response=await PublicResearchSearch.execute({query,provider:'github'},api,ctx);
      return JSON.parse(response);
    }};
  };
  const lead=await create(),research=await create('0.0');
  const mock=t.mock.method(globalThis,'fetch',github({schemaVersion:5,run:'later',benchmarkWindows:{confirmation:{endExclusiveNs:'201'}},factors:[definition]}));
  for(const role of [lead,research]){
    assert.equal((await role.search('from /home/user/file')).status,'rejected');
    assert.equal((await role.search(runId)).status,'rejected');
  }
  assert.equal(mock.mock.callCount(),0);
  const query='quote pressure';
  const [first,second]=await Promise.all([lead.search(query),research.search(query)]);
  assert.deepEqual(first,second);
  assert.equal(first.results.length,1);
  const cited=first.results[0];
  assert.match(cited.url,/README/);
  assert.deepEqual(await research.search(query),first);
  assert.equal(mock.mock.callCount(),5);
  const entries=await session.commit(tx=>leadSearches(tx,lead.id),ctx);
  assert.equal(entries.length,1);
  assert.equal(entries[0].findings.length,2);
  const run=await session.snapshot(RunRecord,runId,ctx);
  assert.deepEqual(run?.researchSearches,[{...entries[0].record,candidateId:'0.0'}]);
  const used=await session.commit(tx=>resolveSources(tx,research.id,[cited.id]),ctx);
  assert.deepEqual(used?.sources,[{id:cited.id,title:cited.title,url:cited.url}]);
  assert.equal(await session.commit(tx=>resolveSources(tx,research.id,['ref:fake']),ctx),undefined);
  const unseen=await create('0.1');
  assert.equal(await session.commit(tx=>resolveSources(tx,unseen.id,[cited.id]),ctx),undefined);
  await session.commit(tx=>prepareSearch(tx,lead.id,{runId,generation:1,context:{confirmationStartNs:'200'}}),ctx);
  assert.deepEqual(await session.commit(tx=>leadSearches(tx,lead.id),ctx),[]);
  const forwarded=await session.commit(tx=>resolveSources(tx,lead.id,[cited.id]),ctx);
  assert.equal(forwarded?.sources[0].mechanism,cited.mechanism);
  await session.commit(tx=>prepareSearch(tx,unseen.id,{runId,generation:1,candidateId:'0.1',context:{},sources:forwarded!.sources}),ctx);
  assert.deepEqual(await session.commit(tx=>resolveSources(tx,unseen.id,[cited.id]),ctx),used);
  assert.equal(mock.mock.callCount(),5);
});

test('Research receives the mechanism and inputs from the selected manifest only',async t=>{
  const session=new Store(':memory:',[]),sessionKey=crypto.randomUUID();
  t.after(()=>session.close(ctx));
  t.mock.method(globalThis,'fetch',github({version:'7',factors:[definition]}));
  await session.commit(tx=>prepareSearch(tx,sessionKey,{runId:'study',generation:0,context:{}}),ctx);
  const api={sessionKey,snapshot:session.snapshot.bind(session),commit:session.commit.bind(session)};
  const {results}=JSON.parse(await PublicResearchSearch.execute({provider:'github',query:'order flow'},api,ctx));
  const id=results.find(result=>result.url.endsWith('factors.json')).id;
  const selected=await session.commit(tx=>resolveSources(tx,sessionKey,[id]),ctx);
  const prompt=await designPrompt({id:'0.0',config:{webResearch:true},role:{},operation:'seed',ancestors:[],sources:selected!.sources},
    {},'generation',['time_series']);
  const {sources}=JSON.parse(prompt.split('\n').at(-1)!);
  assert.ok(prompt.indexOf('"sources":')<prompt.indexOf('"branch":'));
  assert.equal(sources.length,1);
  assert.equal(sources[0].mechanism,definition.formula);
  assert.deepEqual(sources[0].requires,definition.inputs.fields);
});

test('a shared arXiv search exposes only versions available before each study’s confirmation',async t=>{
  const session=new Store(':memory:',[]);
  t.after(()=>session.close(ctx));
  const query='ti:"price response"';
  const fetch=t.mock.method(globalThis,'fetch',async()=>new Response(
    '<feed xmlns="http://www.w3.org/2005/Atom"><entry><id>https://arxiv.org/abs/2312.00123v2</id>'+
    '<title>Price response</title><published>2023-12-01T00:00:00Z</published>'+
    '<updated>2024-02-10T12:00:00Z</updated></entry></feed>'));
  const cutoff=BigInt(Date.parse('2024-02-10T12:00:00Z'))*1000000n;
  for(const delta of [0n,1n]){
    const sessionKey=crypto.randomUUID();
    const context={confirmationStartNs:String(cutoff+delta)};
    await session.commit(tx=>prepareSearch(tx,sessionKey,{runId:sessionKey,generation:0,context}),ctx);
    const api={sessionKey,snapshot:session.snapshot.bind(session),commit:session.commit.bind(session)};
    const result=JSON.parse(await PublicResearchSearch.execute({provider:'arxiv',query},api,ctx));
    const [entry]=await session.commit(tx=>leadSearches(tx,sessionKey),ctx);
    assert.equal(result.results.length,Number(delta));
    assert.equal(entry.findings.length,Number(delta));
  }
  assert.equal(fetch.mock.callCount(),1);
});

test('an unavailable provider can recover and the next empty result is cached',async t=>{
  const session=new Store(':memory:',[]);
  t.after(()=>session.close(ctx));
  const sessionKey=await session.commit(async tx=>{
    const id=crypto.randomUUID();
    await prepareSearch(tx,id,{runId:'retry-study',generation:0,context:{}});
    return id;
  },ctx);
  let count=0;
  t.mock.method(globalThis,'fetch',async()=>++count===1?new Response('',{status:503}):Response.json({items:[]}));
  const api={sessionKey,snapshot:session.snapshot.bind(session),commit:session.commit.bind(session)};
  const query=async()=>JSON.parse((await PublicResearchSearch.execute({query:'liquidity',provider:'github'},api,ctx)));
  assert.equal((await query()).status,'unavailable');
  assert.equal((await query()).status,'no_match');
  assert.equal((await query()).status,'no_match');
  assert.equal(count,2);
  const records=await session.commit(tx=>leadSearches(tx,sessionKey),ctx);
  assert.equal(records.length,2);
  assert.match(records[0].record.error!,/503/);
  assert.equal(records[1].record.error,undefined);
});

test('reuses full revision files and fetches a new revision',async t=>{
  let revision='a'.repeat(40),reads=0;
  t.mock.method(globalThis,'fetch',async(input:string)=>{
    const url=new URL(input);
    if(url.pathname==='/search/repositories')return Response.json({items:[{full_name:'test/cache',description:'cache'}]});
    if(url.pathname.endsWith('/commits'))return Response.json([{sha:revision}]);
    reads++;
    if(url.pathname.includes('/git/trees/'))return Response.json({tree:[{type:'blob',path:'README.md'}]});
    return new Response('cache result');
  });
  await searchExactPublicResearch('github','cache');
  await searchExactPublicResearch('github','cache');
  assert.equal(reads,2);
  revision='b'.repeat(40);
  await searchExactPublicResearch('github','cache');
  assert.equal(reads,4);
});
