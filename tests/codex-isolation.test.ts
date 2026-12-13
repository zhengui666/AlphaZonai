import test from 'node:test';
import assert from 'node:assert/strict';
import {createServer} from 'node:http';
import {spawn} from 'node:child_process';
import {mkdtempSync,rmSync,statSync} from 'node:fs';
import {once} from 'node:events';
import {isolatedCommand} from '../src/codex/process.ts';
import {Client} from '../src/codex/client.ts';

test('Codex native sandbox, dynamic tools, schema, usage and history',{timeout:30000},async t=>{
  const state=mkdtempSync('/tmp/alpha-codex-');
  t.after(()=>rmSync(state,{recursive:true,force:true}));
  const stalled=Promise.withResolvers<void>();
  const requests:any[]=[];
  const names=['search_local_factors','exec_command','apply_patch','view_image','web_search','spawn_agent'];
  const server=createServer(async(req,res)=>{
    if(req.headers.upgrade)return res.writeHead(426).end();
    if(req.method!=='POST'||!req.url?.endsWith('responses'))return res.writeHead(404).end();
    let body='';
    for await(const chunk of req)body+=chunk;
    const request=JSON.parse(body);

    requests.push(request);
    const name=names[requests.length-1];
    const text=request.input.filter((item:any)=>item.role==='user').at(-1)?.content[0].text;
    if(text==='Stall'){
      stalled.resolve();
      return;
    }
    const item=name?
      {type:'function_call',name,arguments:JSON.stringify(name==='exec_command'?{cmd:'pwd'}:{query:'test'}),call_id:'call_'+name,id:'fc_'+name}:
      {type:'message',id:'msg_1',role:'assistant',phase:'final_answer',content:[{type:'output_text',text:JSON.stringify({ok:text!=='No tools'})}]};
    res.writeHead(200,{'Content-Type':'text/event-stream'});
    function send(type:string,data:object){res.write('event: '+type+'\ndata: '+JSON.stringify({type,...data})+'\n\n');}
    send('response.created',{response:{id:'resp_'+requests.length}});
    send('response.output_item.added',{item,output_index:0});
    send('response.output_item.done',{item,output_index:0});
    send('response.completed',{response:{id:'resp_'+requests.length,status:'completed',output:[item],
      usage:{input_tokens:10,output_tokens:5,total_tokens:15}}});
    res.end();
  });
  server.listen(0,'127.0.0.1');
  await once(server,'listening');
  t.after(()=>server.close());
  const url='http://127.0.0.1:'+server.address().port+'/v1';
  async function open(connection:'chatgpt'|'api-key'){
    const child=spawn('bwrap',[...isolatedCommand(state,connection),'-c','openai_base_url="'+url+'"']);
    const app=new Client(child);
    t.after(()=>app.close());
    return app.initialize();
  }
  const api=await open('api-key');
  await api.request('account/login/start',{type:'apiKey',apiKey:'sk-local-test'});
  assert.equal((await api.request('account/read')).account.type,'apiKey');
  assert.equal(statSync(state+'/codex/api-key/auth.json').mode&0o777,0o600);
  const chat=await open('chatgpt');
  assert.equal((await chat.request('account/read')).account,null);
  const model='gpt-5.4';
  const baseInstructions='You are a factor research agent.';
  const threadId=await api.createThread({model,baseInstructions,instructions:'Report the result.',tools:[{
    name:'search_local_factors',description:'Search local factors',inputSchema:{type:'object',
      properties:{query:{type:'string'}},required:['query'],additionalProperties:false}}]});
  const attemptId=crypto.randomUUID();
  const outputSchema={type:'object',properties:{ok:{type:'boolean'}},required:['ok'],additionalProperties:false};
  const result=await api.execute({threadId,attemptId,prompt:'Find test',model,effort:'medium',outputSchema,
    onTurn(){},tool:async()=>JSON.stringify({matched:true})},AbortSignal.timeout(15000));
  for(const [i,name] of names.entries())if(i)assert.equal(requests[i+1].input.at(-1).output,'unsupported call: '+name);
  assert.equal(result.usage?.totalTokens,15*(names.length+1));
  assert.equal(requests[1].input.at(-1).output,'{"matched":true}');
  assert.deepEqual(requests[0].text.format.schema,outputSchema);
  for(const request of requests){
    for(const tool of request.tools)assert.ok(['message_user','search_local_factors'].includes(tool.name),tool.name);
  }
  assert.equal(result.text,'{"ok":true}');
  await api.close();
  const restarted=await open('api-key');
  assert.equal(await restarted.reconcile(threadId,crypto.randomUUID()),null);
  assert.equal((await restarted.reconcile(threadId,attemptId))?.text,result.text);
  await restarted.resumeThread(threadId);
  const fork=await restarted.forkThread(threadId,result.turnId);
  const coder=await restarted.createThread({model,instructions:'Return JSON.'});
  const run=(id:string,prompt:string)=>restarted.execute({threadId:id,attemptId:crypto.randomUUID(),prompt,
    model,effort:'medium',outputSchema,onTurn(){}},AbortSignal.timeout(10000));
  const [continued,independent]=await Promise.all([run(fork,'Continue'),run(coder,'No tools')]);
  assert.equal(continued.text,'{"ok":true}');
  assert.equal(independent.text,'{"ok":false}');
  const continuedRequest=requests.find(r=>r.input.at(-1)?.content?.[0]?.text==='Continue');
  for(const request of [requests[0],continuedRequest]){
    const text=request.input.filter(item=>item.role==='developer').flatMap(item=>item.content.map(c=>c.text));
    assert.ok(text.includes(baseInstructions));
    assert.ok(text.includes('Report the result.'));
  }
  assert.ok(continuedRequest.tools.some((tool:any)=>tool.name==='search_local_factors'));
  const isolated=requests.find(r=>r.input.at(-1)?.content?.[0]?.text==='No tools');
  assert.ok(!JSON.stringify(isolated.input).includes(baseInstructions));
  assert.ok(isolated.tools.every((tool:any)=>tool.name==='message_user'));
  await restarted.unsubscribe(threadId);
  const pendingId=crypto.randomUUID();
  const pending=restarted.execute({threadId:coder,attemptId:pendingId,prompt:'Stall',model,effort:'medium',
    outputSchema,onTurn(){}},AbortSignal.timeout(10000)).catch(()=>{});
  await stalled.promise;
  await assert.rejects(restarted.reconcile(coder,pendingId),{code:'inProgress'});
  await restarted.close();
  await pending;
  const final=await open('api-key');
  assert.equal(await final.reconcile(coder,pendingId),null);

  await final.request('account/logout');
});
