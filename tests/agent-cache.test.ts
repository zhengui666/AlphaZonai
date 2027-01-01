import {test} from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {Store,ctx} from '../src/store.ts';
import {createAgent} from '../src/agent.ts';
import {TurnError} from '../src/codex/client.ts';
import {studyUsage} from '../src/model-log.ts';

test('only an unchanged study context and the last accepted turn can supply omitted data',async t=>{
  const store=new Store(':memory:'),sent=[];
  t.after(()=>store.close());
  const model={connection:'chatgpt',model:'research',effort:'low',serviceTier:null};
  const api={taskId:randomUUID(),signal:ctx.abortSignal,transaction:store.commit,now:Date.now};
  let contextRemaining=100000;
  const ask=createAgent(async()=>({
    createThread:async()=>randomUUID(),resumeThread:async()=>{},unsubscribe:async()=>{},
    execute:async({threadId,prompt,onTurn,outputSchema})=>{
      const turnId=randomUUID();
      await onTurn(turnId);
      sent.push({threadId,data:JSON.parse(prompt)});
      const reply=outputSchema.properties.relevance?
        {synthesis:'Read',relevance:['first','second'],notes:[]}:outputSchema.properties.diagnosis?
        {action:'improve',topic:'liquidity',diagnosis:'{{/feedback/0/rank/score}}',
          ...(outputSchema.properties.inspect&&{inspect:'candidate'})}:
        {title:'Factor',source:'code',hypothesis:'Hypothesis',references:[{section:'A',application:'B'},null]};
      return {turnId,retryCount:0,text:JSON.stringify(reply),contextRemaining};
    },
  }));
  const paper={id:'a',kind:'paper',notes:{section:'A'}},other={...paper,id:'b'};
  const base={config:{z:0,a:1},development:['d1','d2'],contextReplays:[{label:'first'}],brief:'B'};
  const code=(fields,inputs,settings={})=>ask(api,ctx,'study:factor',JSON.stringify({...inputs,...fields}),
    {ownerId:randomUUID(),model,skill:'factor-improve',generation:2,continuation:inputs,...settings});
  const first={literature:[paper,other],diagnosis:'first'};
  const original=randomUUID();
  await code(base,first,{ownerId:original});
  assert.deepEqual(Object.keys(sent[0].data),[...Object.keys(base),...Object.keys(first)]);
  assert.deepEqual(Object.keys(sent[0].data.config),['a','z']);
  const changed={...paper,notes:{section:'C'}};
  const owner=randomUUID();
  const second=await code({...base,config:{a:1,z:0}},{literature:[other,changed],diagnosis:'second',
    parents:[{title:'first',source:'code'}],previousRetained:original},{ownerId:owner});
  assert.equal(sent[1].threadId,sent[0].threadId);
  assert.deepEqual(sent[1].data,{literature:[{id:'b',kind:'paper',notes:'unchanged'},changed],diagnosis:'second',
    parents:[{title:'first',sourceFrom:'previousReply'}],previousRetained:original});
  assert.equal(JSON.parse(second).references[0].paperId,'b');
  await code(base,{...first,previousRetained:owner,parents:[{source:'edited'}]});
  assert.equal(sent.at(-1).data.parents[0].source,'edited');
  await code(base,{...first,previousDecision:'stop',parents:[{source:'code'}]});
  assert.deepEqual(sent.at(-1).data.parents,[{sourceFrom:'previousReply'}]);
  assert.equal(sent.at(-1).data.previousDecision,'stop');
  assert.equal(sent.at(-1).data.previousRetained,undefined);
  for(const [fields,settings] of [[{development:['d1']},{}],[{contextReplays:[]},{}],
    [{},{skill:'factor-seed'}],[{},{model:{...model,model:'other'}}]]){
    await code({...base,...fields},first,settings);
    assert.notEqual(sent.at(-1).threadId,sent[0].threadId);
    assert.deepEqual(sent.at(-1).data.literature,first.literature);
  }
  const series={...base,development:{rounds:[{start:'d1'},{start:'d2'}]}};
  await code(series,first,{skill:'factor-seed',generation:1});
  const seed=sent.at(-1);
  await code(series,{...first,parents:[{source:'code'}]});
  assert.equal(sent.at(-1).threadId,seed.threadId);
  assert.deepEqual(sent.at(-1).data.parents,[{sourceFrom:'previousReply'}]);
  const read=(generation,continuation,taskId=api.taskId)=>ask({...api,taskId},ctx,'study:literature',
    JSON.stringify({...base,...continuation}),{ownerId:randomUUID(),model,generation,continuation});
  await read(1,first);
  const reader=sent.at(-1);
  assert.notEqual(reader.threadId,seed.threadId);
  const revision={plan:'read the follow-up',literature:[other,changed],diagnosis:'revised'};
  const synthesis=JSON.parse(await read(2,revision)).synthesis;
  assert.equal(sent.at(-1).threadId,reader.threadId);
  assert.equal(sent.at(-1).data.plan,revision.plan);
  assert.deepEqual(sent.at(-1).data.literature,[{id:'b',kind:'paper',notes:'unchanged'},changed]);
  assert.ok(synthesis.includes('[b] first'));
  await read(3,revision);
  assert.ok(!('plan' in sent.at(-1).data));
  await read(3,revision,randomUUID());
  assert.notEqual(sent.at(-1).threadId,reader.threadId);
  assert.deepEqual(sent.at(-1).data.literature,revision.literature);
  await code(series,first,{skill:'factor-crossover'});
  assert.notEqual(sent.at(-1).threadId,seed.threadId);
  const ownerId=randomUUID(),key='study:diagnosis:replay';
  const diagnose=(key,continuation)=>ask(api,ctx,key,JSON.stringify({...base,...continuation}),
    {ownerId,model,generation:1,continuation});
  const reports={feedback:[{role:'candidate',rank:{score:17}}],final:false};
  const detail={canInspect:false,question:'Which inputs?',sources:{candidate:'code'}};
  contextRemaining=Buffer.byteLength(JSON.stringify(detail))+1;
  await diagnose(key,{...reports,canInspect:true});
  contextRemaining=100000;
  const reply=await diagnose(key+':source',{...reports,...detail});
  assert.equal(sent.at(-1).threadId,sent.at(-2).threadId);
  assert.deepEqual(sent.at(-1).data,detail);
  assert.equal(JSON.parse(reply).diagnosis,'17');
  await diagnose(key+'1',{...reports,canInspect:true});
  await diagnose(key+'1:source',{...reports,final:true,...detail});
  assert.notEqual(sent.at(-1).threadId,sent.at(-2).threadId);
  assert.deepEqual(sent.at(-1).data,{...base,...reports,final:true,...detail});
  contextRemaining=0;
  await diagnose(key+'2',{...reports,canInspect:true});
  await diagnose(key+'2:source',{...reports,...detail});
  assert.notEqual(sent.at(-1).threadId,sent.at(-2).threadId);
  assert.deepEqual(sent.at(-1).data,{...base,...reports,...detail});
});

test('a failed revision records its usage before retrying with the complete study on a fresh thread',async t=>{
  const store=new Store(':memory:'),sent=[];
  t.after(()=>store.close());
  const api={taskId:randomUUID(),signal:ctx.abortSignal,transaction:store.commit,now:Date.now,
    suspend:async fn=>{await store.commit(fn);throw Error('waiting');}};
  const model={connection:'chatgpt',model:'research',effort:'low',serviceTier:null};
  const ask=createAgent(async()=>({
    createThread:async()=>randomUUID(),resumeThread:async()=>{},unsubscribe:async()=>{},
    execute:async({threadId,prompt,onTurn})=>{
      const turnId=randomUUID();
      await onTurn(turnId);
      sent.push({threadId,data:JSON.parse(prompt)});
      const usage={inputTokens:sent.length===2?20:10,cachedInputTokens:0};
      if(sent.length===2)throw Object.assign(new TurnError('httpConnectionFailed'),{failedTurnId:turnId,usage});
      return {turnId,retryCount:0,usage,contextRemaining:100000,
        text:JSON.stringify({title:'T',source:'code',hypothesis:'H',references:[null]})};
    },
  }));
  const base={brief:'B',development:{rounds:[{},{}]}};
  const literature=[{id:'P',kind:'paper',notes:{section:'A'}}];
  const revision={literature,parents:[{source:'code'}]};
  const run=(generation,continuation)=>ask(api,ctx,'study:factor',JSON.stringify({...base,...continuation}),
    {ownerId:String(generation),model,skill:generation===1?'factor-seed':'factor-improve',generation,continuation});
  await run(1,{literature});
  await assert.rejects(run(2,revision),/waiting/);
  await run(2,revision);
  assert.equal(sent[1].threadId,sent[0].threadId);
  assert.equal(sent[1].data.parents[0].sourceFrom,'previousReply');
  assert.notEqual(sent[2].threadId,sent[1].threadId);
  assert.deepEqual(sent[2].data,{...base,...revision});
  const [usage]=await store.commit(tx=>studyUsage(tx,api.taskId));
  assert.equal(usage.inputTokens,30);
});
