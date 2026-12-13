import {test} from 'node:test';
import assert from 'node:assert/strict';
import {language, translate, errorText, link, route, fmt, pct, stamp} from '../web/src/client.ts';
import {reportChanged} from '../web/src/research.ts';

test('language follows the browser until an explicit choice is saved',()=>{
  assert.equal(language(null,'zh-SG'),'zh-CN');
  assert.equal(language(null,'en-GB'),'en');
  assert.equal(translate(language('en','zh-CN'))('研究','Research'),'Research');
  assert.match(errorText(Error('SETTINGS_ACCESS'),'zh-CN'),/无权/);
  assert.match(errorText(Error('SETTINGS_ACCESS'),'en'),/denied/);
});
test('hash links keep opaque factor ids and query state separate',()=>{
  const id='local:run/1:价差?note#test';
  const detail=route(link('factors',id)+'?q=close%2Bopen');
  assert.deepEqual(detail.parts,['factors',id]);
  assert.equal(detail.query.get('q'),'close+open');
  assert.deepEqual(route('').parts,['research']);
});
test('zero, missing measurements and exact timestamp bounds',()=>{
  assert.equal(fmt(0),'0');
  assert.equal(fmt(null),'—');
  assert.equal(pct(0.002),'0.2%');
  assert.equal(stamp('1735689599999999999',true),'2025-01-01 07:59:59');
});
test('progress does not refetch the report until a generation settles, advances or finishes',()=>{
  const run={status:'running',current:1,progress:{completed:1,total:2,startedAt:0,timingsMs:{}}} as const;
  const progress={...run.progress,completed:2};
  assert.equal(reportChanged(run,{...run,progress}),false);
  assert.equal(reportChanged(run,{...run,progress:{...progress,timingsMs:{wall:400}}}),true);
  assert.equal(reportChanged(run,{...run,current:2}),true);
  assert.equal(reportChanged(run,{...run,status:'completed'}),true);
});
