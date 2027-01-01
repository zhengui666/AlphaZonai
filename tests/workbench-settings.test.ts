import {test} from 'node:test'
import assert from 'node:assert/strict'
import {changes, hasModelSettings, type Preferences, type Section} from '../web/src/settings.ts'

test('a role override stays visible after disconnecting the last account without a default',()=>{
  const offline = {models:[], defaults:null, profiles:{}, inherited:{}, connected:false,
    chatGPTConnected:false, chatGPT:{status:'idle'}, error:undefined, providers:[], routing:{enabled:false,order:['chatgpt','api-key'],fiveHourThreshold:95,weeklyThreshold:98}} satisfies Preferences['model']
  assert.equal(hasModelSettings(offline),false)
  assert.equal(hasModelSettings({...offline,profiles:{
    translator:{connection:'chatgpt',model:'example',effort:'low',serviceTier:null},
  }}),true)
})

test('Settings submit only edited fields, preserving secrets and binding target updates to the loaded revision',()=>{
  const saved: Pick<Preferences,Section> = {
    data:{catalog:'/catalog',stateDir:'/state',host:'localhost',port:8787},
    nautilus:{python:'python3',targets:[],targetsRevision:9,strategyTokenConfigured:true},
    review:{enabled:true,objective:'',time:'08:00',language:'zh-CN'},
  }
  const form = new FormData()
  form.set('python','python3')
  form.set('strategyToken','')
  assert.deepEqual(changes('nautilus',saved,form,[]),{})
  const targets = [{id:'test',label:'New',profile:'/config',kind:'local',roles:['backtest']}] satisfies Preferences['nautilus']['targets']
  assert.deepEqual(changes('nautilus',saved,form,targets),{targets,targetsRevision:9})
  form.set('clearToken','on')
  assert.deepEqual(changes('nautilus',saved,form,[]),{strategyToken:''})

  const data = new FormData()
  for (const [key,value] of Object.entries(saved.data)) data.set(key,String(value))
  data.set('port','9000')
  assert.deepEqual(changes('data',saved,data,[]),{port:9000})

  const review = new FormData()
  review.set('language','en')
  review.set('time','08:00')
  assert.deepEqual(changes('review',saved,review,[]),{language:'en',enabled:false})
})

test('a configured third-party provider exposes model controls even without a model catalogue',()=>{
  assert.equal(hasModelSettings({models:[],defaults:null,profiles:{},inherited:{},connected:false,chatGPTConnected:false,
    chatGPT:{status:'idle'},error:undefined,providers:[{id:'p',name:'P',baseUrl:'https://example.com/v1',protocol:'responses'}],
    routing:{enabled:false,order:['chatgpt','api-key'],fiveHourThreshold:95,weeklyThreshold:98}}),true);
});
