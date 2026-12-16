import test from 'node:test'
import assert from 'node:assert/strict'
import {signalSettings, templates} from '../web/src/ideas.ts'
import {dayAfter, inWorkspace, studyRequest} from '../web/src/BacktestsData.ts'
import {errorText, newId} from '../web/src/client.ts'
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
