import test from 'node:test';
import assert from 'node:assert/strict';
import {searchArxiv} from '../src/arxiv-search.ts';

test('arXiv shares a finance search and preserves dated version metadata for historical selection',async t=>{
  let count=0;
  const entry=(id:string,published:string)=>`<entry><id>http://arxiv.org/abs/${id}</id><title>Liquidity &amp; risk</title>
    <published>${published}T00:00:00Z</published><updated>2020-01-01T00:00:00Z</updated>
    <summary>Stock liquidity</summary><arxiv:doi>10.1234/test</arxiv:doi></entry>`;
  t.mock.method(globalThis,'fetch',async(url:string)=>{
    count++;
    const q=new URL(url).searchParams.get('search_query')!;
    assert.match(q,/cat:q-fin.TR/);
    assert.match(q,/cat:cs.LG OR cat:stat.ML/);
    assert.match(q,/all:liquidity AND submittedDate:\[199101010000 TO 201611302359\]/);
    return new Response('<feed>'+entry('1612.00001v1','2016-12-01')+entry('1005.3535v2','2010-05-19')+'</feed>',{headers:{'content-type':'application/atom+xml'}});
  });
  const run=()=>searchArxiv('stock liquidity','2016-12-01');
  const [a,b]=await Promise.all([run(),run()]);
  assert.deepEqual(a,[{id:'1005.3535v2',title:'Liquidity & risk',text:'Stock liquidity',published:'2010-05-19',updated:'2020-01-01',doi:'10.1234/test'}]);
  assert.equal(a,b);
  assert.equal(await run(),a);
  assert.equal(count,1);
  await assert.rejects(searchArxiv('stock liquidity',undefined,AbortSignal.abort()),{name:'AbortError'});
});
