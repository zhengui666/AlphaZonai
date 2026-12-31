// Run only with the synthetic profile from bench_research_fixture.py.
import {randomUUID,hash} from 'node:crypto';
import assert from 'node:assert/strict';
import {resolve} from 'node:path';
import {Store,ctx,withAbortSignal} from '../src/store.ts';
import {createStudyTask,submitStudy,getStudy} from '../src/studies.ts';
import {callTarget} from '../src/strategy.ts';
import {paperId} from '../src/papers.ts';

const profile=resolve(process.argv[2]);
const settings={python:'python',targets:[{id:'fixture',kind:'local',profile,roles:['backtest']}]};
const paper={kind:'paper',title:'fixture',text:'fixture',published:'2020-01-01'};
const ref={paperId:paperId(paper),section:'Methods'};
const answer=(turn,input)=>{
  switch(turn){
    case 'study:literature':return {synthesis:'test',notes:input.literature.filter(p=>!p.notes).map(()=>({
      ...ref,market:'equities',costs:'none',formula:'price',mechanism:'price'}))};
    case 'study:branches':return {hypotheses:['bid','ask']};
    case 'study:plan':return {plan:'compare price'};
    case 'study:factor':{
      const name=JSON.parse(input.brief).branchHypothesis;
      const expr=!input.parents?'q.ask_price.raw - q.bid_price.raw':'q.'+name+'_price.raw';
      return {title:name,hypothesis:'test',references:[{...ref,application:'control'}],
        source:'from nautilus_ext.factor import Factor\nclass Signal(Factor):\n    def score(self, quotes):\n        return {i: '+expr+' for i,q in quotes.items()}\n'};
    }
    case 'study:selection':return {selected:0,reason:'fixed selection'};
    case 'study:verdict':return {outcome:'insufficient',reason:'synthetic'};
    default:assert.ok(turn.startsWith('study:diagnosis'));return {action:'improve',diagnosis:'test',topic:'liquidity'};
  }
};
for(let i=0;i<Number(process.argv[3]??6);i++){
  let calls=0,active=0,peak=0,receiverMs=0;
  const Study=createStudyTask({nautilusSettings:async()=>settings},
    async(_api,_ctx,turn,prompt)=>JSON.stringify(answer(turn,JSON.parse(prompt))),
    async(...args)=>{
      calls++;
      peak=Math.max(peak,++active);
      const began=performance.now();
      try{return await callTarget(...args);}
      finally{active--;receiverMs+=performance.now()-began;}
    },async()=>[paper]);
  const root=new Store(':memory:',[Study]);
  const raw={action:'research',id:randomUUID(),brief:'price',query:'price',start:'2024-01-02',end:'2024-01-07',
    config:{offset_ns:1e9,horizon_ns:3e9,max_age_ns:1e9,end_buffer_ns:1e9},generations:2,
    search:{branches:2,objective:'measure'},target:'fixture',execute:false};
  const start=performance.now();
  try{
    const admitted=await submitStudy({root,ctx,raw,settings,models:async()=>({}),Study});
    assert.equal(admitted.status,202,JSON.stringify(admitted));
    const read=id=>root.commit(tx=>getStudy(tx,id));
    root.resume();
    await root.waitForJob((await read(raw.id)).task,withAbortSignal(AbortSignal.timeout(180000)));
    const plan=await read(raw.id);
    const ms=performance.now()-start;
    const branches=await Promise.all(plan.branchIds.map(read));
    assert.ok(plan.holdoutReplay,JSON.stringify(branches.map(b=>b.error)));
    const development=branches.flatMap(b=>b.rounds.flatMap(r=>[r.replay,r.baselineReplay].filter(Boolean)));
    const rows=await Promise.all([...development,...plan.validationIds,plan.holdoutReplay].map(read));
    assert.equal(rows.length,10);
    const digest=hash('sha256',JSON.stringify(rows.map(r=>r.receipt.metrics.study)));
    console.log(JSON.stringify({i,ms,calls,peak,receiverMs,digest}));
  }finally{root.close();}
}
