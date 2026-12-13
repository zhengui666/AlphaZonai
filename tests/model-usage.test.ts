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
import {BACKGROUND_CONTEXT as ctx} from '@earendil-works/chord/context';
import {createSession,UsageDoc} from '@earendil-works/pi-durable';
import {openNodeSqliteStorage} from '@earendil-works/pi-durable/storage/sqlite/node';
import {settingsStore} from '../src/settings.ts';

async function withServer(cwd:string,check:(port:number)=>Promise<void>){
  // A cluster worker reports its actual listening port even when configured to use port zero.
  cluster.setupPrimary({exec:fileURLToPath(new URL('../src/server.ts',import.meta.url)),cwd,execArgv:[]});
  const worker=cluster.fork(),exited=once(worker,'exit');
  try{
    const [address]=await once(worker,'listening',{signal:AbortSignal.timeout(15_000)});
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
  return {input:8*units,output:4*units,cacheRead:2*units,cacheWrite:units,reasoning:units,totalTokens:15*units,
    cost:{input:units/8,output:units/4,cacheRead:units/16,cacheWrite:units/16,total:units/2}};
}

test('static assets revalidate cached content while API responses stay fresh',async t=>{
  const cwd=await mkdtemp(join(tmpdir(),'az-static-cache-'));
  t.after(()=>rm(cwd,{recursive:true,force:true}));
  await settingsStore(join(cwd,'state')).edit(s=>{s.data.port=0;s.review.enabled=false;});
  await withServer(cwd,async port=>{
    const base='http://127.0.0.1:'+port;
    for(const path of ['/','/assets/app.js']){
      const first=await fetch(base+path);
      assert.equal(first.status,200);
      const etag=first.headers.get('etag'),content=await first.text();
      assert.ok(etag&&content);
      for(const tag of [etag,'"old", W/'+etag,'*']){
        const hit=await fetch(base+path,{headers:{'If-None-Match':tag}});
        assert.equal(hit.status,304);
        assert.equal(await hit.text(),'');
        assert.equal(hit.headers.get('etag'),etag);
        assert.equal(hit.headers.get('cache-control'),'private, no-cache');
        assert.equal(hit.headers.get('content-security-policy'),first.headers.get('content-security-policy'));
      }
      const changed=await fetch(base+path,{headers:{'If-None-Match':'"old"'}});
      assert.equal(changed.status,200);
      assert.equal(await changed.text(),content);
    }
    const api=await fetch(base+'/api/runs',{headers:{'If-None-Match':'*'}});
    assert.equal(api.status,200);
    assert.equal(api.headers.get('cache-control'),'no-store');
  });
});

test('a run admitted with four explicit profiles keeps its choices on a repeated request',async t=>{
  const cwd=await mkdtemp(join(tmpdir(),'az-run-profiles-'));
  t.after(()=>rm(cwd,{recursive:true,force:true}));
  const store=settingsStore(join(cwd,'state'));
  const lead={provider:'openai',model:'gpt-6.2-sol',thinking:'high',speed:'priority'} as const;
  const profiles={lead,research:{...lead,thinking:'medium'},coder:{...lead,speed:'ultrafast'},reviewer:{...lead,speed:null}} as const;
  await store.edit(s=>{
    s.data.port=0;s.review.enabled=false;s.nautilus.python='/bin/false';
    s.model={openai:{type:'api_key',key:'offline-api-key'},profiles};
  });
  const id='00000000-0000-4000-a000-000000000036';
  const request={method:'POST',headers:{'Content-Type':'application/json'},
    body:JSON.stringify({id,preset:'minute',start:'2026-10-01',end:'2026-10-02',horizon:5,seed:1})};
  await withServer(cwd,async port=>{
    assert.equal((await fetch('http://127.0.0.1:'+port+'/api/runs',request)).status,202);
  });
  await store.edit(s=>{s.model={};});
  await withServer(cwd,async port=>{
    const url='http://127.0.0.1:'+port+'/api/runs';
    assert.equal((await fetch(url,request)).status,202);
    const run=await (await fetch(url+'/'+id)).json();
    assert.equal(run.model,lead.model);
    assert.deepEqual(run.profiles,profiles);
    assert.deepEqual((await (await fetch(url+'/'+id+'/export')).json()).profiles,profiles);
  });
});

test('model settings report persisted per-provider usage across conversations to authorized clients',async t=>{
  const cwd=await mkdtemp(join(tmpdir(),'az-model-usage-'));
  t.after(()=>rm(cwd,{recursive:true,force:true}));
  const dir=join(cwd,'state');
  await settingsStore(dir).edit(settings=>{
    settings.data.port=0;
    settings.review.enabled=false;
  });
  await withServer(cwd,async port=>{
    assert.deepEqual(await readUsage(port),{status:200,body:{models:{}}});
  });

  const session=createSession(await openNodeSqliteStorage(join(dir,'pi.sqlite')));
  try{
    await session.commit(async tx=>{
      for(const units of [1,2]){
        const conversation=await tx.createConversation({ownership:{kind:'ownerless'}});
        const ledger=await tx.doc(UsageDoc,conversation.id);
        ledger.models['openai/shared-model']=usage(units);
        if(units===2){
          ledger.models['openai-codex/shared-model']=usage(4);
          ledger.tools['private-tool']=usage(8);
        }
      }
    },ctx);
  }finally{await session.close(ctx);}

  await withServer(cwd,async port=>{
    assert.deepEqual(await readUsage(port,'remote.example'),{status:403,body:{error:'SETTINGS_ACCESS'}});
    assert.deepEqual(await readUsage(port),{status:200,body:{models:{
      'openai/shared-model':usage(3),'openai-codex/shared-model':usage(4),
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
  const defaults={provider:'openai',model:'gpt-5.4',thinking:'medium',speed:'default'} as const;
  await settingsStore(join(cwd,'state')).edit(s=>{
    s.data.port=0;s.review.enabled=false;s.model.defaults=defaults;
    s.model.openai={type:'api_key',key:'offline-api-key'};
    s.model['openai-codex']={type:'oauth',access:'offline-access',refresh:'offline-refresh',expires:Date.now()+3_600_000};
  });
  await withServer(cwd,async port=>{
    const url='http://127.0.0.1:'+port, file=join(cwd,'choice.json');
    const cli=async(patch?:object)=>{
      if(patch)await writeFile(file,JSON.stringify({action:'profile',...patch}));
      const args=patch?['set','--section','model','--file',file]:['get'];
      const result=await promisify(execFile)(process.execPath,[
        fileURLToPath(new URL('../cli/alphazonai.mjs',import.meta.url)),'settings',...args,'--url',url]);
      return JSON.parse(result.stdout).data.model;
    };
    const {models,profiles}=await cli();
    assert.deepEqual(profiles,{});
    const fast=models.find(m=>m.provider==='openai-codex'&&m.speed.includes('priority')&&m.thinking.includes('high'));
    const limited=models.find(m=>m.provider==='openai'&&!m.speed.includes('priority')&&m.thinking.length===1);
    assert.ok(fast&&limited,'the model catalog has choices with different capabilities');
    const lead={provider:fast.provider,model:fast.id,thinking:'high',speed:'priority'};
    const coder={provider:limited.provider,model:limited.id,thinking:limited.thinking[0],speed:null};
    await cli({profile:'lead',...lead});
    await assert.rejects(cli({profile:'coder',...coder,thinking:'invalid'}),/THINKING_UNSUPPORTED/);
    await withModelPage(cwd,url+'/#settings/model',async evaluate=>{
      await evaluate(`globalThis.form=document.getElementById('modelDefaultsForm'); globalThis.f=form.elements;
        globalThis.choose=(field,value)=>{ f[field].value=value; f[field].dispatchEvent(new Event('change')); };`);
      const values='[f.inherit.checked,f.model.value,f.thinking.value,f.speed.value]';
      await evaluate("choose('profile','lead')");
      assert.deepEqual(await evaluate(values),[false,fast.provider+':'+fast.id,'high','priority']);
      for(const profile of ['research','coder','reviewer']){
        await evaluate(`choose('profile',${JSON.stringify(profile)})`);
        assert.deepEqual(await evaluate(values),[true,'openai:gpt-5.4','medium','default']);
      }
      await evaluate(`choose('profile','coder'); f.inherit.click(); choose('model',${JSON.stringify(limited.provider+':'+limited.id)})`);
      assert.deepEqual(await evaluate('[...f.thinking.options].map(o=>o.value)'),limited.thinking);
      assert.deepEqual(await evaluate('[...f.speed.options].map(o=>o.value)'),['',...limited.speed]);
      const submit=async()=>{
        await evaluate('form.requestSubmit()');
        const signal=AbortSignal.timeout(5_000);
        while(await evaluate('document.getElementById("settings-model").inert'))await delay(25,undefined,{signal});
        return evaluate('document.getElementById("settingsFeedback").dataset.i');
      };
      await evaluate("f.speed.add(new Option('Stale speed','priority')); f.speed.value='priority'");
      assert.equal(await submit(),'SPEED_UNSUPPORTED');
      assert.deepEqual((await cli()).profiles,{lead});
      await evaluate("f.speed.value=''");
      await submit();
      assert.deepEqual((await cli()).profiles,{lead,coder});
      await evaluate("choose('profile','coder'); f.inherit.click()");
      await submit();
      const saved=await cli();
      assert.deepEqual(saved.profiles,{lead});assert.deepEqual(saved.defaults,defaults);
    });
  });
});
