import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {Store} from '../src/store.ts';
import {archivePapers,linkResearch,listPapers,readingList,checkResearch} from '../src/papers.ts';

test('reopening the library reuses notes only for the same version and reading format',async t=>{
  const dir=mkdtempSync(join(tmpdir(),'az-papers-')),file=join(dir,'alpha.sqlite');
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const db=new Store(file);
  const paper={kind:'paper',url:'https://arxiv.org/abs/1005.3535v1',published:'2010-05-19',
    arxivId:'1005.3535v1',format:'abstract',text:'An abstract',title:'Test paper'} as const;
  const [entry]=await db.commit(tx=>archivePapers(tx,[paper,paper]));
  const note={paperId:entry.id,section:'Abstract',market:'US',mechanism:'Costs',costs:'Spread',formula:'Not stated in excerpt'};
  await db.commit(tx=>linkResearch(tx,'a',{title:'A',source:'code',hypothesis:'Test',notes:[note],
    references:[{paperId:entry.id,section:note.section,application:'Check trading costs'}]}));
  await db.close();
  const reopened=new Store(file);
  t.after(()=>reopened.close());
  const rows=await reopened.commit(tx=>archivePapers(tx,[paper,{...paper,format:'pdf'},{...paper,arxivId:'1005.3535v2'}]));
  const input=readingList(rows);
  assert.equal(input[0].notes?.market,'US');
  assert.equal(input[0].text,undefined);
  assert.ok(input.slice(1).every(x=>x.text&&!x.notes));
  const [edited]=await reopened.commit(tx=>archivePapers(tx,[{...paper,text:'Different passages'}]));
  assert.equal(edited.id,entry.id);
  assert.equal(readingList([edited])[0].text,'Different passages');
  assert.equal(edited.notes,undefined);
  const factor={title:'A',source:'code',hypothesis:'Test',notes:[note],
    references:[{paperId:entry.id,section:note.section,application:'Check trading costs'}]};
  checkResearch([entry],factor);
  await reopened.commit(tx=>linkResearch(tx,'b',{...factor,papers:[entry]}));
  const latest=(await reopened.commit(listPapers)).find(p=>p.id===entry.id)!;
  assert.equal(latest.notes,undefined);
  assert.deepEqual(latest.factors,['a','b']);
});
