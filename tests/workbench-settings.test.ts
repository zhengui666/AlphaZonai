import {test} from 'node:test'
import assert from 'node:assert/strict'
import {changes, type Preferences, type Section} from '../web/src/settings.ts'

test('Settings submit only edited fields, preserving secrets and binding target updates to the loaded revision',()=>{
  const saved: Pick<Preferences,Section> = {
    data:{catalog:'/catalog',stateDir:'/state',host:'localhost',port:8787,agentTokenConfigured:true},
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
  data.set('agentToken','')
  data.set('port','9000')
  data.set('local',' /first.json\n\n/second.json ')
  assert.deepEqual(changes('data',saved,data,[]),{port:9000,factorSources:{local:['/first.json','/second.json']}})

  const review = new FormData()
  review.set('language','en')
  review.set('time','08:00')
  assert.deepEqual(changes('review',saved,review,[]),{language:'en',enabled:false})
})
