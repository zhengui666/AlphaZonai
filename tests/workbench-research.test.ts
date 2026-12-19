import test from 'node:test'
import assert from 'node:assert/strict'
import {jsonOnlyField, signalFields, signalSettings, signalValue, templates} from '../web/src/ideas.ts'
import {dayAfter, inWorkspace, parseSignalSettings, replayLabel, studyRequest} from '../web/src/BacktestsData.ts'
import {errorText, newId, translate} from '../web/src/client.ts'
import {strategyId} from '../src/strategy.ts'

test('quick start keeps the same topics and measurement windows in both languages', () => {
  const cn = templates('zh-CN')
  const en = templates('en')
  assert.equal(new Set(cn.map(i => i.id)).size, cn.length)
  for (const [index,item] of cn.entries()) {
    assert.equal(item.id, en[index].id)
    assert.equal(item.query, en[index].query)
    assert.notEqual(item.title, en[index].title)
    assert.ok(en[index].brief.includes(en[index].minutes+' minutes'))
    assert.ok(item.brief.includes(item.minutes+' 分钟'))
    assert.equal(signalSettings(item.minutes).horizon_ns, en[index].minutes*60e9)
  }
})

test('signal settings describe the session clock and preserve custom parameters', () => {
  const config = {...signalSettings(15), offset_ns:-30*60e9, filters:[{active:false, limit:null}]}
  assert.deepEqual(parseSignalSettings(JSON.stringify(config)),config)
  assert.deepEqual(signalFields('en').filter(f=>f.required).map(f=>f.key),Object.keys(signalSettings()))
  assert.equal(signalValue('offset_ns', config.offset_ns, 'en'),'30 min before close')
  assert.equal(signalValue('offset_ns', 0, 'zh-CN'),'开盘时')
  assert.equal(signalValue('offset_ns', 500e6, 'zh-CN'),'开盘后 500 ms')
  assert.equal(signalValue('horizon_ns', config.horizon_ns, 'zh-CN'),'15 分钟')
  assert.equal(signalValue('interval_ns', 0, 'en'),'Once per session')
  assert.equal(signalValue('max_age_ns', 1, 'en'),'1 ns')
  assert.equal(signalValue('top', 3, 'en'),'3')
})

test('only switch to numeric inputs when they can represent the JSON settings', () => {
  const fields = signalFields('en')
  const config = {...signalSettings(), interval_ns:0, max_decisions_per_session:null, filters:[{top:null}]}
  assert.equal(jsonOnlyField(config,fields),undefined)
  assert.equal(jsonOnlyField({...config,top:null},fields),'top')
  assert.equal(jsonOnlyField({...config,interval_ns:'0'},fields),'interval_ns')
  const form = new FormData()
  form.set('config',JSON.stringify({...config,top:null}))
  assert.deepEqual(studyRequest('import','id',form,[]).config,{...config,top:null})
})

test('same-day feedback choices show the mode and short ID but submit the complete ID', () => {
  const run = {id:'12345678-1234-1234-1234-123456789abc',action:'replay',status:'completed',
    start:'2024-02-29',end:'2024-03-01',createdAt:1,researchEnd:'2024-02-01',config:{}} as const
  assert.equal(replayLabel({...run,execute:false},translate('zh-CN')),'2024-02-29 · 信号 · 12345678')
  assert.equal(replayLabel({...run,execute:true},translate('en')),'2024-02-29 · Account · 12345678')
  const form = new FormData()
  form.set('query','prices')
  form.set('config','{}')
  form.set('feedback',run.id)
  assert.partialDeepStrictEqual(studyRequest('generate','id',form,['parent']),{feedback:[run.id]})
})

test('one-day backtests include the selected date and default to signals only', () => {
  for (const [start,end] of [['2024-02-29','2024-03-01'], ['2024-12-31','2025-01-01']]) {
    const form = new FormData()
    form.set('target','local')
    form.set('start',start)
    form.set('end',dayAfter(start))
    form.append('factors','a')
    form.append('factors','b')
    const id = newId()
    assert.match(id,strategyId)
    assert.deepEqual(studyRequest('replay',id,form,[]),
      {action:'replay',id,target:'local',start,end,factors:['a','b'],execute:false,retrospective:false})
  }
  assert.throws(() => dayAfter(''), /INVALID_DATES/)
})

test('refinement and trusted import use distinct payloads without the token', () => {
  const form = new FormData()
  const config = signalSettings()
  const researchEnd = '2025-02-01'
  for (const [key,value] of Object.entries({config:JSON.stringify(config),researchEnd,
    brief:'refine',query:'stock momentum',feedback:'replay',source:'signal',title:'Name',token:'example'})) {
    form.set(key,value)
  }
  assert.deepEqual(studyRequest('generate','id',form,['a','b']), {
    action:'generate',id:'id',config,researchEnd,parents:['a','b'],feedback:['replay'],brief:'refine',query:'stock momentum',
  })
  assert.deepEqual(studyRequest('import','id',form,[]), {
    action:'import',id:'id',config,researchEnd,title:'Name',source:'signal',
  })
  for (const invalid of ['{','null','[]','42']) {
    form.set('config',invalid)
    assert.throws(() => studyRequest('generate','id',form,[]), /STUDY_CONFIG_INVALID/)
  }
})

test('localized interface errors never expose raw backend messages', () => {
  assert.equal(errorText(Error('STRATEGY_RECEIVER_TIMEOUT'),'en'),'Backtest timed out')
  assert.equal(errorText(Error('STRATEGY_RECEIVER_TIMEOUT'),'zh-CN'),'回测超时')
  assert.equal(errorText(Error('DETAILS_FROM_BACKEND'),'zh-CN'),'操作失败')
})

test('research and backtest histories separate standalone and automatic replays', () => {
  const rows = [{action:'research'}, {action:'generate',researchId:'r'},
    {action:'replay',researchId:'r'}, {action:'replay'}] as const
  assert.deepEqual(rows.filter(row=>inWorkspace(row,false)), [rows[0]])
  assert.deepEqual(rows.filter(row=>inWorkspace(row,true)), [rows[2],rows[3]])
})
