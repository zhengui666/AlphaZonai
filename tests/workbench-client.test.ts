import {test} from 'node:test';
import assert from 'node:assert/strict';
import {request, language, translate, errorText, link, route, fmt, pct, stamp} from '../web/src/client.ts';
import {maxTranslationChars,maxTranslationTexts} from '../src/language.ts';
import {translationView} from '../web/src/translation.ts';
test('language follows the browser until an explicit choice is saved',()=>{
  assert.equal(language(null,'zh-SG'),'zh-CN');
  assert.equal(language(null,'en-GB'),'en');
  assert.equal(translate(language('en','zh-CN'))('研究','Research'),'Research');
  assert.match(errorText(Error('SETTINGS_ACCESS'),'zh-CN'),/无权/);
  assert.match(errorText(Error('SETTINGS_ACCESS'),'en'),/denied/);
});

test('on-demand translations skip matching prose and reuse a result without touching source code',()=>{
  const source = 'def rank(): return 42'
  const render = (text:(s:string)=>string) => ({title:text('Open spread'),note:text('开盘价差'),copy:text('Open spread'),source})
  assert.deepEqual(translationView('zh-CN',render).batches,[['Open spread']])
  assert.deepEqual(translationView('en',render).batches,[['开盘价差']])
  const cache = new Map([['Open spread','开盘价差']])
  const {view,batches} = translationView('zh-CN',render,cache,true)
  assert.deepEqual(view,{title:'开盘价差',note:'开盘价差',copy:'开盘价差',source})
  assert.deepEqual(batches,[])
  assert.equal(translationView('zh-CN',render,cache).view.title,'Open spread')
  assert.equal(translationView('en',text=>text('Open spread')).canTranslate,false)
})

test('new rows can be translated immediately without losing access to originals',()=>{
  const cache = new Map([['Spread','价差']])
  const result = (...titles:string[]) => translationView('zh-CN',text=>titles.map(text),cache,true)
  assert.deepEqual(result('Volume'),{view:['Volume'],batches:[['Volume']],canTranslate:true,showOriginal:false})
  assert.deepEqual(result('Spread','Volume'),{view:['价差','Volume'],batches:[['Volume']],canTranslate:true,showOriginal:true})
  assert.deepEqual(result('Spread'),{view:['价差'],batches:[],canTranslate:false,showOriginal:true})
})

test('fixed labels, identifiers and code are omitted from browser translation requests',()=>{
  const fixed = ['VWAP','MSFT.SIP','RV_01','cc09e8d1-a764-4eee-8d06-36096e2b1c59','`score(price)`','+2.3%']
  const {view,batches} = translationView('zh-CN',text=>[...fixed.map(text),text('Opening spread')])
  assert.deepEqual(view,[...fixed,'Opening spread'])
  assert.deepEqual(batches,[['Opening spread']])
})

test('large translation requests stay within count and text limits',()=>{
  const titles = Array.from({length:maxTranslationTexts+1},(_,i)=>'Factor '+i)
  const excerpt = 'Open 🟢 '.repeat(maxTranslationChars/8+1)
  const {view,batches} = translationView('zh-CN',text=>[...titles.map(text),text(excerpt)])
  assert.deepEqual(view,[...titles,excerpt])
  assert.equal(batches[0].length,maxTranslationTexts)
  assert.equal(batches.flat().join(''),view.join(''))
  assert.ok(batches.every(batch=>batch.join('').length<=maxTranslationChars && batch.every(s=>s.isWellFormed())))
})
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
  assert.equal(fmt('9007199254740993.25',2),'9,007,199,254,740,993.25');
  assert.equal(fmt('1.23456789',8),'1.23456789');
  assert.equal(fmt('1.23456789',2),'1.23');
  assert.equal(pct(' '),'—');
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
