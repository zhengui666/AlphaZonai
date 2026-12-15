import {test} from 'node:test';
import assert from 'node:assert/strict';
import {searchLiterature} from '../src/literature.ts';

test('research requires readable papers and reports strictly before the cutoff',async t=>{
  const text='<p>Stock liquidity &amp; spread. </p>'.repeat(12);
  const paper={title:['Stock liquidity'],abstract:text,DOI:'10.1234/article',published:{'date-parts':[[2015]]}};
  const post={title:{rendered:'Stock trading'},content:{rendered:text},
    link:'https://libertystreeteconomics.newyorkfed.org/article/',date:'2016-11-30T10:00:00'};
  t.mock.method(globalThis,'fetch',async(url:string)=>Response.json(url.includes('crossref.org')?
    {message:{items:[paper,{...paper,published:{'date-parts':[[2016]]}}]}}:[post,{...post,title:{rendered:'Which Households Have Negative Wealth?'}}]));
  const lookup=()=>searchLiterature('stock liquidity',undefined,'2016-12-01');
  const docs=await lookup();
  assert.deepEqual(docs.map(d=>[d.kind,d.published]),[['paper','2015-12-31'],['report','2016-11-30']]);
  assert.ok(docs.every(d=>d.text.startsWith('Stock liquidity & spread.')));
  post.date='2016-12-01T00:00:00';
  await assert.rejects(lookup,/STUDY_LITERATURE_UNAVAILABLE/);
  post.date='2016-11-30T10:00:00';
  paper.abstract='';
  await assert.rejects(lookup,/STUDY_LITERATURE_UNAVAILABLE/);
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
  const [paper]=await searchLiterature('stock liquidity',undefined,'2016-12-01');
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
