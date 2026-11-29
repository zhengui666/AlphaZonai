import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {candidateCoverage,duration,foldReason,packs,utcNanos} from '../web/locale.js';
import {feedbackParagraphs} from '../web/feedback.js';
import {reviewLabel,reviewPath,reviewRoute} from '../web/reviews.js';
import {modelUsageSummary,settingsPatch} from '../web/settings.js';

test('English and Simplified Chinese cover every static and runtime UI label',async()=>{
  const template=await readFile(new URL('../web/index.html',import.meta.url),'utf8');
  const scripts=await Promise.all(['app','reviews','settings'].map(name=>readFile(new URL('../web/'+name+'.js',import.meta.url),'utf8')));
  assert.deepEqual(Object.keys(packs.en).sort(),Object.keys(packs['zh-CN']).sort());
  for(const match of template.matchAll(/data-i="([^"]+)"/g)){
    for(const pack of Object.values(packs))assert.ok(pack[match[1]], match[1]);
  }
  for(const match of scripts.join('\n').matchAll(/\bt\('([^']+)'\)/g)){
    for(const pack of Object.values(packs))assert.ok(pack[match[1]], match[1]);
  }
});

test('elapsed time preserves subsecond stages and hours across day boundaries',()=>{
  for(const lang of Object.keys(packs)){
    assert.match(duration(125,lang),/125/);
    assert.equal(duration(1_000,lang),'0:00:01');
    assert.equal(duration(100_923_000,lang),'28:02:03');
    for(const stage of ['queue','generation','reviewRepair','factorScoring'])assert.ok(packs[lang]['timing_'+stage]);
  }
});

test('UTC fold boundaries retain differences of one nanosecond',()=>{
  assert.equal(utcNanos('1767225599999999999'),'2025-12-31 23:59:59.999999999');
  assert.equal(utcNanos('1767225600000000000'),'2026-01-01 00:00:00');
  assert.equal(utcNanos('1767225600000000001'),'2026-01-01 00:00:00.000000001');
});

test('walk-forward reports distinguish pending, empty discovery, and sparse train or test data',()=>{
  for(const [locale,t] of Object.entries(packs)){
    assert.equal(foldReason(undefined,locale),t.noFoldResult);
    assert.equal(foldReason({train:[],test:null},locale),t.noDiscoveryElites);
    const failure='INSUFFICIENT_CROSS_SECTIONS';
    assert.equal(foldReason({train:[{failure},{failure}],test:null},locale),[t.noTrainingScores,t[failure]].join(' '));
    assert.equal(foldReason({test:{failure,detail:'3 / 5'}},locale),t[failure]+' · 3 / 5');
    assert.equal(foldReason({test:{scores:{ic:0}}},locale),'');
    assert.equal(foldReason({test:{scores:{ic:0,mi:null}}},locale),t.partialTestScores);
  }
});

test('candidate coverage shows the original and eligible denominators and only measured outputs',()=>{
  const c={scoringRows:1000,inputUnavailable:100,eligibleRows:900,abstained:60,outputMissing:40,scoredRows:800,missing:0.2};
  for(const [lang,t] of Object.entries(packs)){
    assert.deepEqual(candidateCoverage(c,lang),[
      [t.scoringRows,'1,000'],[t.inputUnavailable,'100 / 1,000'],[t.eligibleRows,'900 / 1,000'],
      [t.abstained,'60 / 900'],[t.outputMissing,'40 / 900'],[t.scoredRows,'800'],[t.missingValues,'20%'],
    ]);
    const preflight={scoringRows:12,inputUnavailable:12,eligibleRows:0,abstained:null,outputMissing:null,scoredRows:0,missing:null};
    assert.deepEqual(candidateCoverage(preflight,lang),[
      [t.scoringRows,'12'],[t.inputUnavailable,'12 / 12'],[t.eligibleRows,'0 / 12'],[t.scoredRows,'0'],
    ]);
    assert.deepEqual(candidateCoverage({periods:8,miPeriods:0,missing:0},lang),[
      [t.testedPeriods,'8'],[t.miPeriods,'0'],[t.missingValues,'0%'],
    ]);
  }
});

test('generation feedback displays the summary and preserves paragraph and line breaks in saved reports',()=>{
  const first='候选 0.2 通过评估。\n保留「价格」因子。';
  const second='Check the "size" field before retrying.';
  const summary=first+'\r\n\r\n'+second;
  const reply=JSON.stringify({summary});
  for(const notes of [reply,'```json\n'+reply+'\n```',{summary},summary]){
    assert.deepEqual(feedbackParagraphs(notes),[first,second]);
  }
});

test('empty and unusable feedback never render a JSON fragment or an empty paragraph',()=>{
  for(const notes of [undefined,null,'  ','{}','{"summary":"  "}','{"summary":{}','{"summary":["unexpected"]}']){
    assert.deepEqual(feedbackParagraphs(notes),[]);
  }
});

test('review references reopen the source mode and preserve native identifiers',()=>{
  const id='00000000-0000-4000-8000-000000000042';
  const parts=['fill','BTC/USDT','order+1','成交?#%'];
  const hash=reviewPath('live',id,parts.map(encodeURIComponent).join('/'));
  assert.deepEqual(reviewRoute(hash.slice(1)),{mode:'live',id,parts});
  assert.equal(reviewRoute('performance/paper')?.id,undefined);
  assert.equal(reviewRoute('settings/review'),undefined);
});

test('saving a section sends edited fields and preserves a token until explicitly cleared or replaced',()=>{
  const saved={python:'python3',targets:[{id:'node',roles:['deploy']}]};
  const token={name:'strategyToken',value:''};
  assert.deepEqual(settingsPatch(saved,{...structuredClone(saved),python:'/bin/python'},token,false),{python:'/bin/python'});
  assert.deepEqual(settingsPatch(saved,saved,token,true),{strategyToken:''});
  assert.deepEqual(settingsPatch(saved,{...saved,targets:[]},{...token,value:'replacement'},false),{targets:[],strategyToken:'replacement'});
});

test('model usage keeps provider histories separate and formats recorded totals and API estimates',()=>{
  const apiUsage={input:1000,output:40,reasoning:20,cacheRead:600,cacheWrite:10,totalTokens:1650,cost:{total:0.000000015}};
  const subscription={input:35,output:10,cacheRead:5,cacheWrite:0,totalTokens:50,cost:{total:0.012}};
  const models={'openai-codex/acme/model':subscription,'openai/acme/model':apiUsage};
  assert.deepEqual(modelUsageSummary(models,'en'),{total:'1,700',rows:[
    ['acme/model','OpenAI API','1,000','40','600','10','1,650','$0.000000015'],
    ['acme/model','ChatGPT','35','10','5','0','50','—'],
  ]});
  assert.deepEqual(modelUsageSummary({},'zh-CN'),{total:'0',rows:[]});
});

test('history identifies daily reviews by trading day and existing manual reviews by submission',()=>{
  const t=(k:string)=>packs['zh-CN'][k];
  const manual={created:'2026-11-27',status:'completed'};
  assert.equal(reviewLabel(manual,t,String),'手动复盘 · 2026-11-27 UTC · 复盘完成');
  assert.equal(reviewLabel({...manual,trigger:'daily',period:{date:'2026-11-26'}},t,String),'每日自动复盘 · 2026-11-26 · 复盘完成');
});
