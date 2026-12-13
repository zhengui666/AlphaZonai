import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {catalogSourceRows,candidateCoverage,candidateTimingStages,comparisonReference,duration,packs,codexAttempts,utcNanos} from '../web/locale.js';
import {evaluationsPage,eventSummary,labelRows} from '../web/evaluations.js';
import {benchmarkRows} from '../web/factor-benchmarks.js';
import {selectionLabel,distributionData,feedbackExamples,reportChanged} from '../web/feedback.js';
import {comparisonRows,confirmationNotes,libraryPath,libraryRef,libraryRoute,parentArgument,researchSourceRows,runLibraryId,stabilityRows} from '../web/factor-library.js';
import {nativeStatisticPanels} from '../web/backtests.js';
import {nearestCurvePoint,reviewLabel,reviewPath,reviewRoute} from '../web/reviews.js';
import {changedTargets,initTargetAudit,initTargetCashAudit,modelUsageSummary,settingsPatch,targetValues} from '../web/settings.js';

test('English and Simplified Chinese cover every static and runtime UI label',async()=>{
  const template=await readFile(new URL('../web/index.html',import.meta.url),'utf8');
  const scripts=await Promise.all(['app','factor-benchmarks','factor-library','method-stage','evaluations','backtests','reviews','settings'].map(name=>readFile(new URL('../web/'+name+'.js',import.meta.url),'utf8')));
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
  const section=template.split('<section id="backtests"')[1]?.split('</section>')[0]??'';
  assert.match(section,/<h1 id="backtestsTitle"[\s\S]*?<\/header>\s*<p class="subtle" data-i="portfolioScope"><\/p>[\s\S]*?<div id="portfolioContent"/);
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
  assert.equal(runLibraryId(run,{id:'0.1',revisions:[{},{libraryId:local}]},1),local);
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

test('backtests keep account balances separate and display fractional returns once',()=>{
  const currency={currency:'USD',openingBalance:'10.00',closingBalance:'15.00',balanceChange:'5.00',
    openPositions:0,inventory:[],returns:{mean:.1,samples:2}};
  const accounts=['A','B'].map(account=>({account,venues:['X'],currencies:[currency]}));
  const panels=nativeStatisticPanels({statistics:{status:'computed',engine:'engine',accounts}},{
    lang:'en',t:String,number:String,detailPanel:(name:string,rows:unknown)=>({name,rows}),table:(_:unknown,rows:unknown)=>rows,
  });
  assert.equal(panels[0].name,'engine · X · A · USD');
  assert.equal(panels[1].name,'engine · X · B · USD');
  assert.equal(Object.fromEntries(panels[0].rows)['Mean return per closed position, unannualized'],'10%');
  assert.equal(Object.fromEntries(panels[0].rows)['Realized P&L'],'Unavailable');
  assert.equal(Object.fromEntries(panels[2].rows).Total,'Separate account and currency results only');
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

test('attempt report preserves observed events and totals only measured failed work',()=>{
  const first={number:1,status:'failed',durationMs:32,recoveryMs:74,reason:'overload'};
  const second={number:2,status:'failed',durationMs:70,firstEventMs:10,replayCount:1,reason:'stream_interrupted'};
  const third={number:3,status:'succeeded',durationMs:71,firstEventMs:18};
  const interrupted={number:1,status:'interrupted'};
  const report=codexAttempts({'lead:0':{attempts:[first,second,third]},'0.0:generation':{attempts:[interrupted]}});
  assert.deepEqual(report,{callCount:2,attempts:[
    ...[first,second,third].map(a=>({id:'lead:0',...a})),{id:'0.0:generation',...interrupted}
  ],failedMs:102});
  assert.deepEqual(codexAttempts(),{callCount:0,attempts:[],failedMs:undefined});
});

test('UTC window boundaries retain differences of one nanosecond',()=>{
  assert.equal(utcNanos('1767225599999999999'),'2025-12-31 23:59:59.999999999');
  assert.equal(utcNanos('1767225600000000000'),'2026-01-01 00:00:00');
  assert.equal(utcNanos('1767225600000000001'),'2026-01-01 00:00:00.000000001');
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

test('selection plots use the recorded group, supported scores and actual floors',()=>{
  const row={id:'a',scores:{rank_ic:.1,mi:.2},selectionScores:{rank_ic:.03,mi:.4}};
  const group={ordered:['a'],quantileApplied:false,qualified:[.03,.4],elite:[.03,.4]};
  const g={keys:['rank_ic','mi'],rows:[row,{id:'b',scores:{rank_ic:.4}}],reasons:{a:'CONFIRMATION_FAILED'},parents:[],elites:[]};
  const rules={floors:[.002,.005],eliteFloors:[.004,.01]};
  assert.deepEqual(distributionData(g,group,'rank_ic',rules),{values:[.03],thresholds:[.002,.004]});
  const ranked={...group,ordered:['b','a'],quantileApplied:true,rankingMetric:'pairedGain'};
  assert.deepEqual(distributionData(g,ranked,'rank_ic',rules),{values:[.03,.4],thresholds:[.002,.004]});
  assert.deepEqual(distributionData(g,group,'mi',rules),{values:[.4],thresholds:[]});
  assert.equal(selectionLabel(g,row),'CONFIRMATION_FAILED');
  assert.equal(selectionLabel({...g,reasons:{a:'REVIEW_UNCONFIRMED'}},{...row,promotion:{status:'unconfirmed'}}),'promotion_unconfirmed');
  const feedback={sample:{positive:[],negative:[row],unscored:[{id:'x'}]}};
  assert.deepEqual(feedbackExamples(feedback).map(x=>x.group),['negative','unscored']);
});

test('run progress ticks do not trigger a full report read, transitions do',()=>{
  const first={current:1,status:'running',progress:{completed:0,total:4},modelSubmissions:1};
  const tick={...first,version:2,progress:{completed:1,total:4},modelSubmissions:2,modelAttempts:2};
  assert.equal(reportChanged(first,tick),false);
  assert.equal(reportChanged(tick,{...tick,possibleDuplicateCharges:1}),true);
  assert.equal(reportChanged(tick,{...tick,status:'blocked'}),true);
  assert.equal(reportChanged(tick,{...tick,current:2}),true);
  assert.equal(reportChanged(tick,{...tick,status:'paused'}),true);
  const stage=(status:string)=>({...tick,strategies:{a:{status:'validated',deployments:{receiver:{status}}}}});
  assert.equal(reportChanged(tick,stage('pushing')),true);
  assert.equal(reportChanged(stage('pushing'),stage('unknown')),true);
  assert.equal(reportChanged(stage('staged'),stage('staged')),false);
});

test('fixed controls without parents never turn discovery-only evidence into a holdout win',()=>{
  const t=(key:string)=>packs['zh-CN'][key]??key;
  const row={discoveryBenchmark:{status:'supported',detail:'discovery · control:trailing-return:3'}};
  const rows=benchmarkRows(row,t);
  assert.equal(rows.length,1);
  assert.match(rows[0][1],/发现期领先.*前 3 步收益/);
  assert.doesNotMatch(rows[0][1],/两段时间|留出/);
  assert.deepEqual(benchmarkRows({},t),[]);
  assert.match(benchmarkRows({...row,benchmark:{status:'unsupported',detail:'confirmation · control:price-level · NO_GAIN'}},t)[1][1],/当前价格.*未超过/);
});

test('rank comparisons show only measured days and keep delayed values paired with their own starts',()=>{
  for(const labels of Object.values(packs)){
    const t=(key:string)=>labels[key]??key;
    const day={days:1,meanGain:0};
    assert.deepEqual(stabilityRows(day,t,String),[[labels.pairedDays,'1'],[labels.dailyRankGain,'0']]);
    const delayed={minutes:0.5,groups:9,currentCandidate:0.02,candidate:-0.01,currentReference:0,reference:0.01};
    assert.equal(confirmationNotes([{diagnostic:true,status:'recycled',stability:{midpoint:delayed}}],t),
      [labels.knownRanks,labels.midpointReversal].join(' · '));
    assert.equal(confirmationNotes([{stability:{delayed:{...delayed,currentCandidate:-0.02}}}],t),'');
    assert.equal(confirmationNotes([{diagnostic:true,status:'no_gain'}],t),labels.diagnosticNoGain);
    assert.equal(confirmationNotes([{diagnostic:true,status:'unavailable'}],t),'');
    const rows=stabilityRows({...day,days:3,standardError:0,delayed},t,String);
    assert.deepEqual(rows.slice(2).map(([,v])=>v),['0','0.5','9','0.02 → -0.01','0 → 0.01']);
    assert.deepEqual(stabilityRows({...day,midpoint:delayed},t,String).slice(2).map(([,v])=>v),['9','0.02 → -0.01','0 → 0.01']);
    assert.equal(stabilityRows({...day,overlappingDays:true},t,String).at(-1)?.[1],labels.overlapCaution);
    const quality={trials:8,adjustedGain:-0.002};
    const discoveryBenchmark={status:'supported',detail:'discovery',quality};
    assert.deepEqual(benchmarkRows({discoveryBenchmark},t).slice(1),[[labels.directionTrials,8],[labels.adjustedRankGain,-0.002]]);
  }
});

test('extra controls show their diagnostic role and only the selected reference similarity',()=>{
  const coverage={similarity:{'control:price-level':{rankCorrelation:0,overlap:.5},
    'control:price-mid-gap':{rankCorrelation:-1,overlap:.875}}};
  for(const labels of Object.values(packs)){
    const t=(key:string)=>labels[key]??key;
    const pair={referenceId:'control:price-mid-gap',diagnostic:true,coverage};
    assert.equal(comparisonReference(pair,t),labels.controlMidGap+' · '+labels.factorRole_diagnostic);
    assert.deepEqual(comparisonRows(pair,t,String),[[labels.signalRankCorrelation,'-1'],[labels.signalOverlap,'87.5%']]);
    const original={referenceId:'control:price-level',coverage};
    assert.equal(comparisonReference(original,t),labels.controlPrice);
    assert.equal(comparisonRows(original,t,String)[0][1],'0');
    assert.deepEqual(comparisonRows({referenceId:'missing',coverage},t,String),[]);
  }
});

test('event results retain zero and distinguish no valid horizons from zero increases',()=>{
  const ui={number:String,t:(key:string)=>packs['zh-CN'][key]};
  const summary=eventSummary({hits:5,matured:5,up:0,upRate:0,meanReturn:-.03},ui);
  assert.match(summary,/上涨 0 \/ 5 \(0%\).*平均收益 -3%/);
  assert.match(eventSummary({hits:1,matured:0},ui),/没有可验证的到期记录/);
  const labels=labelRows({cross_sectional:{clock:'decisions',targetField:'quote_mid',horizonMinutes:5,
    maxAgeSeconds:0,validRows:7,coverage:.7,p50GapSeconds:0,p95GapSeconds:1,maxGapSeconds:2}},ui);
  assert.deepEqual(labels[0].slice(1),['quote_mid','决策时刻','5','0','7','70%','0','1','2']);
  const ages=labelRows({time_series:{clock:'observations'},cross_sectional:{clock:'decisions',
    p95QuoteEventAgeSeconds:0,p95TargetQuoteEventAgeSeconds:8,p95SourceAgeSeconds:3}},ui);
  assert.deepEqual(ages.map(row=>row.slice(-3)),[['—','—','—'],['0','8','3']]);
  assert.deepEqual(candidateCoverage({instruments:3,supportedInstruments:1},'zh-CN')[1],['有跨期证据的标的','1 / 3']);
});

test('measurement detail explains changed data and keeps links to the earlier measurement and reference',async()=>{
  const item={id:'latest',kind:'factor',revisionId:'public:subject',referenceIds:['local:reference'],status:'completed',
    previousMeasurement:{id:'last',snapshotId:'before',content:'changed'},snapshot:{snapshotId:'after'},
    scope:{data:{data_cls:'nautilus_trader.model.data:Bar'},start:'2026-10-01',end:'2026-10-02',horizon:5,evaluationMode:'time_series'},
    result:{overlap:'earlier',scopeMatch:'changed',controlDirectionSource:'original_universe',comparison:{comparisons:[
      {referenceId:'local:reference',referenceKind:'baseline',status:'no_gain',delta:{rank_ic:0},coverage:{pairedRows:12}},
      {referenceId:'control:displayed-imbalance',referenceKind:'control',diagnostic:true,status:'recycled',
        delta:{rank_ic:0},stability:{days:2,meanGain:0,standardError:0}},
    ]}}};
  const visible:unknown[]=[];
  const node=(name:string,text?:unknown)=>({name,text,append:(...values:unknown[])=>visible.push(...values)});
  const page=evaluationsPage({replaceChildren:()=>{},append:()=>{}},{
    api:async()=>item,t:(key:string)=>packs['zh-CN'][key],node,mast:node,link:(text:string,href:string)=>({text,href}),
    number:String,date:String,state:String,blank:node,panel:node,detailPanel:node,properties:(rows:unknown)=>rows,
    table:(_:unknown,rows:unknown)=>rows,
  });
  await page.open(item.id);
  const output=JSON.stringify(visible);
  assert.match(output,/数据已变更/);
  assert.match(output,/在来源期之前/);
  assert.match(output,/#evaluations\/last/);
  assert.ok(output.includes(libraryPath('local:reference')));
  assert.match(output,/未观察到增益/);
  assert.match(output,/原股票池的发现期/);
  assert.match(output,/盘口挂单量不平衡 · 诊断对照/);
  assert.match(output,/单独配对，不影响晋级/);
  assert.match(output,/按 UTC 日聚类的标准误/);
});

test('review and benchmark windows do not share an end label',()=>{
  assert.match(packs['zh-CN'].reviewWindowEnd,/（含）/);
  assert.match(packs['zh-CN'].dailyEnd,/不含/);
  assert.match(packs['zh-CN'].windowEnd,/不含/);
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
  const saved={python:'python3',targetsRevision:7,targets:[{id:'node',roles:['deploy']}]};
  const token={name:'strategyToken',value:''};
  assert.deepEqual(settingsPatch(saved,{...structuredClone(saved),python:'/bin/python'},token,false),{python:'/bin/python'});
  const a={factorSources:{local:['a'],public:['b']}},b={factorSources:{local:['a'],public:[]}};
  assert.deepEqual(settingsPatch(a,b),{factorSources:{public:[]}});
  assert.deepEqual(changedTargets([{id:'a'},{id:'x'}],[{id:'a'},{id:'x',requireCashAudit:true},{id:'z'}]),['x','z']);
  assert.deepEqual(settingsPatch(saved,saved,token,true),{strategyToken:''});
  assert.deepEqual(settingsPatch(saved,{...saved,targets:[]},{...token,value:'replacement'},false),{targets:[],targetsRevision:7,strategyToken:'replacement'});
});

test('Codex usage separates connections and preserves unknown counts',()=>{
  const apiUsage={inputTokens:1600,outputTokens:50,reasoningOutputTokens:20,cachedInputTokens:600,cacheWriteInputTokens:10,totalTokens:1650};
  const subscription={inputTokens:40,outputTokens:10,cachedInputTokens:5,totalTokens:50,incomplete:true};
  const models={'chatgpt/acme/model':subscription,'api-key/acme/model':apiUsage};
  assert.deepEqual(modelUsageSummary(models,'en'),{total:'1,700',incomplete:true,rows:[
    ['acme/model','OpenAI API','1,600','600','10','50','20','1,650','—'],
    ['acme/model','ChatGPT','40','5','—','10','—','50','—'],
  ]});
  assert.equal(modelUsageSummary({'chatgpt/unknown':{incomplete:true}},'en').total,'—');
  assert.deepEqual(modelUsageSummary({},'zh-CN'),{total:'0',incomplete:false,rows:[]});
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
