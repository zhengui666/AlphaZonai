import test from 'node:test';
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {Client,TurnError} from '../src/codex/client.ts';
import {outputContract} from '../src/output-contract.ts';

function simulator(t:any,fail=false){
  const child=spawn(process.execPath,['--input-type=module','-e',`
    import {createInterface} from 'node:readline';
    const send=msg=>console.log(JSON.stringify(msg));
    const emit=(method,params)=>send({method,params});
    const pending=[];
    for await(const line of createInterface({input:process.stdin})){
      const {method,id,params:p,error}=JSON.parse(line);
      if(method==='initialize'){
        if(!p.capabilities.experimentalApi||${fail})send({id,error:{message:'Handshake rejected'}});
        else send({id,result:{}});
      }
      if(method==='account/login/start'){
        send({id,result:{type:'chatgptDeviceCode',loginId:'login'}});
        emit('account/login/completed',{loginId:'login',success:true});
      }
      if(method==='malformed')console.log('bad json');
      if(method==='exit')process.exit(1);
      if(method==='turn/interrupt')emit('interrupted',p);
      const finals=threadId=>{
        const value={title:'Example',source:'no field',hypothesis:'test',references:[]};
        const other={...value,source:'ambiguous'};
        const texts=['draft',JSON.stringify(value)];
        if(threadId==='duplicate')texts.push(JSON.stringify(value,Object.keys(value).reverse()));
        if(threadId==='conflict')texts.push(JSON.stringify(other));
        return texts.map((text,i)=>({id:'m'+i,type:'agentMessage',phase:'final_answer',text}));
      };
      if(method==='thread/turns/list')send({id,result:{data:[{id:'turn-'+p.threadId,
        status:p.threadId==='interrupted'?'interrupted':'completed'}]}});
      if(method==='thread/items/list')send({id,result:{data:finals(p.threadId).map(item=>({item}))}});
      if(method==='turn/start'){
        const threadId=p.threadId,turnId='turn-'+threadId;
        const turn={id:turnId,status:threadId==='failed'?'failed':'completed',
          error:{codexErrorInfo:'rateLimitExceeded',message:'limited'}};
        const ids={turnId,threadId};
        emit('item/completed',{...ids,item:{id:'other',type:'agentMessage',phase:'commentary',text:'draft'}});
        emit('item/completed',{...ids,turnId:'old',item:{type:'agentMessage',id:'old',text:'stale'}});
        if(threadId==='waiting'){
          send({id,result:{turn}});
          continue;
        }
        emit('error',{...ids,willRetry:true,error:{codexErrorInfo:{httpConnectionFailed:{httpStatusCode:429}},message:'try again in 2s'}});
        if(threadId==='failed')emit('thread/tokenUsage/updated',{...ids,tokenUsage:{total:{totalTokens:32}}});
        if(['two','failed'].includes(threadId))emit('item/completed',{...ids,item:{type:'contextCompaction',id:'compact'}});
        if(['one','two'].includes(threadId))emit('thread/tokenUsage/updated',{...ids,
          tokenUsage:{total:{totalTokens:250},last:{totalTokens:100},modelContextWindow:500}});
        if(['multiple','duplicate','conflict'].includes(threadId)){
          for(const item of finals(threadId))emit('item/completed',{...ids,item});
        }
        const finish=()=>{
          const item={id:'message',type:'agentMessage',phase:null,text:threadId};
          emit('item/completed',{...ids,item});
          emit('item/completed',{...ids,item});
          emit('turn/completed',{threadId,turn});
          send({id,result:{turn}});
        };
        if(threadId==='one')pending.push(finish);
        else {finish();pending.pop()?.();}
      }
    }
  `]);
  const api=new Client(child);
  t.after(()=>api.close());
  return api;
}

test('Handshake, concurrent turns, early events, duplicate items, failures and interruption',async t=>{
  await assert.rejects(simulator(t,true).initialize(),/Handshake rejected/);
  const api=await simulator(t).initialize();
  const loggedIn=new Promise(resolve=>api.on('account/login/completed',resolve));
  await api.request('account/login/start',{type:'chatgptDeviceCode'});
  assert.deepEqual(await loggedIn,{loginId:'login',success:true});
  const controller=new AbortController();
  const send=(threadId:string,onTurn=()=>{})=>api.execute({threadId,prompt:'',model:'test',effort:'low',
    attemptId:crypto.randomUUID(),onTurn},controller.signal);
  const one=send('one');
  await assert.rejects(send('one'),/inProgress/);
  const results=await Promise.all([one,send('two')]);
  assert.deepEqual(results.map(r=>r.text),['one','two']);
  assert.deepEqual(results.map(r=>r.retryCount),[1,1]);
  assert.deepEqual(results.map(r=>r.contextRemaining),[400,0]);
  await assert.rejects(send('failed'),e=>e instanceof TurnError&&e.code==='rateLimitExceeded'&&
    e.failedTurnId==='turn-failed'&&e.usage?.totalTokens===32);
  const interrupted=new Promise(resolve=>api.on('interrupted',resolve));
  await assert.rejects(send('waiting',()=>controller.abort()),{name:'AbortError'});
  assert.deepEqual(await interrupted,{threadId:'waiting',turnId:'turn-waiting'});
});

test('stream and recovery select the same structurally valid final, fold equivalent answers and reject conflicts',async t=>{
  const api=await simulator(t).initialize();
  const {decode}=outputContract('factor');
  for(const threadId of ['multiple','duplicate','conflict']){
    const attemptId=crypto.randomUUID(),errors:TurnError[]=[];
    const result=await api.execute({threadId,attemptId,prompt:'',model:'test',effort:'low',decode,
      onTurn(){},onRetry:error=>errors.push(error)},new AbortController().signal);
    assert.match(errors[0].message,/429/);
    const restored=await api.reconcile(threadId,attemptId,result.turnId,decode);
    assert.equal(result.text,restored!.text);
    assert.equal(result.replyKind,restored!.replyKind);
    if(threadId==='conflict'){
      assert.equal(result.replyKind,'conflict');
      assert.equal(result.text,'');
    }else assert.equal(JSON.parse(decode(result.text)).source,'no field');
  }
});

test('recovery distinguishes a missing acknowledged turn from an interruption',async t=>{
  const api=await simulator(t).initialize();
  await assert.rejects(api.reconcile('one','attempt','turn-later'),e=>e instanceof Error&&!(e instanceof TurnError));
  assert.equal(await api.reconcile('one','attempt'),null);
  assert.equal(await api.reconcile('interrupted','attempt','turn-interrupted'),null);
});

test('Malformed messages and child exit reject all pending requests',async t=>{
  for(const method of ['malformed','exit']){
    const api=await simulator(t).initialize();
    await Promise.all([assert.rejects(api.request('waiting')),assert.rejects(api.request(method))]);
    assert.ok(api.closed);
  }
});

test('only progress on the active turn extends its idle timeout',async t=>{
  const api=await simulator(t).initialize();
  t.mock.timers.enable({apis:['setTimeout','Date']});
  const started=Promise.withResolvers<void>();
  let settled=false;
  const result=api.execute({threadId:'waiting',prompt:'',model:'test',effort:'low',
    attemptId:crypto.randomUUID(),onTurn(){started.resolve();}},new AbortController().signal);
  result.then(()=>{settled=true;},()=>{settled=true;});
  await started.promise;
  await new Promise(resolve=>setImmediate(resolve));
  t.mock.timers.tick(14*60_000);
  api['notify']('item/agentMessage/delta',{threadId:'waiting',turnId:'turn-waiting',delta:'progress'});
  await Promise.resolve();
  t.mock.timers.tick(14*60_000);
  api['notify']('item/agentMessage/delta',{threadId:'waiting',turnId:'old',delta:'stale'});
  await Promise.resolve();
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(settled,false);
  const expired=assert.rejects(result,{name:'TimeoutError'});
  t.mock.timers.tick(60_000);
  await expired;
  t.mock.timers.reset();
});
