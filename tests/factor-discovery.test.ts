import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {mkdtemp,rm,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test,{type TestContext} from 'node:test';
import {discoverFactors,isPublicManifestUrl,manifestOrigin,pinDiscoveredFactors} from '../src/factor-discovery.ts';
import {researchExamples} from '../src/factor-benchmark.ts';
import {Store} from '../src/store.ts';
import {ctx} from '../src/store.ts';
import {saveLibraryRevision,setLibraryEvaluation,FactorRecord,relatedRevisions} from '../src/factor-library.ts';
import {installPublicFactors,publicFactorPins} from '../src/factor-parents.ts';
import type {PublicFinding} from '../src/public-research.ts';

const code="def factor(df):\n    return df['price']\n";
const original={id:'price',name:'Price level',hypothesis:'Spot level predicts a bounce',formula:'p_t',code,evaluationMode:'time_series',inputs:{fields:['price']}};
const catalog=(native:string[])=>({native,index:['ts','instrument'],derived:[],aliases:Object.fromEntries(native.map(name=>[name,name]))});
const context={runId:'current',fieldCatalog:{time_series:catalog(['price'])},check:async()=>({}),direction:'Test price bounce',featureColumns:['price'],evaluationMode:'time_series' as const};
const prior={...original,runId:'previous',id:'local:previous:c1@2',revisionId:'c1@2',candidateId:'c1',sourceEndNs:'1685577600000000000',
  evaluationMode:'time_series' as const,operator:'factor-seed',parentRevisionIds:[],stage:'generation',origin:'local' as const,validation:'eligible' as const};
async function local(t:TestContext,manifest:unknown){
  const dir=await mkdtemp(join(tmpdir(),'alpha-factors-'));
  t.after(()=>rm(dir,{recursive:true,force:true}));
  const path=join(dir,'factors.json');
  await writeFile(path,JSON.stringify(manifest));
  return path;
}

test('discovers and groups unmodified run, local and public definitions while keeping each original citation',async t=>{
  const path=await local(t,{version:'1.2',factors:[original]});
  const url='https://research.example/v9/manifest.json';
  const alternative="def factor(df):\n    # price at receipt\n    return df[ 'price' ]\n";
  const publicFactor={...original,id:'spot',name:'Published bounce',formula:'latest spot',revision:'r3',source:'doi:10.0/example',code:alternative,
    inputs:{minHistory:1,fields:['price','price']}};
  const get=t.mock.method(globalThis,'fetch',async(location,options)=>{
    assert.equal(location,url);
    assert.equal(options.redirect,'error');
    assert.equal(options.credentials,'omit');
    return Response.json({version:'9',factors:[publicFactor]});
  });
  const localEntries=[prior];
  const result=await discoverFactors({...context,localEntries,sources:{local:[path],public:[url,url]}});
  assert.equal(get.mock.callCount(),1);
  assert.equal(result.skipped.length,0);
  assert.equal(result.selected.length,1);
  const baseline=result.selected[0];
  assert.equal(baseline.code,code);
  assert.match(baseline.reason,/bounce/);
  assert.deepEqual(baseline.provenance.map(p=>[p.kind,p.location,p.factorId,p.revision,p.formula]),[
    ['run','previous','c1','c1@2','p_t'],['local',path,'price','1.2','p_t'],['public',url,'spot','r3','latest spot']]);
  assert.equal(baseline.provenance[0].endExclusiveNs,'1685577600000000000');
  assert.equal(baseline.provenance[2].reference,publicFactor.source);
  assert.equal(baseline.provenance[2].codeSha256,createHash('sha256').update(alternative).digest('hex'));
  assert.equal((await discoverFactors({...context,sources:{public:[url]}})).selected[0].id,baseline.id);
  const reserved=await discoverFactors({...context,localEntries,sources:{local:[path]},confirmationStartNs:'1685577599999999999'});
  assert.deepEqual(reserved.selected.flatMap(f=>f.provenance.map(p=>p.kind)),['local']);
  assert.ok(reserved.skipped.some(f=>f.reason.includes('overlaps confirmation')&&f.provenance[0].location==='previous'));
});

test('reports unavailable sources, adaptations, incomplete citations and incompatible fields without touching unrelated scores',async t=>{
  const unavailable='https://research.example/missing.json';
  const get=t.mock.method(globalThis,'fetch',async()=>new Response('',{status:404}));
  const path=await local(t,{factors:[original,
    'https://papers.example/only-a-link',
    {...original,id:'adaptation',adapted:true},
    {...original,id:'inputs-missing',inputs:undefined},
    {...original,id:'broken',code:'return "only a description"'},
    {...original,id:'size',inputs:{fields:['size']}},
    {...original,id:'other-clock',evaluationMode:'cross_sectional'},
    {...original,id:'delayed',inputs:{fields:['price'],minHistory:2}}]});
  const result=await discoverFactors({...context,sources:{local:[path,path+'.missing'],public:[unavailable]}});
  assert.equal(get.mock.callCount(),1);
  assert.equal(result.selected.length,2);
  assert.notEqual(result.selected[0].id,result.selected[1].id);
  assert.deepEqual(result.selected.map(f=>f.inputs.minHistory??1).sort(),[1,2]);
  const skipped=new Map(result.skipped.map(s=>[s.provenance[0].factorId,s]));
  assert.equal(skipped.get('factors[1]')?.status,'inspiration');
  assert.match(skipped.get('adaptation')!.reason,/adaptation/);
  assert.match(skipped.get('inputs-missing')!.reason,/declared inputs/);
  assert.match(skipped.get('broken')!.reason,/top-level Python/);
  assert.match(skipped.get('size')!.reason,/size/);
  assert.match(skipped.get('other-clock')!.reason,/uses time_series/);
  assert.equal(result.skipped.filter(s=>s.status==='unavailable').length,2);
  assert.match(result.skipped.find(s=>s.provenance[0].location===unavailable)!.reason,/HTTP 404/);
});

test('index fields cannot be declared as physical input requirements',async t=>{
  const path=await local(t,{factors:[{...original,inputs:{fields:['ts','instrument','price']}}]});
  const result=await discoverFactors({...context,sources:{local:[path]}});
  assert.equal(result.selected.length,0);
  assert.equal(result.skipped[0].code,'MISSING_FIELDS');
});

test('shortlist chooses relevant entries only and keeps the reason for lower-ranked entries',async t=>{
  const price=(name:string,n:number,hypothesis:string)=>({...original,name,hypothesis,code:`def factor(df):\n    return df.price * ${n}\n`});
  const factors=Array.from({length:9},(_,i)=>price('local '+i,i+1,'price bounce liquidity'));
  const path=await local(t,{factors});
  t.mock.method(globalThis,'fetch',async()=>Response.json({factors:[price('public',10,'bounce')]}));
  const localEntries=[{...prior,code:price('prior',11,'price').code}];
  const result=await discoverFactors({...context,direction:'price bounce liquidity',localEntries,sources:{local:[path],public:['https://examples.org/p.json']}});
  assert.equal(result.selected.length,4);
  assert.ok(result.selected.every(f=>f.name.startsWith('local')));
  assert.equal(result.skipped.length,7);
  assert.ok(result.skipped.every(s=>s.status==='lower_rank'&&s.reason.includes('4 benchmark slots')));
});

test('retains the prior derivative revision and original parent citation across native exports',async t=>{
  const base={id:'baseline-previous',provenance:[{kind:'public',location:'https://sources.example/v1/data.json',revision:'v1',factorId:'P10'}]};
  const factorLibrary={selected:[base]};
  const derived={...original,id:'G1',baselineId:base.id,parentRevisionIds:['P10@1'],revisionId:'G1@3'};
  const run={schemaVersion:5,run:'exported-run',input:{start:'2020',end:'2022'},factorLibrary,factors:[derived]};
  const path=await local(t,run);
  const result=await discoverFactors({...context,sources:{local:[path]}});
  const source=result.selected[0].provenance[0];
  assert.equal(source.originRun,'exported-run');
  assert.deepEqual(source.derivedFrom,{id:base.id,sources:base.provenance});
  assert.deepEqual(source.parentRevisionIds,['P10@1']);
  assert.equal(source.revision,'G1@3');
  assert.equal(source.end,'2022');
  assert.equal(source.endExclusiveNs,String(BigInt(Date.parse('2022-01-01'))*1000000n));
});

test('reimports unchanged baselines from an export without elites and retains earlier confirmation and upstream sources',async t=>{
  const upstream={kind:'public',location:'https://research.example/v1.json',factorId:'upstream',revision:'1'};
  const citation={kind:'run',location:'origin',factorId:'branch',revision:'R0@1',end:'2024-01-01T10:21:01.123456789+01:00',
    derivedFrom:{id:'upstream',sources:[upstream]}};
  const manifest={schemaVersion:5,run:'archive',factors:[],benchmarkWindows:{discovery:{endExclusiveNs:'100'},confirmation:{endExclusiveNs:'123'}},
    factorLibrary:{selected:[{...original,provenance:[citation]}]}};
  const path=await local(t,manifest);
  const malformed=await local(t,{factors:[original],coverage:{endExclusiveNs:'not a timestamp'}});
  const result=await discoverFactors({...context,sources:{local:[path,malformed]}});
  const [source,archived,invalid]=result.selected[0].provenance;
  assert.equal(source.originRun,'archive');
  assert.equal(source.endExclusiveNs,'123');
  assert.equal(archived.endExclusiveNs,String(BigInt(Date.parse('2024-01-01T09:21:01.123Z'))*1000000n+456789n));
  assert.deepEqual(archived.derivedFrom,{id:'upstream',sources:[upstream]});
  assert.equal(invalid.invalidEnd,true);
  assert.equal(invalid.endExclusiveNs,undefined);
});

test('public loads are bounded and directed only to the configured HTTPS manifest',async t=>{
  const url='https://examples.org/oversized';
  for(const invalid of ['https://name:secret@examples.org/file','http://examples.org','file:///example','https://examples.org/f?token=secret','https://examples.org/file#part']){
    assert.equal(isPublicManifestUrl(invalid),false);
  }
  const get=t.mock.method(globalThis,'fetch',async()=>new Response(new Uint8Array(1024*1024+1)));
  const result=await discoverFactors({...context,sources:{public:[url,'https://name:secret@examples.org/file']}});
  assert.equal(get.mock.callCount(),1);
  assert.equal(result.selected.length,0);
  assert.ok(result.skipped.some(s=>s.reason.includes('exceeds 1 MiB.')));
  assert.doesNotMatch(JSON.stringify(result),/name:secret/);
  await assert.rejects(discoverFactors({...context,signal:AbortSignal.abort()}),{name:'AbortError'});
});

test('pins each selected manifest origin as a draft; equivalent historical revisions keep their original evidence',async t=>{
  const path=await local(t,{version:'2020',factors:[original]});
  const url='https://library.example/catalog';
  const publicFactor={...original,id:'P',formula:'spot',code:code.replace('return', '# syndicated\n    return')};
  t.mock.method(globalThis,'fetch',async()=>Response.json({version:'v3',factors:[publicFactor]}));
  const localEntries=[prior,{...prior,id:'failed',validation:'failed' as const}];
  const result=await discoverFactors({...context,localEntries,sources:{local:[path],public:[url]}});
  assert.deepEqual(result.skipped,[]);
  const session=new Store(':memory:',[]);
  const {validation,...definition}=prior;
  const scores={ic:0.1};
  try{
    await session.commit(async tx=>{
      await saveLibraryRevision(tx,definition);
      await setLibraryEvaluation(tx,definition.id,validation,{runId:prior.runId,scope:{},scores});
    },ctx);
    const library=await session.commit(tx=>pinDiscoveredFactors(tx,result),ctx);
    assert.equal(library.selected.length,1);
    const baseline=library.selected[0];
    assert.equal(baseline.libraryId,prior.id);
    const [old,fromFile,fromWeb]=await Promise.all(baseline.provenance.map(p=>session.snapshot(FactorRecord,p.libraryId!,ctx)));
    assert.equal(old?.validation,'eligible');
    assert.deepEqual(old?.evaluation?.scores,scores);
    assert.match(fromFile!.id,/^local:manifest-/);
    assert.match(fromWeb!.id,/^public:manifest-/);
    for(const [pin,source,text] of [[fromFile,path,original.code],[fromWeb,url,publicFactor.code]] as const){
      assert.equal(pin!.sourceProvenance!.location,source);
      assert.equal(pin!.validation,'draft');
      assert.equal(pin!.evaluation,undefined);
      assert.equal(pin!.code,text);
    }
    assert.deepEqual(relatedRevisions([fromFile!,fromWeb!,old!],fromFile!).map(r=>r.id),[fromFile!.id]);
    assert.deepEqual(await session.commit(tx=>pinDiscoveredFactors(tx,result),ctx),library);
  }finally{await session.close(ctx);}
});

test('copies the explicitly selected public translation unchanged and identifies the new clock as an adaptation',async t=>{
  const session=new Store(':memory:',[]);
  try{
    await session.commit(installPublicFactors,ctx);
    const alpha=publicFactorPins[0],entry=(await session.snapshot(FactorRecord,alpha.id,ctx))!;
    const inputs={...context,direction:'',fieldCatalog:{time_series:catalog(['open','high','low','close'])}};
    const result=await discoverFactors({...inputs,parents:{entries:[entry],modesById:{[entry.id]:['time_series']},
      scope:{start:'2022-01-01',end:'2023-01-01',decisionIntervalSeconds:60,horizon:2}}});
    const {selected}=await session.commit(tx=>pinDiscoveredFactors(tx,result),ctx);
    assert.equal(selected.length,1);
    assert.equal(selected[0].canDerive,true);
    for(const baseline of selected){
      assert.equal(baseline.code,alpha.code);
      assert.equal(baseline.libraryId,alpha.id);
      assert.deepEqual(baseline.requestedParentIds,[alpha.id]);
      assert.match(baseline.adaptation!,/daily formula/);
      assert.equal(baseline.provenance[0].adaptation,baseline.adaptation);
    }
    const archive=await local(t,{schemaVersion:5,run:'exported',factors:[],factorLibrary:{selected}});
    const ordinary=await local(t,{factors:[{...selected[0],id:'ordinary',adaptation:undefined}]});
    const reimport=await discoverFactors({...inputs,sources:{local:[ordinary,archive]}});
    const restored=await session.commit(tx=>pinDiscoveredFactors(tx,reimport),ctx);
    assert.ok(restored.selected.every(b=>b.adaptation?.includes('daily formula')));
    const adaptedPin=restored.selected[0].provenance.find(p=>p.location===archive)!;
    assert.equal((await session.snapshot(FactorRecord,adaptedPin.libraryId!,ctx))!.adaptation,adaptedPin.adaptation);
    assert.deepEqual(await session.snapshot(FactorRecord,alpha.id,ctx),entry);
  }finally{await session.close(ctx);}
});

test('web definitions become cited baseline pins while leads, failed sources and missing fields stay out of the benchmark',async t=>{
  const published:PublicFinding={status:'source',url:'https://example.org/price/v2',name:'Price reversal',citation:'Price reversal (2024)',
    version:'v2',reason:'Price is in the run and the study measures short-term reversal.',mechanism:'Reversion to the last traded price.',
    requiredInputs:['price'],originalMarket:'Equities',originalHorizon:'One day',
    definition:{id:'reversal',formula:'p_t',code,evaluationMode:'time_series',inputs:{fields:['price']}}};
  const adapted={...published,url:'https://example.org/adapted',adaptation:'Translate to a trade clock.',
    definition:{...published.definition!,code:'def factor(df):\n    return -df.price'}};
  const lead={...published,url:'https://example.org/paper',definition:undefined};
  const unavailable:PublicFinding={status:'unavailable',url:'https://example.org/search',name:'Papers',citation:'Paper index',reason:'HTTP 503'};
  const incompatible={...published,url:'https://example.org/quotes',definition:{...published.definition!,inputs:{fields:['bid']}}};
  const session=new Store(':memory:',[]);
  t.after(()=>session.close(ctx));
  const otherLead={...lead,name:'Closing auctions',mechanism:'Auction imbalances affect the closing price.'};
  const result=await discoverFactors({...context,findings:[published,adapted,lead,lead,otherLead,unavailable,incompatible]});
  const library=await session.commit(tx=>pinDiscoveredFactors(tx,result),ctx);
  assert.equal(library.selected.length,2);
  assert.deepEqual(library.skipped.map(f=>f.status).sort(),['incompatible','inspiration','inspiration','unavailable']);
  assert.deepEqual(library.skipped.filter(f=>f.status==='inspiration').map(f=>f.hypothesis),[lead.mechanism,otherLead.mechanism]);
  assert.equal(library.skipped.find(f=>f.status==='incompatible')?.provenance[0].libraryId,undefined);
  for(const factor of library.selected){
    const source=factor.provenance[0];
    assert.equal(source.citation,published.citation);
    assert.equal(source.fitReason,published.reason);
    assert.equal(source.originalMarket,published.originalMarket);
    assert.equal(source.originalHorizon,published.originalHorizon);
    assert.deepEqual(source.requiredInputs,published.requiredInputs);
    assert.equal(factor.adaptation,source.location===adapted.url?adapted.adaptation:undefined);
    const pin=await session.snapshot(FactorRecord,factor.libraryId!,ctx);
    assert.equal(pin?.source?.url,source.location);
    assert.equal(pin?.source?.version,published.version);
    assert.equal(pin?.sourceProvenance?.mechanism,published.mechanism);
    assert.equal(pin?.validation,'draft');
    assert.equal(pin?.evaluation,undefined);
  }
  const otherRun=await discoverFactors({...context,findings:[{...published,reason:'Different research question.'}]});
  const second=await session.commit(tx=>pinDiscoveredFactors(tx,otherRun),ctx);
  assert.equal(second.selected[0].libraryId,library.selected.find(f=>!f.adaptation)?.libraryId);
  assert.equal(second.selected[0].provenance[0].fitReason,'Different research question.');
});

test('a follow-up keeps four existing automatic slots and cites new sources only once, without rereading manifests',async t=>{
  const finding=(id:string,n:number):PublicFinding=>({status:'source',url:'https://example.org/'+id,citation:id,version:'v1',name:id,
    reason:'Uses price.',definition:{id,formula:'p × '+n,code:'def factor(df):\n    return df.price * '+n,
      evaluationMode:'time_series',inputs:{fields:['price']}}});
  const first=[1,2,3,4].map(i=>finding('factor-'+i,i));
  const session=new Store(':memory:',[]);
  t.after(()=>session.close(ctx));
  const initial=await discoverFactors({...context,findings:first});
  const previous=await session.commit(tx=>pinDiscoveredFactors(tx,initial),ctx);
  assert.equal(previous.selected.length,4);
  const lead:PublicFinding={status:'source',url:'https://example.org/paper',citation:'The mechanism',name:'The mechanism',reason:'Explains the gap.'};
  const request={...context,previous,sources:{public:['https://example.org/already-read']},
    findings:[first[0],finding('other-implementation',1),finding('comparator',5),lead,lead]};
  const fetch=t.mock.method(globalThis,'fetch',()=>{throw Error('Already read.');});
  const next=await discoverFactors(request);
  const library=await session.commit(tx=>pinDiscoveredFactors(tx,next),ctx);
  assert.equal(fetch.mock.callCount(),0);
  assert.equal(library.selected.length,4);
  assert.deepEqual(library.selected.slice(0,4).map(f=>[f.id,f.libraryId,f.code]),previous.selected.map(f=>[f.id,f.libraryId,f.code]));
  assert.equal(library.selected.find(f=>f.name===first[0].name)?.provenance.length,2);
  assert.equal(library.skipped.length,2);
  const replay=await discoverFactors({...request,previous:library});
  assert.deepEqual(await session.commit(tx=>pinDiscoveredFactors(tx,replay),ctx),library);
});

test('web and configured archive imports preserve the same confirmation exclusions',async t=>{
  const archived={...original,baselineId:'p',parentRevisionIds:['p@1']};
  const older={kind:'public',location:'first-paper',derivedFrom:{id:'second',sources:[
    {kind:'public',location:'second-paper',derivedFrom:{id:'third',sources:[{kind:'run',location:'later-run',end:'2025'}]}}]}};
  const cached={...original,parentRevisionIds:['p@1'],provenance:[older]};
  const confirmation={startNs:String(BigInt(Date.parse('2024-07-01'))*1000000n),endExclusiveNs:String(BigInt(Date.parse('2026'))*1000000n)};
  for(const {metadata,record} of [
    {metadata:{input:{end:'2025'}},record:archived},{metadata:{},record:archived},
    {metadata:{input:{end:'2023'},factorLibrary:{selected:[{id:'p',provenance:[older]}]}},record:archived},
    {metadata:{input:{end:'2023'},factorLibrary:{selected:[cached]}},record:cached},
  ]){
    const archive={...metadata,schemaVersion:5,run:'source-run',factors:record===cached?[]:[record]};
    const path=await local(t,archive);
    const finding:PublicFinding={status:'source',url:'https://example.org/archive/factors.json',citation:'Archive v1',reason:'Matches price.',
      name:original.name,definition:{...record,evaluationMode:'time_series'},manifestOrigin:manifestOrigin(archive,record)};
    const [configured,web]=await Promise.all([discoverFactors({...context,sources:{local:[path]}}),discoverFactors({...context,findings:[finding]})]);
    for(const library of [configured,web]){
      const factor=library.selected[0],source=factor.provenance[0];
      assert.equal(source.originRun,'source-run');
      assert.deepEqual(source.parentRevisionIds,['p@1']);
      if(metadata.factorLibrary)assert.ok(source.derivedFrom?.sources?.some(p=>p.location==='later-run'&&p.end==='2025'));
      assert.deepEqual(researchExamples(library,confirmation,context),[]);
      const pinned={...factor,provenance:[library.pins[0].sourceProvenance!]};
      assert.deepEqual(researchExamples({selected:[pinned],skipped:[]},confirmation,context),[]);
      const filtered=await discoverFactors({...context,confirmationStartNs:confirmation.startNs,
        ...(library===configured?{sources:{local:[path]}}:{findings:[finding]})});
      assert.deepEqual(filtered.selected,[]);
      assert.equal(filtered.skipped[0].code,'SOURCE_OVERLAP');
    }
  }
});

test('a more relevant manifest with identical syntax cannot replace an eligible parent or create a second mutation',async()=>{
  const finding:PublicFinding={status:'source',url:'https://example.org/released',citation:'released',version:'v1',
    name:'Slope and reversal',reason:'Reversal.',definition:{...original,hypothesis:'Slope and reversal.',evaluationMode:'time_series'}};
  const measured={...prior,evaluation:{runId:prior.runId,scope:{},direction:-1 as const}};
  const library=await discoverFactors({...context,direction:'slope reversal',localEntries:[measured],findings:[finding]});
  assert.equal(library.selected.length,1);
  const [chosen]=library.selected;
  assert.equal(chosen.libraryId,prior.id);
  assert.equal(chosen.direction,-1);
  assert.equal(chosen.canDerive,true);
  assert.equal(chosen.provenance.length,2);
  // In a run the local inventory is usually scanned before Lead searches GitHub.
  const previous=await discoverFactors({...context,direction:'slope reversal',localEntries:[measured]});
  assert.deepEqual(previous.selected,[]);
  const followup=await discoverFactors({...context,direction:'slope reversal',previous,findings:[finding],
    readRevision:async id=>id===prior.id?measured:undefined});
  assert.deepEqual(followup.selected,[chosen]);
  assert.deepEqual(followup.skipped,[]);
  const failed={...prior,validation:'evaluated' as const};
  const control=await discoverFactors({...context,localEntries:[failed],findings:[finding]});
  assert.equal(control.selected[0].canDerive,false);
  assert.equal(control.selected[0].direction,undefined);
  assert.deepEqual((await discoverFactors({...context,localEntries:[failed]})).selected,[]);
});

test('an unrelated manifest can be left unselected and an old application export is rejected',async t=>{
  const path=await local(t,{version:'v1',factors:[original]});
  const archive=await local(t,{schemaVersion:3,run:'prior',factors:[original]});
  const library=await discoverFactors({...context,direction:'funding',sources:{local:[path,archive]}});
  assert.deepEqual(library.selected,[]);
  assert.ok(library.skipped.some(s=>s.code==='NO_RELEVANCE'));
  assert.ok(library.skipped.some(s=>s.reason.includes('version 5')));
  const general=await discoverFactors({...context,direction:'',sources:{local:[path]}});
  assert.equal(general.selected.length,1);
});
