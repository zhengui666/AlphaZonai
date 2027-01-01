import assert from 'node:assert/strict';
import {test} from 'node:test';
import {Store,Tx} from '../src/store.ts';
import {reserveCall,beginDispatch,accept,accountDispatch,setCallRoute} from '../src/model-log.ts';
import {measurePromptCache} from './bench-prompt-cache.mjs';

test('the cache benchmark isolates tasks and splits new threads from later turns',async()=>{
  const store=new Store(':memory:');
  try{
    const {db}=store,tx=new Tx(db);
    const model={model:'test',connection:'api-key',effort:'medium',serviceTier:null} as const;
    for(const [ownerId,requestKey,thread] of [['a','1','one'],['a','2','one'],['a','3','two'],['b','1','three']]){
      const call=reserveCall(tx,{ownerId,requestKey,sessionKey:thread,ownerType:'study',model,taskId:ownerId,
        purpose:'factor',instructions:'fixed',prompt:'private',tools:[]});
      const next={...call.request,sessionKey:'new-key',prompt:'new text'};
      assert.deepEqual(reserveCall(tx,next,true).request,call.request);
      assert.throws(()=>reserveCall(tx,next),/MODEL_INPUT_CHANGED/);
      const dispatch=beginDispatch(tx,call.id,thread,1,10);
      const turns=requestKey==='2'?2:1;
      accept(tx,call.id,thread,dispatch,{turnId:requestKey,text:'private',retryCount:0,
        usage:{inputTokens:10*turns,cachedInputTokens:5*turns,cacheWriteInputTokens:0,
          outputTokens:3*turns,reasoningOutputTokens:turns,totalTokens:13*turns}});
    }
    assert.equal(measurePromptCache(db).overall.cache.inputTokens,40);
    const report=measurePromptCache(db,'a');
    assert.deepEqual(report.groups.map(row=>[row.turn,row.attempts]),[['first',2],['later',1]]);
    assert.equal(report.overall.cache.inputTokens,30);
    assert.equal(report.cost.estimatedUsd,null);
    const priced=measurePromptCache(db,'a',{'api-key/test':{input:2,cached:1,output:5}});
    assert.equal(priced.cost.pricedAttempts,3);
    assert.ok(Math.abs(priced.cost.estimatedUsd-90/1e6)<1e-12);
    assert.equal(report.overall.cache.cachedInputTokens,15);
    assert.equal(JSON.stringify(report).includes('private'),false);
  }finally{await store.close();}
});

test('a fallback uses the actual model and price for each attempt',async t=>{
  const store=new Store(':memory:'),tx=new Tx(store.db);
  t.after(()=>store.close());
  const first={model:'A',connection:'chatgpt',effort:'low',serviceTier:null} as const;
  const next={...first,model:'B',connection:'api-key'} as const;
  const call=reserveCall(tx,{ownerId:'owner',requestKey:'study:factor',sessionKey:'s',ownerType:'study',model:first,
    taskId:'task',purpose:'factor',instructions:'fixed',prompt:'private',tools:[]});
  const usage={inputTokens:10,cachedInputTokens:0,cacheWriteInputTokens:0,outputTokens:2,reasoningOutputTokens:0,totalTokens:12};
  const failed=beginDispatch(tx,call.id,'one',0,1,'one',first);
  failed.timing.status='failed';
  accountDispatch(tx,'one',failed,usage);
  setCallRoute(tx,call.id,next);
  const completed=beginDispatch(tx,call.id,'two',0,2,'two',next);
  accept(tx,call.id,'two',completed,{turnId:'answer',text:'private',retryCount:0,usage:{...usage,cachedInputTokens:8}});
  const report=measurePromptCache(store.db,null,{'chatgpt/A':{input:1,cached:1,output:1},'api-key/B':{input:2,cached:1,output:2}});
  assert.deepEqual(report.groups.map(g=>[g.connection,g.model,g.failed,g.succeeded]),[['chatgpt','A',1,0],['api-key','B',0,1]]);
  assert.ok(Math.abs(report.cost.estimatedUsd-28/1e6)<1e-12);
});
