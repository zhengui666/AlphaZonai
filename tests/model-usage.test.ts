import test from 'node:test';
import assert from 'node:assert/strict';
import cluster from 'node:cluster';
import {once} from 'node:events';
import {mkdtemp,rm,writeFile} from 'node:fs/promises';
import {get,createServer,type IncomingMessage} from 'node:http';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {json} from 'node:stream/consumers';
import {fileURLToPath} from 'node:url';
import {Store} from '../src/store.ts';
import {reserveCall,beginDispatch,accept,studyUsage} from '../src/model-log.ts';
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
    const translate=(language:string,texts:string[])=>fetch(url+'/translate',{method:'POST',
      headers:{'Content-Type':'application/json'},body:JSON.stringify({language,texts})});
    assert.deepEqual(await (await translate('zh-CN',['无需翻译'])).json(),{texts:['无需翻译']});
    assert.deepEqual(await (await translate('en',['请翻译'])).json(),{code:'MODEL_REQUIRED'});
    assert.equal((await translate('other',['Hello'])).status,400);
    assert.equal((await translate('en',['x'.repeat(16001)])).status,400);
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
        const call=reserveCall(tx,{taskId:key,ownerType:'study',ownerId:key,requestKey:key,sessionKey:key,purpose:'factor',
          model,instructions:'private',prompt:'private',tools:[]});
        const attempt=beginDispatch(tx,call.id,key,0,Date.now());
        const [pending]=studyUsage(tx,key);
        assert.equal(pending.recorded,0);
        assert.equal(pending.measuredInputTokens,0);
        accept(tx,call.id,key,attempt,{turnId:key,text:'private',usage:usage(units),retryCount:0});
        const [row]=studyUsage(tx,key);
        assert.equal(row.totalTokens,usage(units).totalTokens);
        assert.equal(row.inputTokens,usage(units).inputTokens);
        assert.equal(row.outputTokens,usage(units).outputTokens);
        assert.equal(row.cachedInputTokens,usage(units).cachedInputTokens);
        assert.equal(row.measuredInputTokens,usage(units).inputTokens);
        assert.equal(row.hits,1);
        assert.equal(row.attempts,1);
        assert.equal(row.recorded,1);
      }
    });
  }finally{await db.close();}

  await withServer(cwd,async port=>{
    assert.deepEqual(await readUsage(port,'remote.example'),{status:403,body:{code:'SETTINGS_ACCESS'}});
    assert.deepEqual(await readUsage(port),{status:200,body:{models:{
      'api-key/shared-model':{...usage(3),incomplete:false,recorded:2,pending:0,missing:0},'chatgpt/shared-model':{...usage(4),incomplete:false,recorded:1,pending:0,missing:0},
    }}});
  });
});

test('call lists and details use the owner token and omit request and response bodies',async t=>{
  const cwd=await mkdtemp(join(tmpdir(),'az-call-access-'));
  t.after(()=>rm(cwd,{recursive:true,force:true}));
  const dir=join(cwd,'state');
  await settingsStore(dir).edit(s=>{
    s.data.port=0;s.nautilus.strategyToken='strategy';
  });
  const db=new Store(join(dir,'alpha.sqlite'));
  const ids=await db.commit(tx=>['study','review'].map(ownerType=>reserveCall(tx,{
    ownerType,ownerId:'owner',taskId:'task',requestKey:'key',sessionKey:'session',purpose:'factor',
    model:{connection:'chatgpt',model:'model',effort:'medium',serviceTier:null},tools:[],
    instructions:'private',prompt:'private',
  }).id));
  await db.close();
  await withServer(cwd,async port=>{
    const base='http://127.0.0.1:'+port+'/api/';
    const calls=(token:string,path='')=>fetch(base+'model-calls'+path,{headers:{authorization:'Bearer '+token}});
    assert.equal((await calls('other')).status,401);
    assert.equal((await (await calls('strategy')).json()).calls.length,2);
    assert.equal((await calls('research','/'+ids[1])).status,401);
    const detail=await (await calls('strategy','/'+ids[1])).json();
    assert.equal(detail.ownerType,'review');
    assert.ok(!JSON.stringify(detail).includes('private'));
    assert.equal((await (await fetch(base+'runtime')).json()).engine,'codex');
  });
});

test('settings HTTP flow configures two compatible providers and translates through real loopback fallback',async t=>{
  const cwd=await mkdtemp(join(tmpdir(),'az-provider-http-'));
  t.after(()=>rm(cwd,{recursive:true,force:true}));
  await settingsStore(join(cwd,'state')).edit(s=>{s.data.port=0;});
  const calls=[];
  const upstream=createServer(async(req,res)=>{
    const body=await json(req);
    calls.push({url:req.url,auth:req.headers.authorization,body});
    res.setHeader('Content-Type','application/json');
    if(req.url?.startsWith('/first/')){
      res.writeHead(429).end(JSON.stringify({error:{code:'insufficient_quota'}}));return;
    }
    if(req.url?.startsWith('/unknown/')){
      res.writeHead(200,{'Content-Type':'text/event-stream'});
      res.write('data: {"type":"response.output_text.delta","delta":"partial"}\n\n');
      setTimeout(()=>res.destroy(),10);
      return;
    }
    if(req.url?.startsWith('/limited/')){
      res.writeHead(429,{'Retry-After':'120'}).end(JSON.stringify({error:{code:'rate_limit_exceeded'}}));return;
    }
    res.end(JSON.stringify({status:'completed',output_text:JSON.stringify({texts:['Hello']}),
      usage:{input_tokens:3,output_tokens:2,total_tokens:5}}));
  });
  upstream.listen(0,'127.0.0.1');
  await once(upstream,'listening');
  t.after(()=>upstream.close());
  const url='http://127.0.0.1:'+upstream.address().port;
  await withServer(cwd,async port=>{
    const base='http://127.0.0.1:'+port+'/api';
    const save=async data=>{
      const response=await fetch(base+'/settings/model',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(data)});
      assert.equal(response.status,200,JSON.stringify(await response.clone().json()));
      return response.json();
    };
    for(const id of ['first','second']){
      const view=await save({action:'save-provider',id,name:id,baseUrl:url+'/'+id+'/v1',apiKey:'fixture-'+id,
        protocol:'responses',models:['shared'],structuredOutput:'prompt'});
      assert.doesNotMatch(JSON.stringify(view),/fixture-/);
      assert.equal(view.model.routing.enabled,false);
    }
    await save({action:'set-default',connection:'provider:first',model:'shared',effort:'none',serviceTier:null});
    await save({action:'set-routing',enabled:true,order:['provider:first','provider:second'],fiveHourThreshold:95,weeklyThreshold:98});
    const translated=await fetch(base+'/translate',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({language:'en',texts:['你好']})});
    assert.equal(translated.status,200);
    assert.deepEqual(await translated.json(),{texts:['Hello']});
    assert.deepEqual(calls.map(c=>[c.url,c.auth]),[['/first/v1/responses','Bearer fixture-first'],['/second/v1/responses','Bearer fixture-second']]);
    assert.equal(calls[0].body.input,calls[1].body.input);
    assert.equal(calls[0].body.model,'shared');
    const tally=await readUsage(port);
    assert.equal(tally.body.models['provider:first/shared'].missing,1);
    assert.equal(tally.body.models['provider:second/shared'].totalTokens,5);
    assert.equal(tally.body.models['provider:second/shared'].incomplete,true);
    for(const id of ['unknown','unused','limited']){
      await save({action:'save-provider',id,name:id,baseUrl:url+'/'+id+'/v1',apiKey:'fixture-'+id,
        protocol:'responses',models:['shared'],structuredOutput:'prompt'});
    }
    await save({action:'set-routing',enabled:true,order:['provider:unknown','provider:unused'],fiveHourThreshold:95,weeklyThreshold:98});
    const uncertain=await fetch(base+'/translate',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({language:'en',texts:['新请求']})});
    assert.equal(uncertain.status,502);
    assert.equal((await uncertain.json()).code,'MODEL_OUTCOME_UNKNOWN');
    assert.deepEqual(calls.slice(2).map(c=>c.url),['/unknown/v1/responses']);
    await save({action:'set-routing',enabled:true,order:['provider:limited','provider:second'],fiveHourThreshold:95,weeklyThreshold:98});
    const limited=await fetch(base+'/translate',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({language:'en',texts:['又一个请求']})});
    assert.equal(limited.status,200);
    assert.deepEqual(calls.slice(3).map(c=>c.url),['/limited/v1/responses','/second/v1/responses']);
  });
});
