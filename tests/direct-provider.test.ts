import test from 'node:test';
import assert from 'node:assert/strict';
import {createServer} from 'node:http';
import {once} from 'node:events';
import {directTransport,validateDirectProvider,type DirectProvider} from '../src/direct-provider.ts';
import {TurnError,type TurnRequest} from '../src/codex/client.ts';

const provider:DirectProvider={id:'custom-one',name:'Fixture',baseUrl:'https://example.com/gateway/v1/',
  apiKey:'fixture-secret',protocol:'responses',models:['model-one']};
const schema={type:'object',properties:{answer:{type:'string'}},required:['answer'],additionalProperties:false};
const thread={model:'model-one',baseInstructions:'Base instructions',instructions:'Task instructions'};
const resultText='{"answer":"pass"}';
const signal=new AbortController().signal;
function turn(threadId:string,patch:Partial<TurnRequest>={}):TurnRequest{
  return {threadId,attemptId:'attempt-1',prompt:'Full task contents',model:'model-one',effort:'none',serviceTier:null,
    outputSchema:schema,onTurn() {},...patch};
}
const responses={status:'completed',output:[{type:'reasoning',summary:[{text:'private reasoning'}]},
  {type:'message',role:'assistant',content:[{type:'output_text',text:resultText}]}],
  usage:{input_tokens:7,output_tokens:5,total_tokens:12,input_tokens_details:{cached_tokens:2},output_tokens_details:{reasoning_tokens:1}}};
const chat={choices:[{finish_reason:'stop',message:{content:resultText}}],usage:{prompt_tokens:7,completion_tokens:5,total_tokens:12}};

test('base URL, provider fields and explicit fallback mappings are validated',()=>{
  assert.deepEqual(validateDirectProvider({...provider,models:['model-one','model-one'],fallbackModel:'model-one',fallbackEffort:'none'}),
    {...provider,baseUrl:'https://example.com/gateway/v1',fallbackModel:'model-one',fallbackEffort:'none'});
  for(const baseUrl of ['http://example.com/v1','https://user:password@example.com/v1','https://example.com/v1?key=secret',
    'https://example.com/v1#secret','https://10.0.0.7/v1','https://169.254.169.254','https://[fc00::1]/v1',
    'https://[::ffff:127.0.0.1]/v1','https://198.18.0.1/v1','http://192.168.0.1/v1','http://127.1/v1','http://2130706433/v1'])
    assert.throws(()=>validateDirectProvider({...provider,baseUrl}),/DIRECT_PROVIDER_URL/,baseUrl);
  assert.equal(validateDirectProvider({...provider,baseUrl:'http://localhost:9000/v1'}).baseUrl,'http://localhost:9000/v1');
  assert.equal(validateDirectProvider({...provider,baseUrl:'http://[::1]:9000/v1'}).baseUrl,'http://[::1]:9000/v1');
  assert.equal(validateDirectProvider({...provider,models:undefined,fallbackModel:'new/model:latest'}).fallbackModel,'new/model:latest');
  assert.deepEqual(validateDirectProvider({...provider,models:[]}).models,[]);
  for(const patch of [{id:'provider:bad'},{name:'\n'},{apiKey:'bad\r\nheader'},{models:['']},{models:['model\n']},
    {protocol:'other'},{structuredOutput:'other'},{fallbackModel:'\n'},{fallbackEffort:'bad'}])
    assert.throws(()=>validateDirectProvider({...provider,...patch} as DirectProvider),/DIRECT_PROVIDER_CONFIG/);
});

test('Responses uses the requested provider, full prompt, schema and usage without a reasoning parameter for none',async()=>{
  let count=0,observedTurn='';
  const transport=directTransport(provider,async(url,headers,body,requestSignal)=>{
    count++;
    assert.equal(url.href,'https://example.com/gateway/v1/responses');
    assert.equal(headers.Authorization,'Bearer fixture-secret');
    assert.equal(requestSignal.aborted,false);
    assert.deepEqual(body,{model:'model-one',instructions:'Base instructions\n\nTask instructions',
      input:'Full task contents',stream:false,store:false,text:{format:{type:'json_schema',name:'alphazonai_output',strict:true,schema}}});
    return {status:200,body:responses};
  });
  const threadId=await transport.createThread(thread);
  const result=await transport.execute(turn(threadId,{onTurn(id){observedTurn=id;}}),signal);
  assert.equal(result.text,resultText);
  assert.equal(result.turnId,'attempt-1');assert.equal(observedTurn,result.turnId);
  assert.deepEqual(result.usage,{totalTokens:12,inputTokens:7,outputTokens:5,cachedInputTokens:2,reasoningOutputTokens:1});
  await assert.rejects(transport.resumeThread(threadId),/thread not found/);
  await assert.rejects(transport.forkThread(threadId,'attempt-1'),/thread not found/);
  await assert.rejects(transport.execute(turn(threadId),signal),/before request/);
  assert.equal(count,1);
});

test('Chat Completions supports explicit JSON Schema, JSON-object or prompt-only formatting without changing models',async()=>{
  for(const structuredOutput of ['json-schema','json-object','prompt'] as const){
    const transport=directTransport({...provider,protocol:'chat-completions',structuredOutput},async(url,headers,body)=>{
      assert.equal(url.href,'https://example.com/gateway/v1/chat/completions');
      assert.equal(headers.Authorization,'Bearer fixture-secret');
      const sent=body as Record<string,unknown>;
      assert.equal(sent.model,'model-one');assert.equal(sent.reasoning_effort,'high');assert.equal(sent.service_tier,'default');
      assert.deepEqual(sent.messages,[{role:'system',content:'Base instructions\n\nTask instructions'+(structuredOutput==='json-schema'?'':'\n\nReturn one JSON value matching this schema exactly: '+JSON.stringify(schema))},
        {role:'user',content:'Full task contents'}]);
      assert.deepEqual(sent.response_format,structuredOutput==='prompt'?undefined:structuredOutput==='json-object'?{type:'json_object'}:
        {type:'json_schema',json_schema:{name:'alphazonai_output',strict:true,schema}});
      return {status:200,body:chat};
    });
    const id=await transport.createThread(thread);
    const result=await transport.execute(turn(id,{effort:'high',serviceTier:'default'}),signal);
    assert.equal(result.text,resultText);
    assert.deepEqual(result.usage,{totalTokens:12,inputTokens:7,outputTokens:5});
  }
});

test('definitive HTTP errors expose only stable categories; ambiguous failures never look like a quota failure',async()=>{
  const cases=[
    {status:429,body:{error:{code:'insufficient_quota',message:'SENSITIVE KEY'}},code:'usageLimitExceeded'},
    {status:429,body:{error:{code:'rate_limit_exceeded'}},retryAfter:'15',code:'rateLimit'},
    {status:402,body:null,code:'usageLimitExceeded'},
    {status:401,body:{error:{message:'SENSITIVE KEY'}},code:'unauthorized'},
    {status:404,body:{error:{code:'model_not_found'}},code:'modelNotFound'},
    {status:400,body:{error:{message:'quota exhausted SENSITIVE KEY'}},code:'rejected'},
    {status:408,body:{error:{code:'insufficient_quota'}}},
    {status:502,body:{error:{code:'insufficient_quota'}}},
  ];
  for(const {code,...reply} of cases){
    let requests=0;
    const transport=directTransport(provider,async()=>{requests++;return reply;});
    const id=await transport.createThread(thread);
    await assert.rejects(transport.execute(turn(id),signal),error=>{
      if(code){assert.ok(error instanceof TurnError);assert.equal(error.code,code);}
      else{assert.ok(!(error instanceof TurnError));assert.match(String(error),/outcome unknown/);}
      assert.doesNotMatch(String(error),/SENSITIVE KEY/);
      if(reply.retryAfter)assert.match(String(error),/retry after: 15s/);
      return true;
    });
    await assert.rejects(transport.reconcile(id,'attempt-1'),/outcome unknown/);
    assert.equal(requests,1);
  }
  const transport=directTransport(provider,async()=>{throw Error('quota exhausted fixture-secret');});
  await assert.rejects(transport.execute(turn(await transport.createThread(thread)),signal),error=>{
    assert.ok(!(error instanceof TurnError));assert.equal(String(error),'Error: Direct provider outcome unknown');return true;
  });
});

test('partial output is a terminal provider response, pending output stays ambiguous, and abort does not send',async()=>{
  let requests=0;
  const transport=directTransport(provider,async()=>{requests++;return {status:200,body:{...responses,status:'incomplete'}};});
  await assert.rejects(transport.execute(turn(await transport.createThread(thread)),signal),error=>{
    assert.ok(error instanceof TurnError);assert.equal(error.code,'rejected');assert.equal(error.usage?.totalTokens,12);return true;
  });
  const pending=directTransport(provider,async()=>({status:200,body:{status:'in_progress'}}));
  await assert.rejects(pending.execute(turn(await pending.createThread(thread)),signal),/outcome unknown/);
  const cancelled=AbortSignal.abort();
  await assert.rejects(transport.execute(turn(await transport.createThread(thread)),cancelled),{name:'AbortError'});
  assert.equal(requests,1);
});

test('production HTTP transport reaches explicit loopback and never follows a redirect',async t=>{
  let externalRequests=0,localRequests=0;
  const target=createServer((_req,res)=>{externalRequests++;res.end('{}');}).listen(0,'127.0.0.1');
  await once(target,'listening');
  t.after(()=>target.close());
  const port=(target.address() as {port:number}).port;
  const server=createServer(async(req,res)=>{
    localRequests++;
    assert.equal(req.url,'/v1/responses');assert.equal(req.headers.authorization,'Bearer fixture-secret');
    const chunks=[];for await(const chunk of req)chunks.push(chunk);
    assert.equal(JSON.parse(Buffer.concat(chunks).toString('utf8')).input,'Full task contents');
    if(localRequests===1){res.setHeader('Content-Type','application/json');res.end(JSON.stringify(responses));return;}
    res.writeHead(307,{Location:`http://127.0.0.1:${port}/v1/responses`});res.end();
  }).listen(0,'127.0.0.1');
  await once(server,'listening');
  t.after(()=>server.close());
  const transport=directTransport({...provider,baseUrl:`http://127.0.0.1:${(server.address() as {port:number}).port}/v1`});
  assert.equal((await transport.execute(turn(await transport.createThread(thread)),signal)).text,resultText);
  await assert.rejects(transport.execute(turn(await transport.createThread(thread)),signal),/HTTP 307/);
  assert.equal(localRequests,2);assert.equal(externalRequests,0);
});


test('provider accepts arbitrary model IDs without a registration list, including while legacy suggestions exist',async()=>{
  for(const models of [undefined,['old-only']]){
    const model='vendor/model-2027:latest';
    const transport=directTransport({...provider,models},async(_url,_headers,body)=>{
      assert.equal((body as Record<string,unknown>).model,model);
      return {status:200,body:responses};
    });
    const id=await transport.createThread({...thread,model});
    assert.equal((await transport.execute(turn(id,{model}),signal)).text,resultText);
  }
});
