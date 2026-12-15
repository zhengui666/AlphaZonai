import test from 'node:test';
import assert from 'node:assert/strict';
import {locations} from '../src/locations.ts';

test('DOI and exact-title open copies include repositories and respect publication and availability dates',async t=>{
  const prev=process.env.ALPHA_UNPAYWALL_EMAIL;
  process.env.ALPHA_UNPAYWALL_EMAIL='test@example.org';
  t.after(()=>{if(prev===undefined)delete process.env.ALPHA_UNPAYWALL_EMAIL;else process.env.ALPHA_UNPAYWALL_EMAIL=prev;});
  const work={title:'Market Liquidity',doi:'https://doi.org/10.1234/working',publication_date:'2010-01-01',
    locations:[{is_oa:true,landing_page_url:'http://arxiv.org/abs/1001.0001',source:{type:'repository'}},
      {is_oa:true,landing_page_url:'https://papers.ssrn.com/abstract=111'},
      {is_oa:true,pdf_url:'https://uni.edu/paper.pdf',source:{type:'repository'}}]};
  t.mock.method(globalThis,'fetch',async(url:string)=>{
    if(url.includes('unpaywall.org'))return Response.json({doi:'10.1234/paper',published_date:'2011-01-01',
      oa_locations:[{url_for_pdf:'https://journal.org/paper.pdf'},{url_for_pdf:'https://uni.edu/later.pdf',oa_date:'2020-01-01'}]});
    if(url.includes('works/https'))return Response.json({...work,doi:'10.1234/paper',locations:[{is_oa:true,pdf_url:'https://pub.org/full.pdf'}]});
    return Response.json({results:[work,{...work,title:'Market liquidity and crashes',locations:[{...work.locations[0],landing_page_url:'https://arxiv.org/abs/other'}]}]});
  });
  const results=await locations('10.1234/PAPER','Market liquidity','2020-01-01');
  assert.deepEqual(results.map(r=>r.source),['OpenAlex','arXiv','OpenAlex repository','Unpaywall','arXiv','SSRN']);
  assert.deepEqual(await locations('10.1234/PAPER','Market liquidity','2009-01-01'),[]);
});
