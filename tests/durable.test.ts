import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {setTimeout as delay} from 'node:timers/promises';
import {join} from 'node:path';
import {BACKGROUND_CONTEXT as ctx} from '@earendil-works/chord/context';
import {Harness,createRegistry} from '@earendil-works/pi-durable';
import {openNodeSqliteStorage} from '@earendil-works/pi-durable/storage/sqlite/node';
import {createModels} from '@earendil-works/pi-ai/models';
import {createCogAlpha,Runs,Resume,setModelSpeed} from '../src/extension.ts';
import {paper} from '../src/method.ts';

test('native Pi tasks keep candidate failures and recover the same generation',async()=>{
  const dir=await mkdtemp(join(tmpdir(),'az-pi-'));
  const counts=new Map<string,number>();
  const prompts:string[]=[];
  const released:string[]=[];
  const direction='Compare volume persistence with price reversals; never use BTC as a market proxy.';
  const workers={stateDir:dir,nautilusSettings:async()=>({python:'python3',targets:[]})};
  const {extension,Run}=createCogAlpha(workers,{
    keys:['quality'],contract:'Text quality',
    prepare:async()=>({rows:30,instruments:6,columns:['price','size'],targetField:'price',labelRows:0,decisionLabelRows:20}),
    release:async id=>{released.push(id);},
    score:async (code,c,signal,evaluationMode)=>{
      assert.equal(evaluationMode,code==='0.1'?'time_series':'cross_sectional');
      counts.set(code,(counts.get(code)||0)+1);
      await delay(code==='0.0'?5:code==='0.1'?70:20,undefined,{signal});
      return code==='0.1'?{failure:'INSUFFICIENT_TIME_SERIES'}:{scores:{quality:code==='0.0'?0.1:0.9}};
    }
  },async (_r,_c,id,text)=>{
    prompts.push(text);
    if(id.includes('feedback:'))return '{"summary":"Recorded outcomes"}';
    if(id.includes('guidance'))return '{"guidance":"Improve evidence selection."}';
    if(id.includes('code_quality:')||id.includes('judge:'))return '{"pass":true,"reason":"Valid text"}';
    const code=id.split(':')[0];
    return JSON.stringify({name:id,hypothesis:'Evidence ranking',formula:'example',code,evaluationMode:code==='0.1'?'time_series':'cross_sectional'});
  });
  const open=async()=>{
    const registry=createRegistry();registry.install(extension);
    return Harness.open(await openNodeSqliteStorage(join(dir,'pi.db')),{models:createModels(),registry},ctx);
  };
  let h=await open();
  try {
    const root=await h.root(ctx);
    const id='run',rules={...paper,initial:3,children:3,generations:0,parallel:1,repairs:1};
    const task=await root.commit(async tx=>{
      const doc=await tx.doc(Runs,root.id);
      doc.runs[id]={id,status:'queued',generations:[],current:0,limit:0,pause:true};
      return tx.createTask(Run,{id,seed:1,rules,direction,horizon:5,decisionIntervalSeconds:10,maxQuoteAgeSeconds:2,data:{data_cls:'nautilus_trader.model.data:TradeTick'}},{ownership:{kind:'conversation'}});
    },ctx);
    const wait=async (p:(r:any)=>boolean)=>{
      for(let i=0;i<260;i++){
        const r=(await h.snapshot(Runs,root.id,ctx))!.runs[id];
        if(p(r))return r;
        await delay(10);
      }
      assert.fail(JSON.stringify({run:(await h.snapshot(Runs,root.id,ctx))?.runs[id],inspect:await h.inspect(ctx),tasks:await h.getTask(task,ctx)}));
    };
    h.resume();
    await wait(r=>r.status==='paused');
    assert.deepEqual(released,[]);
    await root.commit(async tx=>{
      (await tx.doc(Runs,root.id)).runs[id].pause=false;
      await tx.signal(task,Resume,'generation:0',{action:'resume'});
    },ctx);
    h.resume();
    await wait(r=>r.progress?.completed===1 && counts.has('0.1'));
    await h.close(ctx);
    h=await open();h.resume();
    const run=await wait(r=>r.status==='completed');
    assert.equal(run.generations.length,1);
    assert.equal(counts.get('0.0'),1);
    assert.equal(run.generations[0].rows[1].failure,'INSUFFICIENT_TIME_SERIES');
    assert.equal(run.generations[0].rows[1].revisions.length,1);
    assert.equal(run.generations[0].rows[2].revisions.at(-1).evaluationMode,'cross_sectional');
    assert.deepEqual(run.generations[0].elites,['0.2']);
    assert.deepEqual(released,[id]);
    assert.ok(prompts.length>=5);
    for(const p of prompts){
      assert.ok(p.includes(direction));
      assert.ok(p.includes('"predictionHorizonMinutes":5'));
      assert.ok(p.includes('"data_cls":"nautilus_trader.model.data:TradeTick"'));
      assert.ok(p.includes('"featureColumns":["price","size"]'));
      assert.ok(p.includes('"targetField":"price"'));
      assert.ok(p.includes('"instruments":6'));
      assert.ok(p.includes('"decisionIntervalSeconds":10'));
      assert.ok(p.includes('"maxQuoteAgeSeconds":2'));
      assert.ok(p.includes('"decisionLabelRows":20'));
    }
  } finally{
    await h.close(ctx);await rm(dir,{recursive:true,force:true});
  }
});

test('Pi native conversations return JSON to generation and review tasks',async()=>{
  const {openaiProvider}=await import('@earendil-works/pi-ai/providers/openai');
  const {createAssistantMessageEventStream}=await import('@earendil-works/pi-ai');
  const provider=openaiProvider();
  const model=provider.getModels().find(x=>x.id==='gpt-5.4')!;
  const seen:string[]=[], speed:unknown[]=[];
  const stream=(m:any,transcript:any,opts:any)=>{
    const last=transcript.messages.filter((x:any)=>x.role==='user').at(-1);
    const prompt=typeof last.content==='string'?last.content:last.content.map((x:any)=>x.text).join('');
    seen.push(prompt);
    const text=prompt.includes('Rewrite the role')?'{"guidance":"Independent signals."}':
      prompt.includes('Code Quality:')||prompt.includes('Judge:')?'{"pass":true,"reason":"Evidence reviewed"}':
      prompt.includes('Summarize evidenced')?'{"summary":"Validation complete"}':
      JSON.stringify({name:'Candidate',hypothesis:'Effect',formula:'x',code:'actual-code',
        ...(prompt.includes('"researchDirection":"conflict"')?{evaluationMode:'cross_sectional'}:{})});
    const r={role:'assistant',content:[{type:'text',text}],api:m.api,provider:m.provider,model:m.id,usage:{input:1,output:1,cacheRead:0,cacheWrite:0,totalTokens:2,cost:{input:0,output:0,cacheRead:0,cacheWrite:0,total:0}},stopReason:'stop',timestamp:Date.now()};
    const channel=createAssistantMessageEventStream();
    void (async()=>{
      try{
        const transformed=await opts?.onPayload?.({model:m.id},m);
        speed.push(transformed?.service_tier);
        channel.push({type:'done',reason:'stop',message:r});
      }catch(e){channel.push({type:'error',reason:'error',error:{...r,stopReason:'error',errorMessage:String(e)}});}
    })();
    return channel;
  };
  const models=createModels();
  models.setProvider({...provider,auth:{apiKey:{name:'Test transport',resolve:async()=>({auth:{apiKey:'test-transport'},source:'test'})}},stream,streamSimple:stream});
  const dir=await mkdtemp(join(tmpdir(),'az-role-'));
  const workers={stateDir:dir,nautilusSettings:async()=>({python:'python3',targets:[]})};
  const scoredModes:(string|undefined)[]=[];
  const {extension,Run}=createCogAlpha(workers,{keys:['quality'],contract:'JSON-backed candidate',
    prepare:async()=>({rows:20,instruments:1,columns:['price'],labelRows:20,decisionLabelRows:0}),
    score:async(code,c,s,mode)=>{scoredModes.push(mode);return {scores:{quality:code==='actual-code'?1:0}};}});
  const registry=createRegistry();registry.install(extension);
  const h=await Harness.open(await openNodeSqliteStorage(join(dir,'pi.db')),{models,registry,onReport:r=>console.error(r)},ctx);
  try{
    const root=await h.root(ctx,{agent:{model:{provider:model.provider,modelId:model.id}}});
    const exercise=async(id:string,config:Record<string,unknown>={})=>{
      const task=await root.commit(async tx=>{
        (await tx.doc(Runs,root.id)).runs[id]={id,status:'queued',generations:[],current:0,limit:0};
        await setModelSpeed(tx,root.id,'priority');
        return tx.createTask(Run,{id,seed:1,rules:{...paper,initial:1,generations:0},...config},{ownership:{kind:'conversation'}});
      },ctx);
      h.resume();
      const settled=await h.waitForTask(task,ctx);
      assert.equal(settled.state.outcome.status,'completed');
      return (await h.snapshot(Runs,root.id,ctx))!.runs[id];
    };
    const run=await exercise('native');
    assert.deepEqual(run.generations[0].rows[0].scores,{quality:1},JSON.stringify({row:run.generations[0].rows[0],seen}));
    assert.equal(seen.length,5);
    assert.deepEqual(speed,Array(5).fill('priority'));
    const clock={decisionIntervalSeconds:60,maxQuoteAgeSeconds:60};
    const series=await exercise('single',{...clock,evaluationMode:'time_series'});
    assert.equal(series.generations[0].rows[0].revisions[0].evaluationMode,'time_series');
    const conflict=await exercise('mismatch',{...clock,evaluationMode:'time_series',direction:'conflict'});
    assert.equal(conflict.generations[0].rows[0].failure,'MODEL_FORMAT');
    const cross=await exercise('cross',{...clock,evaluationMode:'cross_sectional'});
    assert.equal(cross.error,'NO_RESEARCH_LABELS');
    assert.deepEqual(scoredModes,[undefined,'time_series']);
  }finally{await h.close(ctx);await rm(dir,{recursive:true,force:true});}
});
