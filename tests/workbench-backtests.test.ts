import test from 'node:test'
import assert from 'node:assert/strict'
import {active, filterPapers, filterStudies, studyRequest, validAccount} from '../web/src/BacktestsData.ts'

test('native replay search includes source factors and polling stops at terminal states', () => {
  const replay = {action:'replay', status:'completed', task:'task', createdAt:1, researchEnd:'2019-01-01', config:{}} as const
  const studies = [{...replay, id:'replay', factors:['Alpha1']}, {...replay, id:'other'}]
  assert.deepEqual(filterStudies(studies, ' alpha1 '), [studies[0]])
  assert.equal(active('ready'), false)
  assert.equal(active('completed'), false)
  assert.equal(active('backtesting'), true)
})

test('native account performance requires a valid session report even when balances are present', () => {
  const report = {sessions: 1, latestBalance: '6000.00', invalidSessions: []}
  assert.equal(validAccount(report), true)
  assert.equal(validAccount(), false)
  assert.equal(validAccount({...report, sessions:0}), false)
  assert.equal(validAccount({...report, latestBalance:null}), false)
  assert.equal(validAccount({...report, invalidSessions:[{date:'2020-01-02', reasons:['open_at_close']}]}), false)
})

test('library lists ready factors and searches generation and parent', () => {
  const base = {action:'generate',status:'ready',task:'task',createdAt:1,researchEnd:'2019-01-01',config:{}} as const
  const child = {...base,id:'child',parents:['ancestor'],generation:2}
  const rows = [child,{...base,id:'new',status:'generating' as const}]
  for (const query of ['', 'ancestor', 'g2']) assert.deepEqual(filterStudies(rows,query,true),[{...child,feedback:[],children:[],replays:[]}])
})

test('automatic research submits the requested rounds and public search terms',()=>{
  const form=new FormData()
  for(const [key,value] of Object.entries({brief:'A',config:'{}',target:'local',start:'2020-01-01',end:'2023-01-01',generations:'3',query:' liquidity ',execute:'on'})) form.set(key,value)
  assert.deepEqual(studyRequest('research','run',form,[]),{action:'research',id:'run',brief:'A',config:{},target:'local',
    start:'2020-01-01',end:'2023-01-01',generations:3,query:'liquidity',execute:true})
})

test('papers can be found by factor, DOI, excerpt or note',()=>{
  const paper={title:'Trading',doi:'10.1/Example',factors:['factor-id'],text:'spread',notes:{market:'Nasdaq'}}
  for(const q of ['  trading  ','example','FACTOR-ID','spread','nasdaq'])assert.deepEqual(filterPapers([paper],q),[paper])
  assert.deepEqual(filterPapers([paper],'missing'),[])
})
