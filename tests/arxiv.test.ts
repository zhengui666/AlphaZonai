import test from 'node:test';
import assert from 'node:assert/strict';
import {arxivId,arxivPaper} from '../src/arxiv.ts';

const entry={id:'1005.3535v2',title:'New title',published:'2010-05-19',updated:'2019-01-01',text:'New results. '.repeat(40),doi:'10.1234/new'};
const previous={id:'1005.3535v1',title:'Old title',published:entry.published,updated:entry.published,text:'Earlier analysis. '.repeat(40)};

test('arXiv uses the dated HTML without fetching a PDF or carrying late metadata',async()=>{
  const urls:string[]=[];
  const result=await arxivPaper(entry,['liquidity'],'2019-01-01',undefined,async url=>{
    urls.push(url);
    return {url,text:previous.text,format:'html',pages:0};
  },async()=>previous);
  assert.deepEqual(urls,['https://arxiv.org/html/1005.3535v1']);
  assert.equal(result?.format,'html');
  assert.equal(result?.arxivId,previous.id);
  assert.equal(result?.updated,previous.updated);
  assert.equal(result?.title,previous.title);
  assert.equal(result?.doi,undefined);
  assert.equal(await arxivPaper(entry,[],'2018-01-01',undefined,assert.fail,async()=>undefined),undefined);
});
test('arXiv rejects redirects to other versions and falls back to a pinned PDF or abstract',async()=>{
  const result=await arxivPaper(previous,[],undefined,undefined,async url=>url.includes('/html/')?
    {url:url.replace('v1','v2'),text:entry.text,format:'html',pages:0}:
    {url,text:previous.text,format:'pdf',pages:1});
  assert.equal(result?.pdf?.url,'https://arxiv.org/pdf/1005.3535v1');
  assert.equal((await arxivPaper(previous,[],undefined,undefined,async()=>undefined))?.format,'abstract');
  assert.equal(arxivId('https://arxiv.org/pdf/cond-mat/0406696v1.pdf'),'cond-mat/0406696v1');
});
