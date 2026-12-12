import test from 'node:test';
import assert from 'node:assert/strict';
import {createServer,request} from 'node:http';
import type {IncomingHttpHeaders} from 'node:http';
import {mkdtemp,rm,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {createSession,MemoryStorage} from '@earendil-works/pi-durable';
import {BACKGROUND_CONTEXT as ctx} from '@earendil-works/chord/context';
import {pairedDiagnostics} from '../src/paired-diagnostics.ts';

test('protected loopback diagnostic opt-in, sanitization, and one claim across retries',async()=>{
  const dir=await mkdtemp(join(tmpdir(),'alpha-pair-gate-'));
  const secret='synthetic-auth-fake-'.repeat(2);
  const id='00000000-0000-4000-8000-000000000003', digest='a'.repeat(64);
  const root=createSession(new MemoryStorage());
  const tokenFile=join(dir,'token'), executable='/synthetic/python';
  await writeFile(tokenFile,secret,{mode:0o600});
  let count=0;
  const simulated=async()=>{
    count++;
    await delay(120);
    return {version:1,kind:'paired_diagnostic',id,invariants:{manifestSha256:digest,profileSha256:'sensitive-digest'},
      coverageAndBudgetAttested:false,status:'unresolved',arms:{
        candidate:{outcome:'completed_no_fills',iterations:2,orders:1,filledOrders:0,fillEvents:0,openPositions:0,
          flat:true,allOrdersTerminal:true,internal:'sensitive-count-detail'},
        control:{outcome:'unresolved_terminal',iterations:2,orders:1,filledOrders:1,fillEvents:1,openPositions:1,
          flat:false,allOrdersTerminal:true}},pnl:'sensitive-performance',source:'sensitive-source',path:'sensitive-path'};
  };
  let handler=await pairedDiagnostics(root,{});
  const server=createServer(async(req,res)=>{
    const url=new URL(req.url??'/','http://local');
    if(await handler(req,res,url))return;
    res.end(JSON.stringify({unhandled:true}));
  });
  await new Promise<void>(r=>server.listen(0,'127.0.0.1',r));
  const address=server.address();
  assert.ok(address&&typeof address!=='string');
  const origin='http://127.0.0.1:'+address.port;
  const route='/api/backtests?view=paired-diagnostics';
  const send=(opts:{method?:string;headers?:IncomingHttpHeaders;body?:string;path?:string}={})=>
    new Promise<{code:number;data:any;headers:IncomingHttpHeaders}>((resolve,reject)=>{
      const r=request({hostname:'127.0.0.1',port:address.port,path:opts.path??route,
        method:opts.method??'GET',headers:opts.headers},res=>{
        let body='';res.on('data',c=>body+=c);res.on('end',()=>resolve({code:res.statusCode!,data:JSON.parse(body),headers:res.headers}));
      });r.on('error',reject);r.end(opts.body);
    });
  const auth={Authorization:'Bearer '+secret};
  const form={...auth,Origin:origin,'Sec-Fetch-Site':'same-origin','Sec-Fetch-Mode':'cors','Content-Type':'application/json'};
  const cfg={ALPHA_PAIRED_DIAGNOSTICS:'1',ALPHA_PAIRED_ORIGIN:origin,ALPHA_PAIRED_TOKEN_FILE:tokenFile,
    ALPHA_PAIRED_PROFILE:'/synthetic/profile',ALPHA_PAIRED_PYTHON:executable,ALPHA_PAIRED_ID:id,ALPHA_PAIRED_MANIFEST_SHA256:digest};
  try{
    assert.equal((await send({headers:auth})).code,404);
    handler=await pairedDiagnostics(root,cfg,[secret]);
    assert.equal((await send({headers:auth})).code,404);
    handler=await pairedDiagnostics(root,cfg,[],simulated);
    assert.equal((await send()).code,401);
    assert.equal((await send({headers:{Authorization:'Bearer wrong'}})).code,401);
    assert.equal((await send({headers:{...auth,host:'remote.test'}})).code,403);
    assert.equal((await send({headers:{...auth,'x-forwarded-for':'127.0.0.1'}})).code,403);
    assert.equal((await send({headers:{...auth,Origin:'https://foreign.test'}})).code,403);
    assert.equal((await send({method:'POST',headers:{...form,Origin:'https://foreign.test'},body:JSON.stringify({id})})).code,403);
    assert.equal((await send({method:'POST',headers:{...form,'Sec-Fetch-Site':'cross-site'},body:JSON.stringify({id})})).code,403);
    assert.equal((await send({method:'POST',headers:auth,body:JSON.stringify({id})})).code,403);
    assert.equal((await send({method:'POST',headers:form,body:JSON.stringify({id,profile:'/untrusted'})})).code,400);
    assert.equal((await send({method:'POST',headers:form,body:JSON.stringify({id:'alternate'})})).code,400);
    assert.equal((await send({path:route+'&extra=1',headers:auth})).code,404);
    assert.deepEqual((await send({headers:auth})).data,{id,status:'not_started'});
    const post=()=>send({method:'POST',headers:form,body:JSON.stringify({id})});
    const pending=await Promise.all([post(),post(),post()]);
    assert.deepEqual(pending.map(x=>x.code),[202,202,202]);
    assert.equal(pending[0].data.status,'running');
    const active=handler;
    handler=await pairedDiagnostics(root,cfg,[],simulated);
    assert.deepEqual((await post()).data,{id,status:'unknown'});
    handler=active;
    let result=await send({headers:auth});
    for(let i=0;i<60&&result.code===202;i++){await delay(20);result=await send({headers:auth});}
    assert.equal(result.code,200);
    assert.equal(result.data.status,'unresolved');
    assert.equal(result.data.arms.candidate.outcome,'completed_no_fills');
    assert.equal(result.data.arms.control.openPositions,1);
    assert.equal(result.headers['cache-control'],'no-store');
    assert.equal(result.headers.vary,'Authorization');
    assert.equal(result.headers['access-control-allow-origin'],undefined);
    assert.doesNotMatch(JSON.stringify(result.data),/sensitive|manifest|pnl|source|path/);
    handler=await pairedDiagnostics(root,cfg,[],simulated);
    assert.deepEqual((await post()).data,result.data);
    assert.equal(count,1);
    for(const path of ['/api/backtests','/api/runs/id','/api/runs/id/export','/api/runs/id/strategies?download=id','/api/settings']){
      assert.deepEqual((await send({headers:auth,path})).data,{unhandled:true});
    }
    handler=await pairedDiagnostics(root,{...cfg,ALPHA_PAIRED_MANIFEST_SHA256:'b'.repeat(64)});
    assert.equal((await post()).code,409);
    const other=id.slice(0,-1)+'5';
    handler=await pairedDiagnostics(root,{...cfg,ALPHA_PAIRED_ID:other},[],
      async()=>({status:'timeout',stage:'control',internal:'secret'}));
    await send({method:'POST',headers:form,body:JSON.stringify({id:other})});
    assert.deepEqual((await send({headers:auth})).data,{id:other,status:'timeout',stage:'control'});
    assert.equal(count,1);
  }finally{
    await new Promise<void>((resolve,reject)=>server.close(e=>e?reject(e):resolve()));
    await root.close(ctx);
    await rm(dir,{recursive:true,force:true});
  }
});
