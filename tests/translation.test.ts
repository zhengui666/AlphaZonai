import test from 'node:test';
import assert from 'node:assert/strict';
import {createAgent} from '../src/agent.ts';
import {listCalls} from '../src/model-log.ts';
import {Store} from '../src/store.ts';
import {createTranslation} from '../src/translation.ts';
import {needsTranslation,translationPlan} from '../src/language.ts';

test('math symbols and units stay local while mixed clauses and uppercase prose translate',()=>{
  assert.equal(needsTranslation('用 α、β 估算风险。延迟：30 ms','zh-CN'),false);
  assert.equal(needsTranslation('Hedge the market β exposure. Δ = 0.4','en'),false);
  assert.equal(needsTranslation('开盘后买入，sell when spreads widen.','zh-CN'),true);
  assert.equal(needsTranslation('SELL AT OPEN','zh-CN'),true);
});

test('translation skips local text, preserves order, reuses matching turns and never blocks for credentials',async t=>{
  const prompts:unknown[]=[];
  const {job,translate}=createTranslation(createAgent(async()=>({
    createThread:async()=>'translator',unsubscribe:async()=>{},
    async execute({prompt,model,onTurn}){
      prompts.push(JSON.parse(prompt));
      await onTurn('turn');
      if(model==='expired')throw Error('login required');
      const suffix=prompt.includes('⟨percent0⟩')?' ⟨percent0⟩':'';
      const texts=model==='short'?[]:JSON.parse(prompt).texts.map((text:string)=>(text.startsWith('Spread')?'价差扩大':'成交量下降')+suffix);
      return {text:JSON.stringify({texts}),turnId:'turn',retryCount:0};
    },
  })));
  const root=new Store(':memory:',[job]);
  t.after(()=>root.close());
  const run=(texts:string[],model='translate')=>translate(root,{texts,language:'zh-CN'},async()=>({
    model,connection:'chatgpt',effort:'low',serviceTier:null,
  }));
  const local=['成交量低于 VWAP 信号阈值','`self.foo` 12.3%','MSFT.SIP'];
  assert.deepEqual(await translate(root,{language:'zh-CN',texts:local},assert.fail),{texts:local});
  const english=['Spread widened by 1.2%'];
  assert.deepEqual(await translate(root,{language:'en',texts:english},assert.fail),{texts:english});
  const texts=['Spread widened',...local,'Volume fell','Spread widened'];
  const result={texts:['价差扩大',...local,'成交量下降','价差扩大']};
  assert.deepEqual(await Promise.all([run(texts),run(texts)]),[result,result]);
  assert.deepEqual(await run(texts),result);
  assert.deepEqual(prompts,[{language:'zh-CN',texts:['Spread widened']},{language:'zh-CN',texts:['Volume fell']}]);
  // A reply saved before number masking must not keep serving a fabricated percentage.
  await root.commit(tx=>tx.db.prepare("UPDATE jobs SET state=json_set(state,'$.outcome.result[0]','价差扩大 15%') WHERE kind=?").run(job.name));
  assert.deepEqual(await run(texts),result);
  for(const amount of ['12.50%','3.72%']){
    const result=await run(['Spread widened '+amount,'Volume fell '+amount]);
    assert.deepEqual(result.texts,['价差扩大 '+amount,'成交量下降 '+amount]);
  }
  assert.equal(prompts.length,6);
  await assert.rejects(run(texts,'short'),/MODEL_FORMAT/);
  await assert.rejects(run(texts,'expired'),/MODEL_AUTH_REQUIRED/);
  const calls=await root.commit(listCalls);
  assert.ok(calls.length>=8);
  assert.ok(calls.every(row=>row.ownerType==='translation'&&row.status!=='blocked'));
});

test('a malformed row retries and successful rows are cached',async t=>{
  const attempts=new Map<string,number>();
  const {job,translate}=createTranslation(createAgent(async()=>({
    createThread:async()=>'translator',unsubscribe:async()=>{},
    async execute({prompt,onTurn}){
      const text=JSON.parse(prompt).texts[0] as string;
      const n=(attempts.get(text)??0)+1;
      attempts.set(text,n);
      await onTurn('turn');
      return {text:JSON.stringify({texts:[text==='Volume fell'&&n===1?'成交量下降 12':'已翻译']}),turnId:'turn',retryCount:0};
    },
  })));
  const root=new Store(':memory:',[job]);
  t.after(()=>root.close());
  const run=()=>translate(root,{language:'zh-CN',texts:['Spread widened','Volume fell']},async()=>({
    model:'translate',connection:'chatgpt',effort:'low',serviceTier:null,
  }));
  assert.deepEqual(await run(),{texts:['已翻译','已翻译']});
  assert.deepEqual(await run(),{texts:['已翻译','已翻译']});
  assert.equal(attempts.get('Spread widened'),1);
  assert.equal(attempts.get('Volume fell'),2);
});

test('only prose reaches the translator and immutable values stay in their original slots',()=>{
  const id='cc09e8d1-a764-4eee-8d06-36096e2b1c59',url='https://example.org/run?q=3';
  const texts=['Replay '+id+' earned -1.23456789%','Replay RV_07 earned -2.5%',
    'See [details]('+url+')','Use `price = ask` at 09:30 UTC','Pause {strategy_id}'];
  const {prompt,restore}=translationPlan({language:'zh-CN',texts});
  assert.deepEqual(prompt.texts,['Replay ⟨text0⟩ earned ⟨percent1⟩','details','See ⟨text0⟩',
    'Use ⟨text0⟩ at ⟨value1⟩ ⟨term2⟩','Pause ⟨text0⟩']);
  assert.doesNotMatch(JSON.stringify(prompt),/cc09|RV_|1\.234|09:30|https|price|strategy_id/);
  const words=['回放 ⟨text0⟩ 收益率为 ⟨percent1⟩','详情','见 ⟨text0⟩','使用 ⟨text0⟩ 于 ⟨value1⟩ ⟨term2⟩','暂停 ⟨text0⟩'];
  assert.deepEqual(restore({texts:words}).texts,['回放 '+id+' 收益率为 -1.23456789%','回放 RV_07 收益率为 -2.5%',
    '见 [详情]('+url+')','使用 `price = ask` 于 09:30 UTC','暂停 {strategy_id}']);
  assert.throws(()=>restore({texts:['⟨text0⟩ ⟨text0⟩',...words.slice(1)]}),/MODEL_FORMAT/);
  assert.throws(()=>restore({texts:words.slice(1)}),/MODEL_FORMAT/);
  const reordered=translationPlan({language:'zh-CN',texts:['Sell at $100 if the price falls by 5%.']});
  assert.deepEqual(reordered.restore({texts:['如果价格下跌 ⟨percent1⟩，以 ⟨money0⟩ 卖出。']}).texts,
    ['如果价格下跌 5%，以 $100 卖出。']);
});

test('localized headings stay outside the prompt and fractional seconds stay together',()=>{
  const plan=translationPlan({language:'zh-CN',texts:['摘要：Closed at 09:31:02.700','说明： Closed at 14:03:20.000000071']});
  assert.deepEqual(plan.prompt.texts,['Closed at ⟨value0⟩']);
  assert.deepEqual(plan.restore({texts:['于 ⟨value0⟩ 结束']}).texts,['摘要：于 09:31:02.700 结束','说明： 于 14:03:20.000000071 结束']);
  const english=translationPlan({language:'en',texts:['Status: 已完成']});
  assert.deepEqual(english.prompt.texts,['已完成']);
  assert.deepEqual(english.restore({texts:['Complete']}).texts,['Status: Complete']);
});

test('Markdown captions translate independently of their destination and surrounding prose',()=>{
  const url='https://example.org/market_(returns)?id=10';
  const plan=translationPlan({language:'zh-CN',texts:['详情见 [full report]('+url+')。','[full report](/report/2)']});
  assert.deepEqual(plan.prompt.texts,['full report']);
  assert.deepEqual(plan.restore({texts:['完整报告']}).texts,['详情见 [完整报告]('+url+')。','[完整报告](/report/2)']);
});

test('signed fractions and decimal exponents reach the translator as one value',()=>{
  const amounts=['-.25','+.5E+3','−.7e-5','1.e-8','-3,210.05','-7/19'];
  const plan=translationPlan({language:'zh-CN',texts:amounts.map(v=>'Net change '+v+' USD.')});
  assert.deepEqual(plan.prompt.texts,['Net change ⟨value0⟩ ⟨term1⟩.']);
  assert.deepEqual(plan.restore({texts:['净变动 ⟨value0⟩ ⟨term1⟩。']}).texts,
    amounts.map(v=>'净变动 '+v+' USD。'));
});

test('translations cannot introduce numeric claims outside protected slots',()=>{
  const price=translationPlan({language:'zh-CN',texts:['Price reached $100.']});
  for(const sign of ['−','+ ','-','＋','－']){
    assert.throws(()=>price.restore({texts:['价格达到 '+sign+'⟨money0⟩。']}),/MODEL_FORMAT/);
  }
  for(const extra of ['上涨 15%','下跌 １５％','再加 $20','耗时 5 ms','截至 09:30','误差 -.25e-3']){
    assert.throws(()=>price.restore({texts:['价格达到 ⟨money0⟩，'+extra+'。']}),/MODEL_FORMAT/);
  }
  const label=translationPlan({language:'en',texts:['第一笔来自 RV_01。']});
  assert.deepEqual(label.restore({texts:['The first entry came from ⟨text0⟩.']}).texts,
    ['The first entry came from RV_01.']);
});
