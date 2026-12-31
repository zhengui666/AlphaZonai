import {test} from 'node:test';
import assert from 'node:assert/strict';
import {searchLiterature} from '../src/literature.ts';

test('shared searches require a readable paper and exclude late reports',async t=>{
  const text='<p>Stock liquidity &amp; spread. </p>'.repeat(12);
  const paper={title:['Stock liquidity'],abstract:text,DOI:'10.1234/article',published:{'date-parts':[[2015]]}};
  const post={title:{rendered:'Stock trading'},content:{rendered:text},
    link:'https://libertystreeteconomics.newyorkfed.org/article/',date:'2016-11-30T10:00:00'};
  t.mock.method(globalThis,'fetch',async(url:string)=>Response.json(url.includes('crossref.org')?
    {message:{items:[paper,{...paper,published:{'date-parts':[[2016]]}}]}}:[post,{...post,title:{rendered:'Which Households Have Negative Wealth?'}}]));
  const lookup=(query='stock liquidity')=>searchLiterature(query,undefined,'2016-12-01');
  const cancel=new AbortController();
  const cancelled=searchLiterature('stock liquidity',cancel.signal,'2016-12-01');
  const pending=lookup();
  cancel.abort();
  await assert.rejects(cancelled,{name:'AbortError'});
  const docs=await pending;
  assert.equal(await lookup(),docs);
  assert.deepEqual(docs.map(d=>[d.kind,d.published]),[['paper','2015-12-31'],['report','2016-11-30']]);
  assert.ok(docs.every(d=>d.text.startsWith('Stock liquidity & spread.')));
  post.date='2016-12-01T00:00:00';
  assert.deepEqual((await lookup('stock spread')).map(d=>d.kind),['paper']);
  post.date='2016-11-30T10:00:00';
  paper.abstract='';
  await assert.rejects(lookup('stock liquidity spread'),/STUDY_LITERATURE_UNAVAILABLE/);
});

test('open access abstracts can replace an unavailable Crossref response',async t=>{
  const link='https://libertystreeteconomics.newyorkfed.org/example/';
  const words='Stock liquidity '.repeat(18).trim().split(' ');
  const abstract_inverted_index:Record<string,number[]>={};
  words.forEach((word,i)=>(abstract_inverted_index[word]??=[]).push(i));
  t.mock.method(globalThis,'fetch',async(url:string)=>{
    if(url.includes('crossref.org'))return new Response('',{status:503});
    if(url.includes('openalex.org'))return Response.json({results:[{title:'Stock liquidity',publication_date:'2010-01-01',
      abstract_inverted_index,open_access:{oa_url:'https://example.org/paper'}}]});
    return Response.json([{link,date:'2011-01-01',title:{rendered:'Stock trading'},content:{rendered:words.join(' ')}}]);
  });
  const [paper]=await searchLiterature('stock liquidity',undefined,'2016-12-02');
  assert.equal(paper.text,words.join(' '));
});

test('research reads PDF pages from paper and institutional sources with no abstract substitution',async t=>{
  const link='https://www.newyorkfed.org/medialibrary/media/research/example.pdf';
  const text='Stock market liquidity. '.repeat(25);
  const paper={title:'Stock liquidity',publication_date:'2011-01-01',open_access:{oa_url:'https://example.org/paper'},
    best_oa_location:{pdf_url:'https://example.org/paper.pdf'},abstract_inverted_index:{liquidity:Array.from({length:40},(_,i)=>i)}};
  t.mock.method(globalThis,'fetch',async(url:string)=>{
    if(!url.includes('openalex.org'))return new Response('',{status:503});
    return Response.json({results:url.includes('locations')?
      [{title:'Market liquidity',publication_date:'2012-01-01',locations:[{pdf_url:link}]}]:[paper]});
  });
  const docs=await searchLiterature('stock liquidity',undefined,'2016-01-01',async()=>({text:'cover\f'+text,pages:2}));
  assert.deepEqual(docs.map(d=>d.pdf?.url),['https://example.org/paper.pdf',link]);
  assert.ok(docs.every(d=>d.text.startsWith('[p. 2] Stock')));
});

test('Crossref keyword search resolves a publisher link even when no abstract exists',async t=>{
  const paper={DOI:'10.1234/stock',title:['Stock liquidity'],published:{'date-parts':[[2014]]},
    link:[{URL:'http://publisher.example/full'}]};
  const text='Stock liquidity on the exchange. '.repeat(60);
  t.mock.method(globalThis,'fetch',async(url:string)=>{
    if(url.includes('crossref.org')){
      assert.ok(new URL(url).searchParams.get('select')?.includes('link'));
      return Response.json({message:{items:[paper]}});
    }
    if(url.includes('openalex.org'))return Response.json({results:[]});
    return Response.json([{link:'https://libertystreeteconomics.newyorkfed.org/a/',date:'2014-10-10',
      title:{rendered:'Stock trading'},content:{rendered:text}}]);
  });
  const {default:dns}=await import('node:dns/promises');
  const {default:https}=await import('node:https');
  const {Readable}=await import('node:stream');
  t.mock.method(dns,'lookup',async()=>({address:'8.8.8.8'}));
  t.mock.method(https,'get',(url,options,resolve)=>{
    assert.equal(url.href,'https://publisher.example/full');
    const body='<h2>Introduction</h2><p>'+text+'</p><h2>Results</h2><p>'+text+'</p>';
    const res=Object.assign(Readable.from([Buffer.from(body)]),{statusCode:200,headers:{}});
    resolve(res);
    return res;
  });
  const [result]=await searchLiterature('stock liquidity',undefined,'2016-01-01');
  assert.equal(result.format,'html');
  assert.equal(result.doi,paper.DOI);
  assert.equal(result.source,'Crossref');
  assert.ok(result.text.includes('Stock liquidity')&&!result.text.includes('[p.'));
});

test('unavailable publisher links fall through to an open copy or explicitly to the abstract',async()=>{
  const {resolvePaper,paperRecord}=await import('../src/paper.ts');
  const p={DOI:'10.1234/paper',title:['Market liquidity'],published:{'date-parts':[[2014]]},
    link:[{URL:'https://example.org/closed'}],abstract:'Market liquidity. '.repeat(20)};
  const item=paperRecord(p,s=>s.trim());
  const open='https://uni.example/paper.pdf';
  const calls:string[]=[];
  const result=await resolvePaper(item,p,['liquidity'],undefined,undefined,async url=>{
    calls.push(url);
    if(url===open)return {text:'Results of the analysis. '.repeat(80),pages:1,url,format:'pdf'};
  },async()=>[{url:open,source:'Unpaywall'}]);
  assert.deepEqual(calls,[p.link[0].URL,open]);
  assert.equal(result.format,'pdf');
  assert.equal(result.source,'Unpaywall');
  const fallback=await resolvePaper(item,p,[],undefined,undefined,async()=>undefined,async()=>[]);
  assert.equal(fallback.format,'abstract');
  assert.equal(fallback.text,p.abstract.trim());
  assert.equal(fallback.fullTextUrl,undefined);
});

test('a targeted follow-up skips generic stock matches and can use a paper alone after baseline',async t=>{
  const paper={title:['Transaction costs in stock trading'],abstract:'Market liquidity and transaction cost. '.repeat(10),
    DOI:'10.1234/costs',published:{'date-parts':[[2015]]}};
  const post={title:{rendered:'Stock market and consumption'},content:{rendered:'Stock prices and household decisions. '.repeat(10)},
    link:'https://libertystreeteconomics.newyorkfed.org/example/',date:'2015-01-01'};
  t.mock.method(globalThis,'fetch',async(url:string)=>{
    if(url.includes('crossref.org'))return Response.json({message:{items:[paper]}});
    if(url.includes('arxiv.org'))return new Response('<feed/>',{headers:{'content-type':'application/atom+xml'}});
    if(url.includes('openalex.org'))return Response.json({results:[]});
    return Response.json([post]);
  });
  const docs=await searchLiterature('stock transaction costs',undefined,'2016-01-01',undefined,true);
  assert.deepEqual(docs.map(d=>d.kind),['paper']);
});

test('primary paper limit participates in the cache key and respects the cutoff',async t=>{
  const items=Array.from({length:5},(_,i)=>({title:['Option skew '+i],abstract:'Option skew '.repeat(30),
    DOI:'10.1234/skew'+i,published:{'date-parts':[[2010+i]]}}));
  t.mock.method(globalThis,'fetch',async(url:string)=>Response.json(url.includes('crossref.org')?
    {message:{items}}:[]));
  const lookup=(limit:number|undefined)=>searchLiterature('option skew',undefined,'2014-01-01',undefined,false,limit);
  assert.equal((await lookup(1)).length,1);
  assert.equal((await lookup(6)).length,4);
  assert.equal((await lookup(undefined)).length,2);
});
