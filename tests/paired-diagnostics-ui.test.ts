import test from 'node:test';
import assert from 'node:assert/strict';
import {createServer} from 'node:http';
import {mountPairedDiagnostics} from '../web/portfolios.js';

function node(name:string,text?:string,cls?:string):any{
  return {name,textContent:text??'',className:cls,value:'',children:[],append(...items:any[]){this.children.push(...items);},
    replaceChildren(){this.children=[];},setAttribute(){},hidden:false};
}
function fixture(){
  const elements=Object.fromEntries(['token','lookup','start','clear','cancel','status','result'].map(k=>[k,node(k)]));
  return {elements,root:{...node('details'),open:true,querySelector:(s:string)=>elements[s.slice(13,-1)]}};
}
const ui={node,t:(s:string)=>s,number:String};
const secret='synthetic-ui-token-'.repeat(2),id='00000000-0000-4000-8000-000000000003';
const route='/api/portfolios?view=paired-diagnostics';

test('UI uses only the server-returned ID, memory-only bearer and explicit local controls',async()=>{
  const {elements:e,root}=fixture(),calls:any[]=[];
  const server=createServer(async(req,res)=>{
    const data=[];
    for await(const chunk of req)data.push(chunk);
    calls.push([req.method,req.url,req.headers.authorization,Buffer.concat(data).toString()]);
    res.setHeader('Content-Type','application/json');
    const arms={candidate:{outcome:'completed_no_fills',orders:0,filledOrders:0,fillEvents:0,openPositions:0},
      control:{outcome:'unresolved_terminal',orders:1,filledOrders:1,fillEvents:1,openPositions:1,debug:'do-not-render'}};
    const status=calls.length===1?'not_started':req.method==='POST'?'pending_or_interrupted':'unresolved';
    res.end(JSON.stringify({id,status,...(status==='unresolved'&&{arms}),internal:'do-not-render'}));
  });
  await new Promise<void>(r=>server.listen(0,'127.0.0.1',r));
  const a=server.address();assert.ok(a&&typeof a!=='string');
  const page=new URL('http://127.0.0.1:'+a.port);
  const mount=mountPairedDiagnostics(root,ui,page,(url:any,init:any)=>{
    assert.equal(url,route);
    assert.equal(init.credentials,'omit');assert.equal(init.mode,'same-origin');
    assert.equal(init.redirect,'error');assert.equal(init.cache,'no-store');
    return fetch(new URL(url,page),init);
  });
  try{
    assert.equal(calls.length,0);
    await e.start.onclick();
    assert.equal(calls.length,0);
    e.token.value=secret;e.token.oninput();await e.lookup.onclick();
    assert.equal(e.token.value,'');assert.equal(e.start.disabled,false);
    assert.deepEqual(calls[0],['GET',route,'Bearer '+secret,'']);
    await e.start.onclick();
    assert.deepEqual(calls[1],['POST',route,'Bearer '+secret,JSON.stringify({id})]);
    assert.equal(e.start.disabled,true);
    await e.lookup.onclick();
    assert.match(JSON.stringify(e.result.children),/pairedNoFills/);
    assert.match(JSON.stringify(e.result.children),/pairedUnresolved/);
    assert.doesNotMatch(JSON.stringify(e.result.children),/do-not-render|Bearer|synthetic-ui-token/);
    mount.clear();
    assert.equal(e.start.disabled,true);assert.equal(e.result.children.length,0);
    await e.lookup.onclick();assert.equal(calls.length,3);
  }finally{await new Promise<void>(r=>server.close(()=>r()));}
});

test('hides remote panel and aborts and ignores late results when canceled or token edited',async()=>{
  const remote=fixture();
  mountPairedDiagnostics(remote.root,ui,new URL('https://remote.test'),()=>{throw Error('unexpected network');});
  assert.equal(remote.root.hidden,true);
  const {elements:e,root}=fixture();
  let release:(v:any)=>void=()=>{},signal:AbortSignal|undefined;
  mountPairedDiagnostics(root,ui,new URL('http://localhost:12345'),(_url:any,init:any)=>{
    signal=init.signal;return new Promise(r=>{release=r;});
  });
  e.token.value=secret;e.token.oninput();
  const pending=e.lookup.onclick();
  e.cancel.onclick();
  assert.equal(signal?.aborted,true);
  release({ok:true,json:async()=>({id,status:'not_started'})});
  await pending;
  assert.equal(e.status.textContent,'pairedWaitCanceled');
  assert.equal(e.start.disabled,true);
  assert.equal(e.token.value,'');
});
