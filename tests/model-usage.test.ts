import test from 'node:test';
import assert from 'node:assert/strict';
import cluster from 'node:cluster';
import {execFile,spawn} from 'node:child_process';
import {once} from 'node:events';
import {existsSync} from 'node:fs';
import {mkdtemp,rm,writeFile} from 'node:fs/promises';
import {get,type IncomingMessage} from 'node:http';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createInterface} from 'node:readline';
import {json} from 'node:stream/consumers';
import {setTimeout as delay} from 'node:timers/promises';
import {fileURLToPath} from 'node:url';
import {promisify} from 'node:util';
import {Store} from '../src/store.ts';
import {reserveCall,beginDispatch,accept,runUsage,dispatchPrompt} from '../src/model-log.ts';
import {settingsStore} from '../src/settings.ts';

async function withServer(cwd:string,check:(port:number)=>Promise<void>){
  // A cluster worker reports its actual listening port even when configured to use port zero.
  // Only the catalog and account are simulated. No external model requests or credentials.
  const preload=`
    import {Client} from '${new URL('../src/codex/client.ts',import.meta.url)}';
    const request=Client.prototype.request;
    Client.prototype.request=async function(method,params){
      if(method==='initialize')return request.call(this,method,params);
      if(method==='account/read')return {account:{type:'apiKey'}};
      if(method==='model/list')return {nextCursor:null,data:['standard','limited'].map((model,i)=>({
        model,displayName:model,defaultReasoningEffort:'medium',
        supportedReasoningEfforts:(i?['medium']:['medium','high']).map(reasoningEffort=>({reasoningEffort})),
        serviceTiers:i?[]:[{id:'priority'}],defaultServiceTier:null
      }))};
      throw Error('Unexpected '+method);
    };`;
  cluster.setupPrimary({exec:fileURLToPath(new URL('../src/server.ts',import.meta.url)),cwd,
    execArgv:['--import','data:text/javascript,'+encodeURIComponent(preload)]});
  const worker=cluster.fork(),exited=once(worker,'exit');
  try{
    const [address]=await Promise.race([once(worker,'listening',{signal:AbortSignal.timeout(15_000)}),
      exited.then(()=>{throw Error('Server exited before listening');})]);
    await check(address.port);
  }finally{
    worker.process.kill('SIGTERM');
    await exited;
  }
}

async function readUsage(port:number,host='localhost'){
  const res=await new Promise<IncomingMessage>((resolve,reject)=>{
    get({hostname:'127.0.0.1',port,path:'/api/settings/model/usage',headers:{host}},resolve).on('error',reject);
  });
  return {status:res.statusCode,body:await json(res)};
}

function usage(units:number){
  return {inputTokens:8*units,outputTokens:4*units,cachedInputTokens:2*units,cacheWriteInputTokens:units,
    reasoningOutputTokens:units,totalTokens:12*units};
}

test('revisions reuse only unchanged instructions on the accepted role thread',async()=>{
  const store=new Store(':memory:');
  try{
    await store.commit(tx=>{
      const model={connection:'chatgpt',model:'shared-model',effort:'medium',serviceTier:null} as const;
      const base={ownerType:'run',ownerId:'run',taskId:'task',requestKey:'draft',sessionKey:'task:coder',
        purpose:'coder',tools:[],instructions:'Coder',model,prompt:'Use the agreed formula.\nResearch inputs\nold'} as const;
      const first={...base,tools:[]};
      const call=reserveCall(tx,first),attempt=beginDispatch(tx,call.id,'thread',0,Date.now());
      accept(tx,call.id,first.sessionKey,attempt,{turnId:'turn',text:'accepted',usage:usage(1),retryCount:0});
      const next={...first,requestKey:'revision',prompt:'Use the agreed formula.\nFix the issue.\nResearch inputs\nnew formula and inputs'};
      const short=dispatchPrompt(tx,next,'thread');
      assert.match(short,/Fix the issue.\nResearch inputs\nnew formula and inputs$/);
      assert.doesNotMatch(short,/Use the agreed formula/);
      for(const change of [{model:{...model,effort:'high'}},{instructions:'different'},{sessionKey:'other'},
        {ownerId:'other'},{tools:['search']},{prompt:'Different instructions.\nResearch inputs\nnew'}]){
        const changed={...next,...change};
        assert.equal(dispatchPrompt(tx,changed,'thread'),changed.prompt);
      }
      assert.equal(dispatchPrompt(tx,next,'fork'),next.prompt);
      const fix={...first,requestKey:'draft:format:1',prompt:first.prompt+'\nCorrect the format.'};
      assert.equal(dispatchPrompt(tx,fix,'thread'),'Correct the format.');
      assert.equal(dispatchPrompt(tx,{...fix,requestKey:'draft:format:2'},'thread'),fix.prompt);
    });
  }finally{await store.close();}
});

test('a run admitted with four explicit profiles keeps its choices on a repeated request',async t=>{
  const cwd=await mkdtemp(join(tmpdir(),'az-run-profiles-'));
  t.after(()=>rm(cwd,{recursive:true,force:true}));
  const store=settingsStore(join(cwd,'state'));
  const lead={connection:'api-key',model:'standard',effort:'high',serviceTier:'priority'} as const;
  const profiles={lead,research:{...lead,effort:'medium'},coder:{...lead,effort:'medium',serviceTier:null},reviewer:{...lead,serviceTier:null}} as const;
  await store.edit(s=>{
    s.data.port=0;s.review.enabled=false;s.nautilus.python='/bin/false';
    s.model={references:{'api-key':'test-account'},profiles};
  });
  const id='00000000-0000-4000-a000-000000000036';
  const request={method:'POST',headers:{'Content-Type':'application/json'},
    body:JSON.stringify({id,preset:'minute',start:'2026-10-01',end:'2026-10-02',horizon:5,seed:1,maxCandidates:2,maxModelCalls:10})};
  await withServer(cwd,async port=>{
    assert.equal((await fetch('http://127.0.0.1:'+port+'/api/runs',request)).status,202);
  });
  await withServer(cwd,async port=>{
    const url='http://127.0.0.1:'+port+'/api/runs';
    const single={...JSON.parse(request.body),id:id.slice(0,-1)+'7',model:'standard',connection:'api-key',singleModel:true,effort:'medium'};
    assert.equal((await fetch(url,{...request,body:JSON.stringify(single)})).status,202);
    const run=await (await fetch(url+'/'+single.id)).json();
    for(const profile of Object.values(run.profiles))assert.equal(profile.effort,'medium');
  });
  await store.edit(s=>{s.model={};});
  await withServer(cwd,async port=>{
    const url='http://127.0.0.1:'+port+'/api/runs';
    assert.equal((await fetch(url,request)).status,202);
    const run=await (await fetch(url+'/'+id)).json();
    assert.equal(run.model,lead.model);
    const recorded=Object.fromEntries(Object.entries(profiles).map(([role,value])=>[role,{...value,authRef:'test-account'}]));
    assert.deepEqual(run.profiles,recorded);
    assert.deepEqual((await (await fetch(url+'/'+id+'/export')).json()).profiles,recorded);
  });
});

test('model settings report persisted per-connection usage across turns to authorized clients',async t=>{
  const cwd=await mkdtemp(join(tmpdir(),'az-model-usage-'));
  t.after(()=>rm(cwd,{recursive:true,force:true}));
  const dir=join(cwd,'state');
  await settingsStore(dir).edit(settings=>{
    settings.data.port=0;
    settings.review.enabled=false;
  });
  await withServer(cwd,async port=>{
    const url='http://127.0.0.1:'+port+'/api';
    assert.deepEqual(await readUsage(port),{status:200,body:{models:{}}});
    assert.deepEqual(await (await fetch(url+'/models')).json(),{models:[]});
    const runtime=await (await fetch(url+'/runtime')).json();
    assert.deepEqual(runtime.connections,{'api-key':false,chatgpt:false});
    assert.equal(runtime.engine,'codex');
    for(const payload of [{action:'connect-api-key',key:'short'},{action:'clear-profile',profile:'unknown'}]){
      const response=await fetch(url+'/settings/model',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(payload)});
      assert.equal(response.status,400);
      assert.deepEqual(await response.json(),{code:payload.key?'MODEL_KEY_INVALID':'BAD_REQUEST'});
    }
  });

  const db=new Store(join(dir,'alpha.sqlite'));
  try{
    await db.commit(tx=>{
      for(const units of [1,2,4]){
        const connection=units===4?'chatgpt':'api-key',key=String(units);
        const model={connection,model:'shared-model',effort:'medium',serviceTier:null};
        const call=reserveCall(tx,{taskId:key,ownerType:'run',ownerId:key,requestKey:key,sessionKey:key,purpose:'lead',
          model,instructions:'private',prompt:'private',tools:[]});
        const attempt=beginDispatch(tx,call.id,key,0,Date.now());
        accept(tx,call.id,key,attempt,{turnId:key,text:'private',usage:usage(units),retryCount:0});
        const report=runUsage(tx,key);
        assert.equal(report.weightedHitRate,.25);
        assert.equal(report.reasoningOutputTokens,units);
        assert.equal(report.uncachedInputTokens,6*units);
        assert.equal(report.byRoleAndTurn[connection+"/shared-model/lead/first"].attempts,1);
      }
    });
  }finally{await db.close();}

  await withServer(cwd,async port=>{
    assert.deepEqual(await readUsage(port,'remote.example'),{status:403,body:{code:'SETTINGS_ACCESS'}});
    assert.deepEqual(await readUsage(port),{status:200,body:{models:{
      'api-key/shared-model':{...usage(3),incomplete:false},'chatgpt/shared-model':{...usage(4),incomplete:false},
    }}});
  });
});

const chrome=['/usr/bin/google-chrome-stable','/usr/bin/google-chrome','/usr/bin/chromium'].find(existsSync);

async function withModelPage(cwd:string,url:string,check:(evaluate:(expression:string)=>Promise<any>)=>Promise<void>){
  const signal=AbortSignal.timeout(30_000);
  const browser=spawn(chrome!,['--headless','--disable-background-networking','--remote-debugging-port=0',
    '--user-data-dir='+join(cwd,'browser'),'about:blank'],{stdio:['ignore','ignore','pipe']});
  const exited=once(browser,'exit');
  let socket:WebSocket|undefined;
  try{
    let address;
    for await(const line of createInterface({input:browser.stderr,signal})){
      address=line.match(/DevTools listening on ws:\/\/([^/]+)/)?.[1];
      if(address)break;
    }
    assert.ok(address,'Chrome started its local debugging listener');
    const tab=await (await fetch('http://'+address+'/json/new?'+encodeURIComponent(url),{method:'PUT',signal})).json();
    socket=new WebSocket(tab.webSocketDebuggerUrl);
    await once(socket,'open',{signal});
    let id=0;
    const evaluate=async(expression:string)=>{
      const reply=once(socket!,'message',{signal});
      socket!.send(JSON.stringify({id:++id,method:'Runtime.evaluate',params:{expression,returnByValue:true}}));
      const {result,error}=JSON.parse((await reply)[0].data);
      assert.ok(!error&&!result.exceptionDetails,JSON.stringify(error??result.exceptionDetails));
      return result.result.value;
    };
    while(!await evaluate('document.querySelector("#modelDefaultsForm [name=model]")?.options.length'))
      await delay(25,undefined,{signal});
    await check(evaluate);
  }finally{
    socket?.close();
    browser.kill();await exited;
  }
}

test('research model choices round trip between the settings page and CLI', {skip:!chrome&&'Chrome is unavailable'},async t=>{
  const cwd=await mkdtemp(join(tmpdir(),'az-profile-settings-'));
  t.after(()=>rm(cwd,{recursive:true,force:true,maxRetries:3}));
  const defaults={connection:'api-key',model:'standard',effort:'medium',serviceTier:null} as const;
  await settingsStore(join(cwd,'state')).edit(s=>{
    s.data.port=0;s.review.enabled=false;s.model.defaults=defaults;
    s.model.references={'api-key':'test-account'};
  });
  await withServer(cwd,async port=>{
    const url='http://127.0.0.1:'+port, file=join(cwd,'choice.json');
    const cli=async(patch?:object)=>{
      if(patch)await writeFile(file,JSON.stringify({action:'set-profile',...patch}));
      const args=patch?['set','--section','model','--file',file]:['get'];
      const result=await promisify(execFile)(process.execPath,[
        fileURLToPath(new URL('../cli/alphazonai.mjs',import.meta.url)),'settings',...args,'--url',url]);
      return JSON.parse(result.stdout).data.model;
    };
    const {models,profiles}=await cli();
    assert.deepEqual(profiles,{});
    const fast=models.find(m=>m.connection==='api-key'&&m.serviceTiers.includes('priority')&&m.efforts.includes('high'));
    const limited=models.find(m=>m.connection==='api-key'&&!m.serviceTiers.includes('priority')&&m.efforts.length===1);
    assert.ok(fast&&limited,'the model catalog has choices with different capabilities');
    const lead={connection:fast.connection,model:fast.id,effort:'high',serviceTier:'priority'};
    const coder={connection:limited.connection,model:limited.id,effort:limited.efforts[0],serviceTier:null};
    await cli({profile:'lead',...lead});
    await assert.rejects(cli({profile:'coder',...coder,effort:'invalid'}),/EFFORT_UNSUPPORTED/);
    await withModelPage(cwd,url+'/#settings/model',async evaluate=>{
      await evaluate(`globalThis.form=document.getElementById('modelDefaultsForm'); globalThis.f=form.elements;
        globalThis.choose=(field,value)=>{ f[field].value=value; f[field].dispatchEvent(new Event('change')); };`);
      const values='[f.inherit.checked,f.model.value,f.effort.value,f.serviceTier.value]';
      await evaluate("choose('profile','lead')");
      assert.deepEqual(await evaluate(values),[false,fast.connection+':'+fast.id,'high','priority']);
      for(const profile of ['research','coder','reviewer']){
        await evaluate(`choose('profile',${JSON.stringify(profile)})`);
        assert.deepEqual(await evaluate(values),[true,'api-key:standard','medium','']);
      }
      await evaluate(`choose('profile','coder'); f.inherit.click(); choose('model',${JSON.stringify(limited.connection+':'+limited.id)})`);
      assert.deepEqual(await evaluate('[...f.effort.options].map(o=>o.value)'),limited.efforts);
      assert.deepEqual(await evaluate('[...f.serviceTier.options].map(o=>o.value)'),['',...limited.serviceTiers]);
      const submit=async()=>{
        await evaluate('form.requestSubmit()');
        const signal=AbortSignal.timeout(5_000);
        while(await evaluate('document.getElementById("settings-model").inert'))await delay(25,undefined,{signal});
        return evaluate('document.getElementById("settingsFeedback").dataset.i');
      };
      await evaluate("f.serviceTier.add(new Option('Stale serviceTier','priority')); f.serviceTier.value='priority'");
      assert.equal(await submit(),'SERVICE_TIER_UNSUPPORTED');
      assert.deepEqual((await cli()).profiles,{lead});
      await evaluate("f.serviceTier.value=''");
      await submit();
      assert.deepEqual((await cli()).profiles,{lead,coder});
      await evaluate("choose('profile','coder'); f.inherit.click()");
      await submit();
      const saved=await cli();
      assert.deepEqual(saved.profiles,{lead});assert.deepEqual(saved.defaults,defaults);
    });
  });
});

test('call lists and details use the owner token and omit request and response bodies',async t=>{
  const cwd=await mkdtemp(join(tmpdir(),'az-call-access-'));
  t.after(()=>rm(cwd,{recursive:true,force:true}));
  const dir=join(cwd,'state');
  await settingsStore(dir).edit(s=>{
    s.data.port=0;s.data.agentToken='research';s.nautilus.strategyToken='strategy';
  });
  const db=new Store(join(dir,'alpha.sqlite'));
  const ids=await db.commit(tx=>['run','review','strategy'].map(ownerType=>reserveCall(tx,{
    ownerType,ownerId:'owner',taskId:'task',requestKey:'key',sessionKey:'session',purpose:'lead',
    model:{connection:'chatgpt',model:'model',effort:'medium',serviceTier:null},tools:[],
    instructions:'private',prompt:'private',
  }).id));
  await db.close();
  await withServer(cwd,async port=>{
    const base='http://127.0.0.1:'+port+'/api/';
    const calls=(token:string,path='')=>fetch(base+'model-calls'+path,{headers:{authorization:'Bearer '+token}});
    assert.equal((await calls('other')).status,401);
    const list=await (await calls('research')).json();
    assert.deepEqual(list.calls.map(c=>c.id),[ids[0]]);
    assert.equal((await (await calls('strategy')).json()).calls.length,2);
    assert.equal((await calls('research','/'+ids[1])).status,401);
    assert.equal((await calls('strategy','/'+ids[0])).status,401);
    const detail=await (await calls('strategy','/'+ids[1])).json();
    assert.equal(detail.ownerType,'review');
    assert.ok(!JSON.stringify(detail).includes('private'));
    assert.equal((await (await fetch(base+'runtime')).json()).engine,'codex');
  });
});
