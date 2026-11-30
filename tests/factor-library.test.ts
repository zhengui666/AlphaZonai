import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {mkdtemp,rm,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test,{type TestContext} from 'node:test';
import {discoverFactors,isPublicManifestUrl} from '../src/factor-library.ts';

const code="def factor(df):\n    return df['price']\n";
const original={id:'price',name:'Price level',hypothesis:'Spot level predicts a bounce',formula:'p_t',code,evaluationMode:'time_series',inputs:{fields:['price']}};
const context={runId:'current',runs:{},direction:'Test price bounce',featureColumns:['price'],evaluationMode:'time_series' as const};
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
  const priorRow={id:'c1',revisions:[{...original,revisionId:'c1@2'}]};
  const runs={previous:{input:{start:'2023-05-01',end:'2023-06-01'},coverage:{endExclusiveNs:'1685577600000000000'},
    generations:[{rows:[priorRow]}]},current:{generations:[{rows:[priorRow]}]}};
  const result=await discoverFactors({...context,runs,sources:{local:[path],public:[url,url]}});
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
  assert.match(skipped.get('other-clock')!.reason,/requires time_series/);
  assert.equal(result.skipped.filter(s=>s.status==='unavailable').length,2);
  assert.match(result.skipped.find(s=>s.provenance[0].location===unavailable)!.reason,/HTTP 404/);
});

test('the native timestamp and instrument remain available as index fields',async t=>{
  const path=await local(t,{factors:[{...original,inputs:{fields:['ts','instrument','price']}}]});
  const result=await discoverFactors({...context,sources:{local:[path]}});
  assert.equal(result.selected.length,1);
  assert.deepEqual(result.skipped,[]);
});

test('shortlist reserves relevant public and prior examples and keeps the reason for lower-ranked entries',async t=>{
  const price=(name:string,n:number,hypothesis:string)=>({...original,name,hypothesis,code:`def factor(df):\n    return df.price * ${n}\n`});
  const factors=Array.from({length:9},(_,i)=>price('local '+i,i+1,'price bounce liquidity'));
  const path=await local(t,{factors});
  t.mock.method(globalThis,'fetch',async()=>Response.json({factors:[price('public',10,'bounce')]}));
  const runs={old:{generations:[{rows:[{id:'old-price',revisions:[price('prior',11,'price')]}]}]}};
  const result=await discoverFactors({...context,direction:'price bounce liquidity',runs,sources:{local:[path],public:['https://examples.org/p.json']}});
  assert.equal(result.selected.length,4);
  assert.deepEqual([...new Set(result.selected.map(f=>f.provenance[0].kind))].sort(),['local','public','run']);
  assert.equal(result.skipped.length,7);
  assert.ok(result.skipped.every(s=>s.status==='lower_rank'&&s.reason.includes('4 benchmark slots')));
});

test('retains the prior derivative revision and original parent citation across native exports',async t=>{
  const base={id:'baseline-previous',provenance:[{kind:'public',location:'https://sources.example/v1/data.json',revision:'v1',factorId:'P10'}]};
  const factorLibrary={selected:[base]};
  const derived={...original,id:'G1',baselineId:base.id,parentRevisionIds:['P10@1'],revisionId:'G1@3'};
  const run={run:'exported-run',input:{start:'2020',end:'2022'},factorLibrary,factors:[derived]};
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
  const manifest={run:'archive',factors:[],benchmarkWindows:{discovery:{endExclusiveNs:'100'},confirmation:{endExclusiveNs:'123'}},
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
  assert.ok(result.skipped.some(s=>s.reason==='Manifest exceeds 1 MiB.'));
  assert.doesNotMatch(JSON.stringify(result),/name:secret/);
  await assert.rejects(discoverFactors({...context,signal:AbortSignal.abort()}),{name:'AbortError'});
});
