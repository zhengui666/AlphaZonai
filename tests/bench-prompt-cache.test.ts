import assert from 'node:assert/strict';
import {test} from 'node:test';
import {DatabaseSync} from 'node:sqlite';
import {initializeModelLog,reserveCall,beginDispatch,saveDispatch} from '../src/model-log.ts';
import {measurePromptCache} from './bench-prompt-cache.mjs';

test('the cache benchmark isolates studies and splits new threads from later turns',()=>{
  const db=new DatabaseSync(':memory:');
  try{
    initializeModelLog(db);
    const tx={db} as Parameters<typeof reserveCall>[0];
    const model={model:'test',connection:'api-key',effort:'medium',serviceTier:null} as const;
    for(const [ownerId,requestKey,thread] of [['a','1','one'],['a','2','one'],['a','3','two'],['b','1','three']]){
      const call=reserveCall(tx,{ownerId,requestKey,sessionKey:thread,ownerType:'study',model,taskId:'task',
        purpose:'factor',instructions:'fixed',prompt:'private',tools:[]});
      const dispatch=beginDispatch(tx,call.id,thread,1,10);
      dispatch.timing.status='succeeded';
      saveDispatch(tx,dispatch,{inputTokens:10,cachedInputTokens:5,cacheWriteInputTokens:0,outputTokens:3,reasoningOutputTokens:1,totalTokens:13});
    }
    const report=measurePromptCache(db,'a');
    assert.deepEqual(report.groups.map(row=>[row.turn,row.attempts]),[['first',2],['later',1]]);
    assert.equal(report.overall.cache.inputTokens,30);
    assert.equal(JSON.stringify(report).includes('private'),false);
  }finally{db.close();}
});
