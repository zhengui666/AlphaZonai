import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {catalogSourceRows,candidateCoverage,candidateTimingStages,duration,foldReason,packs,providerAttempts,utcNanos} from '../web/locale.js';
import {feedbackParagraphs} from '../web/feedback.js';
import {libraryPath,libraryRef,libraryRoute,parentArgument,researchSourceRows,runLibraryId} from '../web/factor-library.js';
import {nativeStatValue} from '../web/portfolios.js';
import {nearestCurvePoint,reviewLabel,reviewPath,reviewRoute} from '../web/reviews.js';
import {initTargetAudit,initTargetCashAudit,modelUsageSummary,settingsPatch,targetValues} from '../web/settings.js';

test('English and Simplified Chinese cover every static and runtime UI label',async()=>{
  const template=await readFile(new URL('../web/index.html',import.meta.url),'utf8');
  const scripts=await Promise.all(['app','factor-benchmarks','factor-library','method-stage','portfolios','reviews','settings'].map(name=>readFile(new URL('../web/'+name+'.js',import.meta.url),'utf8')));
  assert.deepEqual(Object.keys(packs.en).sort(),Object.keys(packs['zh-CN']).sort());
  for(const match of template.matchAll(/data-(?:i|placeholder)="([^"]+)"/g)){
    for(const pack of Object.values(packs))assert.ok(pack[match[1]], match[1]);
  }
  for(const match of scripts.join('\n').matchAll(/\bt\('([^']+)'\)/g)){
    for(const pack of Object.values(packs))assert.ok(pack[match[1]], match[1]);
  }
});

test('portfolio scope is visible below the header independently of results',async()=>{
  const template=await readFile(new URL('../web/index.html',import.meta.url),'utf8');
  const section=template.split('<section id="portfolios"')[1]?.split('</section>')[0]??'';
  assert.match(section,/<h1 id="portfoliosTitle"[\s\S]*?<\/header>\s*<p class="subtle" data-i="portfolioScope"><\/p>[\s\S]*?<div id="portfolioContent"/);
});

test('receiver target cash audit checkbox round-trips and is hidden for deploy only',async()=>{
  const template=await readFile(new URL('../web/index.html',import.meta.url),'utf8');
  assert.match(template,/<span data-i="requireCashAudit"><\/span><input name="requireCashAudit" type="checkbox">/);
  const label={hidden:false},row={elements:{
    id:{value:'history'},label:{value:'History'},kind:{value:'local'},profile:{value:'/history.json'},
    role:{value:'both',onchange:()=>{}},marketContext:{value:''},
    requireCashAudit:{checked:false,disabled:false,dataset:{},closest:()=>label},
  }};
  const f=row.elements;
  const sessionSwitch={checked:false,disabled:false,dataset:{},closest:()=>({hidden:false})};
  const sessionFields={...f,requireSessionAudit:sessionSwitch};
  initTargetAudit(sessionFields,undefined,'requireSessionAudit');
  assert.ok(!Object.hasOwn(targetValues({elements:sessionFields}),'requireSessionAudit'));
  initTargetAudit(sessionFields,true,'requireSessionAudit');
  assert.equal(targetValues({elements:sessionFields}).requireSessionAudit,true);
  sessionSwitch.checked=false;
  assert.equal(targetValues({elements:sessionFields}).requireSessionAudit,false);
  initTargetCashAudit(f,undefined);
  assert.equal(label.hidden,false);
  assert.ok(!Object.hasOwn(targetValues(row),'requireCashAudit'));
  initTargetCashAudit(f,true);
  assert.equal(f.requireCashAudit.checked,true);
  f.label.value='History renamed';
  assert.equal(targetValues(row).requireCashAudit,true);
  f.role.value='deploy';f.role.onchange();
  assert.equal(label.hidden,true);
  assert.equal(f.requireCashAudit.disabled,true);
  assert.deepEqual(targetValues(row).roles,['deploy']);
  assert.equal(targetValues(row).requireCashAudit,true);
  f.role.value='backtest';f.role.onchange();
  assert.equal(label.hidden,false);
  f.requireCashAudit.checked=false;
  assert.equal(targetValues(row).requireCashAudit,false);
});

test('catalog data source displays localized rows without dropping custom selectors',()=>{
  for(const labels of Object.values(packs)){
    const t=(key:string)=>labels[key]??key;
    assert.deepEqual(catalogSourceRows({data_cls:'nautilus_trader.model.data:Bar'},t),[[labels.dataSource,labels.catalogType_Bar]]);
    assert.deepEqual(catalogSourceRows({data_cls:'my_feed:CustomBook',identifiers:['ABC','DEF'],
      instrumentOrBarTypeCount:2,projection:{field:'mid'},files:[]},t),[
      [labels.dataSource,'my_feed:CustomBook'],[labels.catalogIdentifiers,'ABC, DEF'],
      [labels.catalogIdentifierCount,'2'],['projection › field','mid'],
    ]);
  }
});

test('library links and CLI parent selection preserve the exact local and public revisions',()=>{
  const run='00000000-0000-4000-8000-000000000042',local='local:'+run+':0.1@2',publicId='public:series/v1?#%';
  assert.equal(runLibraryId(run,{id:'0.1',revisions:[{},{}]},1),local);
  assert.deepEqual(libraryRoute('library'),{});
  assert.equal(libraryRoute('settings'),undefined);
  for(const id of [local,publicId]){
    assert.deepEqual(libraryRoute(libraryPath(id).slice(1)),{id});
    for(const labels of Object.values(packs)){
      const ref=libraryRef(id,(key:string)=>labels[key],(title:string,href:string)=>({title,href}));
      assert.equal(ref.href,libraryPath(id));
      assert.equal(ref.title,(id===local?labels.localFactor:labels.publicFactor)+' · '+id);
    }
  }
  assert.equal(parentArgument([local,publicId]),"--parent-revisions '"+JSON.stringify([local,publicId])+"'");
});

test('public research citations link to the publication and keep its own market and horizon',()=>{
  const source={location:'https://example.org/library',reference:'https://example.org/publication',citation:'Authors (2020)',
    fitReason:'Uses quoted spreads',mechanism:'Spread reversal',requiredInputs:['bid','ask'],originalMarket:'Equities',originalHorizon:'1 day'};
  const link=(label:string,href:string)=>({label,href});
  for(const labels of Object.values(packs)){
    const t=(key:string)=>labels[key];
    const rows=Object.fromEntries(researchSourceRows(source,t,link));
    assert.deepEqual(rows,{[t('sourceCitation')]:link(source.citation,source.reference),[t('sourceFit')]:source.fitReason,
      [t('sourceMechanism')]:source.mechanism,[t('sourceInputs')]:'bid, ask',[t('originalMarket')]:'Equities',[t('originalHorizon')]:'1 day'});
    assert.equal(researchSourceRows({...source,reference:'javascript:void(0)'},t,link)[0][1],source.citation);
    assert.deepEqual(researchSourceRows({location:'prior-run'},t,link),[]);
  }
});

test('a preprint and its journal publication show their own citation links and dates',()=>{
  const preprint={location:'https://arxiv.org/abs/2501.01234v3',citation:'Lee. Quote imbalance. arXiv:2501.01234v3',
    revision:'v3',publication:{provider:'arxiv',arxivId:'2501.01234',published:'2025-01-03T11:12:13Z'}};
  const journal={location:'https://doi.org/10.1234/quotes',citation:'Lee. Quote imbalance. doi:10.1234/quotes',
    publication:{provider:'crossref',published:'2026-03'}};
  const link=(label:string,href:string)=>({label,href});
  for(const pack of Object.values(packs)){
    const rows=[preprint,journal].map(source=>researchSourceRows(source,(key:string)=>pack[key],link));
    assert.deepEqual(rows,[
      [[pack.sourceCitation,link(preprint.citation,preprint.location)],[pack.arxivSubmitted,'2025-01-03']],
      [[pack.sourceCitation,link(journal.citation,journal.location)],[pack.publicationDate,'2026-03']],
    ]);
  }
});

test('Nautilus P&L percentages, fractional statistics and missing values retain their units',()=>{
  const number=(value:number|null,digits:number)=>value==null?'—':new Intl.NumberFormat('en',{maximumFractionDigits:digits}).format(value);
  assert.equal(nativeStatValue('PnL% (total)',2.5,number),'2.5%');
  assert.equal(nativeStatValue('Win Rate',.55,number),'55%');
  assert.equal(nativeStatValue('Max Drawdown',-.15,number),'-15%');
  assert.equal(nativeStatValue('PnL (total)',-.00000001,number),'-0.00000001');
  assert.equal(nativeStatValue('PnL% (total)',.0003,number),'0.0003%');
  assert.equal(nativeStatValue('Win Rate',0,number),'0%');
  assert.equal(nativeStatValue('Win Rate',null,number),'—');
});

test('elapsed time preserves subsecond stages and hours across day boundaries',()=>{
  for(const lang of Object.keys(packs)){
    assert.match(duration(125,lang),/125/);
    assert.equal(duration(1_000,lang),'0:00:01');
    assert.equal(duration(100_923_000,lang),'28:02:03');
    for(const stage of ['queue','generation','preflightWait','preflight','review','repair','reviewRepair','factorScoring'])assert.ok(packs[lang]['timing_'+stage]);
  }
});

test('candidate timing columns use measured stages, including the combined stage in saved runs',()=>{
  assert.deepEqual(candidateTimingStages([{stage:'review',timingsMs:{queue:0,generation:4,preflight:1}},
    {stage:'repair',timingsMs:{review:2,factorScoring:0}}]),['queue','generation','preflight','review','repair','factorScoring']);
  assert.deepEqual(candidateTimingStages([{timingsMs:{generation:5,reviewRepair:7}}]),['generation','reviewRepair']);
  assert.deepEqual(candidateTimingStages([{stage:'preflightWait'},{stage:'preflight',timingsMs:{preflightWait:100}}]),
    ['preflightWait','preflight']);
  assert.deepEqual(candidateTimingStages([{}]),[]);
});

test('attempt report preserves observed events and totals only measured failed work and scheduled backoff',()=>{
  const first={number:1,status:'failed',durationMs:32,retryGapMs:74,reason:'overload'};
  const second={number:2,status:'failed',durationMs:70,firstResponseMs:10,backoffMs:200,reason:'stream_interrupted'};
  const third={number:3,status:'succeeded',durationMs:71,firstResponseMs:18};
  const interrupted={number:1,status:'interrupted'};
  const report=providerAttempts({'lead:0':{attempts:[first,second,third]},'0.0:generation':{attempts:[interrupted]}});
  assert.deepEqual(report,{callCount:2,attempts:[
    ...[first,second,third].map(a=>({id:'lead:0',...a})),{id:'0.0:generation',...interrupted}
  ],failedMs:102,backoffMs:200});
  assert.deepEqual(providerAttempts(),{callCount:0,attempts:[],failedMs:undefined,backoffMs:undefined});
});

test('UTC fold boundaries retain differences of one nanosecond',()=>{
  assert.equal(utcNanos('1767225599999999999'),'2025-12-31 23:59:59.999999999');
  assert.equal(utcNanos('1767225600000000000'),'2026-01-01 00:00:00');
  assert.equal(utcNanos('1767225600000000001'),'2026-01-01 00:00:00.000000001');
});

test('recorded walk-forward results distinguish empty discovery and sparse train or test data',()=>{
  for(const [locale,t] of Object.entries(packs)){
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
    assert.deepEqual(candidateCoverage({eligibleRows:100,abstained:60,outputMissing:2,abstentionRate:0.6,
      outputMissingRate:0.05,independentBlocks:3,sufficientSupport:false,supportedDirection:-1},lang),[
      [t.eligibleRows,'100'],[t.abstained,'60 / 100'],[t.outputMissing,'2 / 40'],[t.independentBlocks,'3'],
      [t.abstentionRate,'60%'],[t.outputMissingRate,'5%'],[t.activeSupport,t.supportInsufficient],
      [t.supportedDirection,t.inverseDirection],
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

test('the P&L cursor picks the closest recorded close on an uneven timeline',()=>{
  const xs=[8,80,80,600,992];
  assert.deepEqual([-1,36,80,339,340,1100].map(x=>nearestCurvePoint(xs,x)),[0,0,2,2,3,4]);
  assert.equal(nearestCurvePoint([500],0),0);
});
