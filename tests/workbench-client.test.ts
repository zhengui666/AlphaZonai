import {test} from 'node:test';
import assert from 'node:assert/strict';
import {request, language, translate, errorText, link, route, fmt, pct, stamp} from '../web/src/client.ts';
test('language follows the browser until an explicit choice is saved',()=>{
  assert.equal(language(null,'zh-SG'),'zh-CN');
  assert.equal(language(null,'en-GB'),'en');
  assert.equal(translate(language('en','zh-CN'))('研究','Research'),'Research');
  assert.match(errorText(Error('SETTINGS_ACCESS'),'zh-CN'),/无权/);
  assert.match(errorText(Error('SETTINGS_ACCESS'),'en'),/denied/);
});
test('hash links keep opaque factor ids and query state separate',()=>{
  const id='local:run/1:价差?note#test';
  const detail=route(link('research',id)+'?q=close%2Bopen');
  assert.deepEqual(detail.parts,['research',id]);
  assert.equal(detail.query.get('q'),'close+open');
  assert.deepEqual(route('').parts,['research']);
});
test('zero, missing measurements and exact timestamp bounds',()=>{
  assert.equal(fmt(0),'0');
  assert.equal(fmt(null),'—');
  assert.equal(pct(0.002),'0.2%');
  assert.equal(stamp('1735689599999999999',true),'2025-01-01 07:59:59');
});

test('study authorization stays on the requested write',async t=>{
  const fetch = t.mock.method(globalThis,'fetch', async () => Response.json({status:'generating'}))
  const study = {action:'generate',brief:'Test generation'}
  await request('/api/studies',study,undefined,'example')
  await request('/api/studies')
  const [write,read] = fetch.mock.calls
  assert.equal(write.arguments[1].headers.Authorization,'Bearer example')
  assert.deepEqual(JSON.parse(write.arguments[1].body),study)
  assert.equal(read.arguments[1].headers,undefined)
})
