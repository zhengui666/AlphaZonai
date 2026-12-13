import assert from 'node:assert/strict';
import test from 'node:test';
import {evaluationsPage,pending,type Summary} from '../web/src/FactorsIndex.ts';

test('evaluation index filters by revision, kind and status before pagination',()=>{
  const index:Summary[]=[
    {id:'A1',revisionId:'public:alpha1',kind:'factor',status:'running',created:''},
    {id:'A2',revisionId:'public:alpha2',kind:'factor',status:'completed',created:''},
    {id:'A3',kind:'event',status:'running',created:''},
    {id:'A4',revisionId:'public:alpha4',kind:'factor',status:'running',created:''},
  ];
  assert.deepEqual(index.map(pending),[true,false,true,true]);
  const page=evaluationsPage(index,new URLSearchParams('q=ALPHA&status=running&kind=factor&offset=1'));
  assert.equal(page.total,2);
  assert.deepEqual(page.entries.map(e=>e.id),['A4']);
  assert.deepEqual(evaluationsPage(index,new URLSearchParams('q=a3')).entries,[index[2]]);
});
