import test from 'node:test'
import assert from 'node:assert/strict'
import {factorLibrary} from '../src/factor-library.ts'
import {highlightPython} from '../web/src/python.ts'
import {accountCurve, pollStudy, hasRunning, differentSettings, lastDay, dayAfter, filterPapers, filterStudies, studyRequest, validAccount, replayWeights} from '../web/src/BacktestsData.ts'

test('source view highlights Python and keeps embedded markup inert across lines', () => {
  const {html, lines} = highlightPython('def f():\r\n    return """<img src=x>\n&"""')
  assert.match(html, /class="hljs-keyword">def</)
  assert.match(html, /&lt;img src=x&gt;\n&amp;/)
  assert.equal(lines, '1\n2\n3')
})

test('native replay search includes source factors and polling stops at terminal states', () => {
  const replay = {action:'replay', status:'completed', task:'task', createdAt:1, researchEnd:'2019-01-01', config:{}} as const
  const studies = [{...replay, id:'replay', factors:['Alpha1']}, {...replay, id:'other'}]
  assert.deepEqual(filterStudies(studies, ' alpha1 '), [studies[0]])
  assert.equal(pollStudy({status:'ready'}), false)
  assert.equal(pollStudy(replay), false)
  assert.equal(pollStudy({status:'backtesting'}), true)
  assert.equal(pollStudy({status:'blocked'}), true)
  assert.equal(hasRunning({studies:[{...studies[0],status:'blocked'}]}), true)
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
  const rows = factorLibrary([child,{...base,id:'new',status:'generating' as const}])
  for (const query of ['', 'ancestor', 'g2']) assert.deepEqual(filterStudies(rows,query),[{...child,operator:'mutate',feedback:[],children:[],replays:[]}])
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

test('account chart uses opening cash for returns and the running peak for drawdown', () => {
  const days = ['50','200','150'].map((balance,i)=>({date:'2025-01-0'+(i+1),balance,cumulativeReturn:[-.5,1,.5][i],drawdown:[-.5,0,-.25][i]}))
  const values = (metric:string) => accountCurve(days,metric).map(p=>Number(p.pnl))
  assert.deepEqual(values('balance'),[50,200,150])
  assert.deepEqual(values('return'),[-50,100,50])
  assert.deepEqual(values('drawdown'),[-50,0,-25])
  assert.deepEqual(accountCurve([{date:'2025-01-01',balance:null}],'balance'),[])
})

test('repeat preserves provenance, account, inclusive dates and factor order',()=>{
  const form=new FormData()
  const end='2024-03-01'
  for (const [key,value] of Object.entries({target:'target',start:'2024-02-27',end:dayAfter(lastDay(end)),execute:'on',retrospective:'on',fromReplay:'old'})) form.set(key,value)
  for(const id of ['b','a']) form.append('factors',id)
  assert.deepEqual(studyRequest('replay','new',form,[]),{action:'replay',id:'new',factors:['b','a'],fromReplay:'old',
    start:'2024-02-27',end,target:'target',execute:true,retrospective:true})
  assert.deepEqual(differentSettings([{config:{a:{x:2,y:1},b:1}},{config:{a:{y:1,x:2},b:2}}]),['b'])
  assert.equal(hasRunning({studies:[]}),false)
})

test('portfolio search only sends chronological gates when enabled',()=>{
  const form=new FormData()
  for(const [key,value] of Object.entries({brief:'X',config:'{}',objective:'net',branches:'2',query:'spread',
    execute:'on',stability:'on',activeDays:'3',positiveBlocks:'2'})) form.set(key,value)
  const input=()=>studyRequest('research','run',form,[])
  assert.deepEqual(input().search.stability,{minActiveDaysPerBlock:3,minPositiveBlocks:2})
  form.delete('stability')
  assert.equal(input().search.stability,undefined)
  form.set('branches','4')
  form.set('additionalGroups','1, 3\n2，4')
  form.set('literatureLimit','6')
  assert.deepEqual(input().search.additionalGroups,[[1,3],[2,4]])
  assert.equal(input().literatureLimit,6)
  form.set('validationStart','2024-08-01')
  form.set('holdoutStart','2024-09-01')
  for(const w of ['1','2','3','1'])form.append('rankWeights',w)
  for(const c of ['members','leaveOneOut','equalWeight'])form.append('holdoutControls',c)
  assert.partialDeepStrictEqual(input(),{search:{validationStart:'2024-08-01',holdoutStart:'2024-09-01',
    rankWeights:[1,2,3,1],holdoutControls:['members','leaveOneOut','equalWeight']}})
})

test('weights follow signal IDs and are omitted for separate and paired observations',()=>{
  const form=new FormData()
  form.set('fromReplay','origin')
  form.set('sourceBasis','')
  const weights=replayWeights({factors:['a','b','c'],rankWeights:[7,3,2]})
  for(const id of ['c','a']) {
    form.append('factors',id)
    form.append('rankWeights',weights[id])
  }
  const input=()=>studyRequest('replay','new',form,[])
  assert.partialDeepStrictEqual(input(),{factors:['c','a'],rankWeights:[2,7]})
  assert.deepEqual(input().basis,{})
  form.set('rankWeights','1')
  form.append('rankWeights','1')
  assert.partialDeepStrictEqual(input(),{rankWeights:[1,1]})
  form.set('combination','separate')
  assert.equal('rankWeights' in input(),false)
  form.set('combination','paired')
  form.set('pairedObservation','')
  assert.partialDeepStrictEqual(input(),{pairedObservation:true,execute:false,factors:['c','a']})
  assert.equal('rankWeights' in input(),false)
  form.delete('pairedObservation')
  form.delete('combination')
  form.set('factors','c')
  assert.equal('rankWeights' in input(),false)
  form.set('rankWeights','2')
  assert.partialDeepStrictEqual(input(),{rankWeights:[2]})
})
