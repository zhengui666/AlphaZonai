import test from 'node:test'
import assert from 'node:assert/strict'
import {jsonOnlyField, signalFields, signalSettings, signalValue, templates} from '../web/src/ideas.ts'
import {dayAfter, inWorkspace, parseSignalSettings, replayLabel, studyRequest, planningStopped, scheduledWindows} from '../web/src/BacktestsData.ts'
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
  assert.deepEqual(signalFields('en').filter(f=>f.required).map(f=>f.key),['offset_ns','horizon_ns','max_age_ns'])
  assert.deepEqual(signalSettings(15),{...signalSettings(),horizon_ns:15*60e9})
  assert.deepEqual(signalSettings(),{offset_ns:0,horizon_ns:1e9,max_age_ns:1e9,interval_ns:1e9,top:null})
  assert.equal(signalSettings(undefined,true).interval_ns,60e9)
  assert.equal(signalValue('offset_ns', config.offset_ns, 'en'),'30 min before close')
  assert.equal(signalValue('offset_ns', 0, 'zh-CN'),'开盘时')
  assert.equal(signalValue('offset_ns', 500e6, 'zh-CN'),'开盘后 500 ms')
  assert.equal(signalValue('horizon_ns', config.horizon_ns, 'zh-CN'),'15 分钟')
  assert.equal(signalValue('interval_ns', 0, 'en'),'Once per session')
  const interval=signalFields('en').find(f=>f.key==='interval_ns')
  assert.equal(interval?.scale,1e9)
  assert.equal(interval?.unit,'s')
  assert.equal(signalValue('interval_ns',1e9,'zh-CN'),'1 秒')
  assert.equal(signalValue('max_age_ns', 1, 'en'),'1 ns')
  assert.equal(signalValue('top', 3, 'en'),'3')
})

test('scheduled sessions split into rounds only within development',()=>{
  const days=['01','02','05','06','07','08','09','12','13','14'].map(d=>'2026-01-'+d)
  const preview=(search?:Parameters<typeof scheduledWindows>[4])=>scheduledWindows(days[0],dayAfter(days[9]),3,days,search)
  assert.deepEqual(preview().map(w=>w.sessions),[3,3,4])
  assert.deepEqual(preview({}).map(w=>w.sessions),[2,2,2,2,2])
  const stages=preview({validationStart:days[4],holdoutStart:days[7]})
  assert.deepEqual(stages.map(w=>w.sessions),[1,1,2,3,3])
  assert.deepEqual(stages.map(w=>w.end),[days[1],days[2],days[4],days[7],dayAfter(days[9])])
  assert.throws(()=>preview({validationStart:days[2]}),/STUDY_RESEARCH_DATES/)
  const stability={minActiveDaysPerBlock:1}
  assert.throws(()=>preview({stability}),/STUDY_RESEARCH_DATES/)
  assert.deepEqual(preview({validationStart:days[4],holdoutStart:days[7],stability}),stages)
  assert.throws(()=>preview({validationStart:days[3],holdoutStart:days[8],stability}),/STUDY_RESEARCH_DATES/)
})

test('explicit research cases and selection history have separate roles',()=>{
  const form=new FormData()
  for(const [key,value] of Object.entries({config:'{}',query:'prices',contextReplays:'case, other，case',
    selectedBy:'case\n rejected',externalEnd:'2024-02-29',incomplete:'on'})) form.set(key,value)
  const basis={selectedBy:['case','rejected'],externalEnd:'2024-03-01',incomplete:true}
  for(const action of ['research','generate'])assert.partialDeepStrictEqual(studyRequest(action,'id',form,[]),
    {basis:{...basis,contextReplays:['case','other']}})
  form.set('target','quotes')
  form.set('execute','on')
  assert.partialDeepStrictEqual(studyRequest('generate','id',form,[]),{target:'quotes',execute:true})
  assert.deepEqual(studyRequest('replay','id',form,[]).basis,basis)
  assert.equal('basis' in studyRequest('import','id',form,[]),false)
})

test('only an explicit stop before the first replay counts as a planning conclusion',()=>{
  const round={factor:'placeholder',decision:'stop' as const}
  const study={id:'root',status:'completed',action:'research',createdAt:1,config:{},researchEnd:'2024-01-01'} as const
  assert.equal(planningStopped({...study,rounds:[round]}),true)
  assert.equal(planningStopped({...study,status:'failed',rounds:[round]}),false)
  assert.equal(planningStopped({...study,rounds:[{...round,replay:'run'}]}),false)
})

test('only switch to numeric inputs when they can represent the JSON settings', () => {
  const fields = signalFields('en')
  const config = {...signalSettings(), interval_ns:0, max_decisions_per_session:null, filters:[{top:null}]}
  assert.equal(jsonOnlyField(config,fields),undefined)
  assert.equal(jsonOnlyField({...config,top:null},fields),undefined)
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
