import {test} from 'node:test';
import assert from 'node:assert/strict';
import {historicalArxiv} from '../src/arxiv-history.ts';

test('arXiv recovers the exact legacy version and abstract strictly before cutoff',async t=>{
  const id='cond-mat/9901234';
  const fetches=t.mock.method(globalThis,'fetch',async(url:string)=>{
    const old=url.endsWith('v1');
    return new Response('<meta name="citation_arxiv_id" content="'+id+'"><meta name="citation_title" content="A &amp; B">'+
      '<meta name="citation_abstract" content="'+(old?'early':'late')+'"><div class="submission-history">'+
      (old?'<strong>[v1]</strong>':'<strong><a>[v1]</a></strong>')+' Mon, 12 Jun 2017 17:57:34 UTC'+
      '<strong>[v2]</strong> Tue, 20 Jun 2017 05:20:02 UTC</div>');
  });
  assert.equal(await historicalArxiv(id,'2017-06-12'),undefined);
  assert.deepEqual(await historicalArxiv(id+'v2','2017-06-20'),{id:id+'v1',published:'2017-06-12',updated:'2017-06-12',text:'early',title:'A & B'});
  assert.equal((await historicalArxiv(id,'2017-06-21'))?.text,'late');
  assert.equal(fetches.mock.callCount(),2);
});
