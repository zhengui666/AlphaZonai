import {comparisonReference,catalogSourceRows,candidateCoverage,candidateTimingStages,duration,packs,codexAttempts,signalDirection,utcNanos} from './locale.js';
import {distributionData,selectionLabel,feedbackExamples,reportChanged} from './feedback.js';
import {benchmarkRows,factorBenchmarks} from './factor-benchmarks.js';
import {confirmationNotes,factorLibraryPage,libraryPath,libraryRef,libraryRoute,runLibraryId,sourceLink} from './factor-library.js';
import {methodStage} from './method-stage.js';
import {settingsPage} from './settings.js';
import {backtestActivity,mountPairedDiagnostics,nativeStatisticPanels,renderBacktests} from './backtests.js';
import {aiReview,nearestCurvePoint,reviewPath,reviewRoute} from './reviews.js';

import {evaluationsPage,labelTable} from './evaluations.js';

const $=id=>document.getElementById(id);
let savedLang;
try{savedLang=localStorage.getItem('alpha.locale');}catch{}
let lang=Object.hasOwn(packs,savedLang)?savedLang:(navigator.language.startsWith('zh')?'zh-CN':'en');
let runs=[],loaded=false,active,stream,selectedId,candidate,generation,errorCode,view,routeVersion=0;
let benchmarkSelection={};
let runListError=false;
let portfolioRun,portfolioId,portfolioItems,portfolioRequest,portfolioError=false;
let reviewMode='paper',reviewId,reviewList,reviewData,reviewError,reviewRef=[],aiController;
const targets=new Map();
const t=k=>Object.hasOwn(packs[lang],k)?packs[lang][k]:k;
const node=(name,text,cls)=>{const el=document.createElement(name);if(text!==undefined)el.textContent=text;if(cls)el.className=cls;return el;};
const number=(v,digits=5)=>v==null?'—':typeof v==='number'?new Intl.NumberFormat(lang,{maximumFractionDigits:digits}).format(v):v;
const paired=mountPairedDiagnostics($('pairedDiagnostics'),{t,node,number});
window.addEventListener('pagehide',()=>paired.clear());
const date=v=>{
  if(!v)return '—';
  const parsed=new Date(v);
  return Number.isNaN(parsed.getTime())?v:new Intl.DateTimeFormat(lang,{year:'numeric',month:'short',day:'numeric',timeZone:'UTC'}).format(parsed);
};
const makeOption=(value,text)=>{const el=node('option',text);el.value=value;return el;};
const take=(arr=[])=>Array.isArray(arr)?arr:[];
const state=(s,style=s)=>node('span',t(s||'empty'),'state '+(/^[-a-z_]+$/.test(style||'')?style:''));
const link=(text,url,cls)=>{const el=node('a',text,cls);el.href=url;return el;};
function lookup(k){return t('metric_'+k)==='metric_'+k?k.replaceAll('_',' '):t('metric_'+k);}
function err(code){errorCode=code;$('error').hidden=!code;$('error').textContent=code?t(code):'';}
async function api(path,body,signal){
  const init=body===undefined?{signal}:{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body),signal};
  const r=await fetch('/api'+path,init);const payload=await r.json();
  if(!r.ok)throw Object.assign(Error(payload.code||'SERVER_ERROR'),{field:payload.field,reason:payload.reason,params:payload.params});
  return payload;
}
function updateTargets(items){
  targets.clear();
  for(const target of items)targets.set(target.id,target.label);
  if(view==='run')render();
  else if(view==='backtests'&&portfolioItems)drawBacktests();
}
const settings=settingsPage({t,makeOption,table,api,updateTargets});
const runTitle=r=>{
  const dir=r.input?.direction?.trim()||r.direction?.trim();
  return dir?([...dir].length>150?[...dir].slice(0,150).join('')+'…':dir):t(r.preset);
};
const hashFor=(id,revisionId)=>'#run/'+encodeURIComponent(id)+(revisionId?'?revision='+encodeURIComponent(revisionId):'');
const library=factorLibraryPage({$,api,t,node,link,number,date,labelTable,lookup,properties,table,scoreTable,coverageRows:c=>candidateCoverage(c,lang),state,blank,hashFor});
const evaluations=evaluationsPage($('evaluations'),{api,t,node,mast,link,number,date,table,state,blank,panel,detailPanel,properties,scoreTable,
  coverageRows:c=>candidateCoverage(c,lang)});
const runUrl=id=>'/api/runs/'+encodeURIComponent(id);
const onAir=new Set(['queued','running','pausing','stopping']);
const timingLabel=stage=>t('timing_'+stage);

function timingValue(elapsed,since){
  if(!Number.isFinite(since))return Number.isFinite(elapsed)?duration(elapsed,lang):null;
  const timer=node('span',duration((elapsed??0)+Math.max(0,Date.now()-since),lang));
  timer.dataset.since=since;
  timer.dataset.elapsed=elapsed??0;
  return timer;
}
function updateTimers(){
  if(view!=='run'||document.hidden||!onAir.has(active?.status))return;
  const now=Date.now();
  for(const timer of $('detail').querySelectorAll('[data-since]')){
    timer.textContent=duration(Number(timer.dataset.elapsed)+Math.max(0,now-Number(timer.dataset.since)),lang);
  }
}

function stat(label,value,detail){
  const el=node('div',undefined,'stat');el.append(node('div',label,'label'),node('strong',value));
  if(detail!=null)el.append(node('small',detail));return el;
}
function properties(rows){
  const dl=node('dl',undefined,'properties');
  for(const [label,value] of rows){
    const group=node('div'),dd=node('dd');dd.append(value??'—');
    group.append(node('dt',label),dd);dl.append(group);
  }
  return dl;
}
function detailPanel(title,content){
  const el=node('details',undefined,'disclosure');el.append(node('summary',title),content);return el;
}
function panel(title,content,className=''){
  const el=node('section',undefined,'panel '+className);el.append(node('h2',title),content);return el;
}
function blank(text){
  const el=node('div',undefined,'blank');el.append(icon('file-text'),node('h2',text));return el;
}
function table(headers,rows){
  const el=node('table');const th=node('thead');const tr=node('tr');
  for(const h of headers){const x=node('th',h);x.scope='col';tr.append(x);}th.append(tr);el.append(th);
  const body=node('tbody');
  for(const row of rows){const line=node('tr');for(const val of row){const cell=node('td');if(val instanceof Node)cell.append(val);else cell.textContent=val??'—';line.append(cell);}body.append(line);}
  el.append(body);const wrapper=node('div',undefined,'table-scroll');wrapper.tabIndex=0;wrapper.append(el);return wrapper;
}
function scoreTable(result,format=number){
  const {scores,rawScores,selectionScores,rawSelectionScores,direction}=result;
  const columns=[];
  if(rawScores)columns.push([t('rawScore'),rawScores]);
  if(scores)columns.push([rawScores?t('orientedScore')+' · '+signalDirection(direction,t):t('scores'),scores]);
  if(rawSelectionScores)columns.push([t('supportedRaw'),rawSelectionScores]);
  if(selectionScores)columns.push([t('selectionScores'),selectionScores]);
  return table([t('statistic'),...columns.map(([heading])=>heading)],
    Object.keys(rawScores??scores??{}).map(key=>[lookup(key),...columns.map(([,values])=>format(values[key]))]));
}
function candidateTable(headers,rows){
  const wrapper=table(headers,rows);
  wrapper.classList.add('candidate-table');
  for(const row of wrapper.querySelector('tbody').rows){
    for(let i=2;i<row.cells.length;i++)row.cells[i].dataset.label=headers[i];
  }
  return wrapper;
}
function appendGenerationTiming(container,g,index,live=false){
  const wall=timingValue(g.timingsMs?.wall,live&&g.timingsMs?.wall==null?g.startedAt:undefined);
  const lead=timingValue(g.timingsMs?.leadPlanning,live?g.leadStartedAt:undefined);
  const rows=[];
  if(wall!==null)rows.push([t('generationWall'),wall]);
  if(lead!==null)rows.push([t('leadPlanning'),lead]);
  const report=codexAttempts(g.modelCalls);
  if(g.modelCalls)rows.push([t('modelCalls'),number(report.callCount,0)]);
  if(Number.isFinite(report.failedMs))rows.push([t('failedAttemptTime'),duration(report.failedMs,lang)]);
  if(rows.length)container.append(properties(rows));
  if(!report.attempts.length)return;
  const details=node('details',undefined,'disclosure');
  details.append(node('summary',t('generation')+' '+number(index,0)+' · '+t('codexAttempts')));
  details.ontoggle=()=>{
    if(!details.open||details.children.length>1)return;
    const timings=['queueMs','dispatchMs','firstEventMs','firstTextMs','toolMs','recoveryMs'];
    const attempts=report.attempts.map(a=>[
      a.id,number(a.number,0),[t('attempt_'+a.status),a.reason&&t(a.reason)].filter(Boolean).join(' · '),
      timingValue(a.durationMs,live&&a.status==='running'?a.startedAt:undefined),
      ...timings.map(key=>timingValue(a[key])),number(a.retryCount,0),number(a.replayCount,0),
      a.possibleDuplicateCharge?t('duplicateRisk'):'—',
    ]);
    details.append(table(['modelRequest','attemptNumber','status','attemptDuration',...timings,'retryCount','replayCount','billing'].map(t),attempts));
  };
  container.append(details);
}
function mast(tag,title){
  const header=node('header',undefined,'mast');header.append(node('div',tag,'eyebrow'),node('h1',title));return header;
}
function drawRuns(){
  $('recentReports').hidden=!runs.length;
  $('runs').replaceChildren(...runs.slice(0,6).map(r=>{
    const a=link('',hashFor(r.id),'report-link');
    a.title=runTitle(r)+' · '+t(r.status);
    if(r.id===selectedId)a.setAttribute('aria-current','page');
    const dot=node('i',undefined,'status-dot');dot.dataset.status=r.status;
    a.append(dot,node('span',runTitle(r),'rail-title'),node('small',r.id.slice(0,8)+' · '+date(r.created)));
    return a;
  }));
  for(const [id,mode] of [['overviewLink','overview'],['libraryLink','library'],['evaluationsLink','evaluations'],['backtestsLink','backtests'],['performanceLink','performance'],['settingsLink','settings']]){
    if(view===mode)$(id).setAttribute('aria-current','page');else $(id).removeAttribute('aria-current');
  }
  $('overviewLink').classList.toggle('parent-link',view==='run');
  const context=t(view==='run'?'report':view||'overview');
  $('contextTitle').textContent=view==='run'?context+' · '+selectedId.slice(0,8):context;
  document.title=context+' · AlphaZonai';
}
function overview(){
  $('methodMount').hidden=!loaded||!!runs.length;
  if(!$('methodMount').hidden&&!$('methodMount').firstChild)$('methodMount').append(methodStage(t,node,svg));
  $('latestReport').hidden=!runs.length;
  if(runs.length)$('latestReport').href=hashFor(runs[0].id);
  const counts={totalRuns:runs.length,activeRuns:runs.filter(r=>onAir.has(r.status)).length,
    pausedRuns:runs.filter(r=>r.status==='paused').length,completedRuns:runs.filter(r=>r.status==='completed').length};
  for(const [id,count] of Object.entries(counts))$(id).textContent=loaded?number(count,0):'—';
  $('reportFilters').hidden=!runs.length;
  $('reportProblem').hidden=!runListError;
  drawRegister();
}
function drawRegister(){
  const el=$('overviewContent');
  el.setAttribute('aria-busy',String(!loaded&&!runListError));
  if(!loaded){
    el.replaceChildren();
    if(!runListError)el.append(node('p',t('loading'),'register-loading'));
    return;
  }
  const query=$('reportQuery').value.trim().toLocaleLowerCase(lang),status=$('reportStatus').value;
  const visible=runs.filter(r=>(!status||r.status===status)&&
    [r.direction,t(r.preset),r.id].some(value=>value?.toLocaleLowerCase(lang).includes(query)));
  $('reportCount').textContent=runs.length&&(query||status)?t('filteredCount').replace('{shown}',number(visible.length)).replace('{total}',number(runs.length)):'';
  if(!visible.length){
    const box=blank(t(runs.length?'noMatchingReports':'noReports'));
    if(runs.length){
      const clear=node('button',t('clearFilters'));clear.type='button';
      clear.onclick=()=>{$('reportQuery').value='';$('reportStatus').value='';drawRegister();$('reportQuery').focus();};
      box.append(clear);
    }else box.append(node('p',t('startResearchHint')),node('code','alphazonai runs start --help'));
    el.replaceChildren(box);return;
  }
  const previousHref=el.contains(document.activeElement)?document.activeElement.getAttribute('href'):null;
  const rows=visible.map(r=>{
    const title=link('',hashFor(r.id),'report-record');
    const id=node('small',r.id.slice(0,8),'record-id');
    id.append(node('span',' · '+t('generation')+' '+number(r.current,0)+' · '+date(r.created),'record-compact'));
    title.append(node('span',runTitle(r),'record-title'),id);
    const created=node('time',date(r.created),'created-at');
    if(r.created){
      created.dateTime=r.created;
      created.append(node('small',r.created.slice(11,16),'record-time'));
    }
    const status=node('div');
    status.append(state(r.status));
    if(r.error)status.append(node('p',t(r.error),'problem'));
    else if(r.stopReason&&r.stopReason!=='limit')status.append(node('p',t(r.stopReason),'subtle'));
    return [title,status,number(r.current,0),created];
  });
  const ledger=table([t('research'),t('status'),t('generation'),t('createdUtc')],rows);
  ledger.classList.add('run-table');ledger.removeAttribute('tabindex');el.replaceChildren(ledger);
  if(previousHref)[...ledger.querySelectorAll('a')].find(a=>a.getAttribute('href')===previousHref)?.focus({preventScroll:true});
}
async function refreshRuns(){
  showToday();
  try{
    const items=take(await api('/runs'));
    if(loaded&&!runListError&&items.length===runs.length&&items.every((item,i)=>
      item.id===runs[i].id&&item.status===runs[i].status&&item.current===runs[i].current&&
      item.error===runs[i].error&&item.stopReason===runs[i].stopReason))return;
    runs=items;loaded=true;runListError=false;drawRuns();if(view==='overview')overview();
  }catch{runListError=true;if(view==='overview')overview();}
}
function showToday(){
  const now=new Date(),today=$('today');
  today.dateTime=now.toISOString().slice(0,10);
  today.textContent=new Intl.DateTimeFormat(lang,{weekday:'short',month:'short',day:'numeric',year:'numeric',timeZone:'UTC'}).format(now)+' · UTC';
}
$('reportQuery').oninput=drawRegister;
$('reportStatus').onchange=drawRegister;
$('retryReports').onclick=refreshRuns;
async function open(id,version,revisionId){
  $('detail').replaceChildren(blank(t('loading')));
  try{
    const result=await api('/runs/'+encodeURIComponent(id));
    if(selectedId!==id||version!==routeVersion)return;
    active=result;
    if(revisionId){
      const rowId=revisionId.split('@')[0];
      const gen=candidateGeneration(rowId);
      if(gen){
        generation=gen.index;candidate=rowId;
        $('detail').dataset.run=id;$('detail').dataset.section='factorAnalysis';
      }
    }
    render();
    if(revisionId)focusRevision(revisionId);
    const source=stream=new EventSource(runUrl(id)+'/events');
    let previous=active,refreshing=false,pending=false;
    const stillHere=()=>selectedId===id&&version===routeVersion;
    async function refresh(){
      pending=true;
      if(refreshing)return;
      refreshing=true;
      try{
        while(pending&&stillHere()){
          pending=false;
          const report=await api('/runs/'+encodeURIComponent(id));
          if(!stillHere())return;
          active=report;render();err();
        }
      }catch{if(stillHere()){previous=undefined;err('SERVER_ERROR');}}
      finally{refreshing=false;}
    }
    source.onopen=()=>{if(previous?.version)previous=undefined;};
    source.onmessage=e=>{
      if(!stillHere())return;
      try{
        const next=JSON.parse(e.data);
        if(next.id!==id||next.version===previous?.version)return;
        const summary=runs.find(r=>r.id===id);
        if(summary&&(summary.status!==next.status||summary.current!==next.current)){
          Object.assign(summary,{status:next.status,current:next.current,error:next.error,stopReason:next.stopReason});
          drawRuns();
        }
        const change=!previous||reportChanged(previous,next);
        previous=next;
        if(change){void refresh();return;}
        active.candidateSubmissions=next.candidateSubmissions;
        active.modelSubmissions=next.modelSubmissions;
        active.modelAttempts=next.modelAttempts;
        active.parallelOverride=next.parallelOverride;
        $('modelAttempts').textContent=number(active.modelAttempts,0);
        $('candidateBudget').textContent=used(active.candidateSubmissions,active.input.rules.maxCandidates);
        $('submissionBudget').textContent=used(active.modelSubmissions,active.input.rules.maxModelCalls);
        if(next.progress){
          const live=$('generationProgress');
          if(!live)return;
          active.progress=next.progress;
          live.replaceWith(progressView(active));
        }
      }catch{err('SERVER_ERROR');}
    };
  }catch(e){if(selectedId===id&&version===routeVersion)$('detail').replaceChildren(blank(t(e.message)));}
}
function route(){
  const version=++routeVersion;
  const hash=location.hash.slice(1);
  const review=reviewRoute(hash);
  const measurement=hash.match(/^evaluations(?:\/([0-9a-f-]{36}))?$/);
  const factor=libraryRoute(hash);
  const portfolio=hash.match(/^backtests(?:\/([^/]+)(?:\/([^/]+))?)?$/);
  const settingsRoute=hash.match(/^settings(?:\/(model|nautilus|review|data))?$/);
  reviewRef=review?.parts||[];
  aiController?.abort();
  const [path,params]=hash.split('?');
  const id=path.replace(/^run\//,'');
  const prior=selectedId,previousView=view;
  selectedId=/^[0-9a-f-]{36}$/i.test(id)?id:undefined;
  view=selectedId?'run':measurement?'evaluations':factor?'library':portfolio?'backtests':review?'performance':settingsRoute?'settings':'overview';
  stream?.close();stream=undefined;err();
  $('overview').hidden=view!=='overview';$('detail').hidden=view!=='run';$('settings').hidden=view!=='settings';$('performance').hidden=view!=='performance';
  $('library').hidden=view!=='library';$('backtests').hidden=view!=='backtests';
  if(view==='library')library.open(factor.id);else library.close();
  $('evaluations').hidden=!measurement;
  if(measurement)void evaluations.open(measurement[1]);else evaluations.close();
  if(!portfolio){portfolioRequest?.abort();portfolioRequest=undefined;paired.clear();}
  if(prior!==selectedId){active=undefined;candidate=undefined;generation=undefined;}
  drawRuns();
  if(view==='settings')settings.open(settingsRoute[1]||'model');else settings.close();
  if(view==='run')void open(selectedId,version,new URLSearchParams(params).get('revision'));
  else if(portfolio){
    [,portfolioRun,portfolioId]=portfolio;
    if(previousView==='backtests')drawBacktests();else void loadBacktests();
  }
  else if(view==='performance')void openReview(review.mode,review.id,version);
  else if(view==='overview')overview();
}

function drawBacktests(){
  const content=$('portfolioContent');
  $('portfolioProblem').hidden=!portfolioError;
  $('portfolioRefresh').disabled=Boolean(portfolioRequest);
  content.setAttribute('aria-busy',String(Boolean(portfolioRequest)));
  if(portfolioItems){
    const ui={t,node,link,icon,number,date,table,state,blank,makeOption,targets,lang,duration,detailPanel,properties};
    const focused=content.contains(document.activeElement)?document.activeElement:null;
    const href=focused?.getAttribute('href'),scroll=content.querySelector('.portfolio-list')?.scrollTop;
    content.replaceChildren(renderBacktests(portfolioItems,portfolioRun,portfolioId,ui));
    const list=content.querySelector('.portfolio-list');
    if(scroll&&list)list.scrollTop=scroll;
    if(href)[...content.querySelectorAll('a')].find(a=>a.getAttribute('href')===href)?.focus({preventScroll:true});
    else if(focused?.tagName==='SELECT')content.querySelector('select')?.focus({preventScroll:true});
  }else if(portfolioError)content.replaceChildren();
  else content.replaceChildren(blank(t('loading')));
}
async function loadBacktests(){
  const request=new AbortController();
  portfolioRequest=request;portfolioError=false;drawBacktests();
  try{
    const {backtests}=await api('/backtests',undefined,request.signal);
    if(request.signal.aborted)return;
    portfolioItems=backtests;
  }catch{
    if(request.signal.aborted)return;
    portfolioError=true;
  }
  portfolioRequest=undefined;drawBacktests();
}
$('portfolioRefresh').onclick=loadBacktests;

function svg(tag,attrs={}){
  const el=document.createElementNS('http://www.w3.org/2000/svg',tag);
  for(const [k,v] of Object.entries(attrs))el.setAttribute(k,v);
  return el;
}
function icon(name){
  const el=svg('svg',{class:'icon','aria-hidden':'true',focusable:'false'});
  el.append(svg('use',{href:'/assets/icons.svg#'+name}));return el;
}
const utc=value=>value?new Date(value).toISOString().slice(0,19).replace('T',' ')+(value.match(/T\d\d:\d\d:\d\d(\.\d+)/i)?.[1]||''):'—';
async function openReview(mode,id,version){
  reviewMode=mode;reviewId=id;reviewList=reviewData=reviewError=undefined;
  renderReview();
  try{
    const {reports}=await api('/performance');
    if(version!==routeVersion)return;
    reviewList=reports;
    reviewId=id||reports.find(r=>r.mode===mode)?.id;
    if(reviewId&&!reports.some(r=>r.mode===mode&&r.id===reviewId))throw Error('NOT_FOUND');
    renderReview();
    if(reviewId){
      const report=await api('/performance/'+encodeURIComponent(reviewId));
      if(version!==routeVersion)return;
      reviewData=report;renderReview();
    }
  }catch(e){if(version===routeVersion){reviewError=e.message;renderReview();}}
}
function renderReview(){
  aiController?.abort();
  for(const a of $('reviewModes').querySelectorAll('a')){
    if(a.hash===reviewPath(reviewMode))a.setAttribute('aria-current','page');else a.removeAttribute('aria-current');
  }
  const select=$('reviewSession'),content=$('reviewContent');
  const choices=(reviewList||[]).filter(r=>r.mode===reviewMode);
  $('reviewPicker').hidden=!choices.length;
  select.replaceChildren(...choices.map(r=>makeOption(r.id,[r.strategyId,r.accountId,utc(r.asOf)+' UTC'].join(' · '))));
  select.value=reviewId||'';
  content.setAttribute('aria-busy',String(!reviewError&&!reviewData&&(!reviewList||!!reviewId)));
  if(reviewError){content.replaceChildren(blank(t(reviewError)));return;}
  if(!reviewList||reviewId&&!reviewData){content.replaceChildren(blank(t('loading')));return;}
  aiController=new AbortController();
  const ai=aiReview(reviewMode,reviewData,reviewList,{lang,t,node,link,detailPanel,properties,makeOption,api,utc},aiController.signal);
  if(!reviewData){
    const empty=node('section',undefined,'panel snapshot-empty');
    const guidance=node('div',undefined,'snapshot-guidance'),command=node('div',undefined,'import-command');
    guidance.append(icon('layers'),node('h2',t(reviewMode==='live'?'noLiveReports':'noPaperReports')),
      node('p',t('importSnapshot')),link(t('nautilusSettings'),'#settings/nautilus','record'));
    const pre=node('pre');
    pre.append(node('code',['alphazonai performance import','  --report-file report.json','  --token-file strategy.token'].join(' \\\n')));
    command.append(node('strong',t('importReport')),pre);empty.append(guidance,command);
    content.replaceChildren(empty,ai);return;
  }
  const r=reviewData;
  const metadata=properties([[t('tradingStrategy'),r.strategyId],[t('account'),r.accountId],
    ...(r.coverageStart?[[t('snapshotStart'),utc(r.coverageStart)]]:[]),[t('snapshotTime'),utc(r.asOf)],[t('nodeSession'),r.sessionId]]);
  const ref=reviewRef;
  const instrument=ref[0]==='instrument'?ref[1]:null;
  const positions=instrument?r.positions.filter(p=>p.instrument===instrument):r.positions;
  const fills=instrument?r.fills.filter(f=>f.instrument===instrument):r.fills;
  const fillBox=node('div',undefined,'review-fills');
  function showFills(position){
    const tradeIds=new Set(position?.tradeIds);
    const rows=position?fills.filter(f=>f.instrument===position.instrument&&tradeIds.has(f.tradeId)):fills;
    fillBox.replaceChildren();
    if(position){
      const filter=node('div',undefined,'section-heading');
      const clear=node('button',t('allFills'));clear.type='button';
      clear.onclick=()=>{showFills();fillBox.focus();};
      filter.append(node('span',t('positionId')+' · '+position.id),clear);fillBox.append(filter);
    }
    fillBox.append(reviewLedger(
      ['fillTime','instrument','tradeSide','fillQuantity','fillPrice','currency','commission','liquidity','orderId','tradeId','positionId'],
      rows,f=>[utc(f.time),f.instrument,t(f.side),f.quantity,f.price,f.currency,f.commission,t(f.liquidity||'—'),f.orderId,f.tradeId,f.positionId],
      'noFills',ref[0]==='fill'?rows.findIndex(f=>f.instrument===ref[1]&&f.orderId===ref[2]&&f.tradeId===ref[3]):-1));
  }
  fillBox.tabIndex=-1;showFills();
  const positionRows=reviewLedger(
    ['positionId','instrument','positionSide','openedTime','closedTime','openQuantity','peakQuantity','positionPnl'],
    positions,p=>{
      let id=p.id;
      if(p.tradeIds?.length){
        const b=node('button',id,'record');b.type='button';b.setAttribute('aria-label',t('fillsForPosition')+' '+id);
        b.onclick=()=>{showFills(p);fillBox.focus();};id=b;
      }
      return [id,p.instrument,t(p.side),utc(p.opened),p.closed?utc(p.closed):t('openPosition'),p.quantity,p.peakQuantity,p.realizedPnl];
    },'noPositions',ref[0]==='position'?positions.findIndex(p=>p.id===ref[1]&&p.opened===ref[2]):-1);
  const metrics=currencyReview(r.currencies,ref[1]),params=Object.entries(r.parameters||{});
  const positionPanel=panel(t('positionReview'),positionRows);
  if(instrument){
    const header=node('div',undefined,'section-heading');
    header.append(node('h2',t('positionReview')+' · '+instrument),link(t('showAllInstruments'),reviewPath(reviewMode,r.id),'button'));
    positionPanel.firstChild.replaceWith(header);
  }
  metrics.append(detailPanel(t('tradingSession'),metadata));
  content.replaceChildren(metrics,ai,
    positionPanel,panel(t('executionReview')+(instrument?' · '+instrument:''),fillBox),
    panel(t('accountBalances'),r.balances.length?table([t('currency'),t('totalBalance'),t('freeBalance'),t('lockedBalance')],r.balances.map(b=>[b.currency,b.total,b.free,b.locked])):node('p',t('noBalances'),'subtle')));
  if(params.length){
    const values=properties(params.map(([k,v])=>[k,String(v)]));
    const idx=params.findIndex(([k])=>k===ref[1]);
    if(ref[0]==='parameter'&&idx>=0)values.children[idx].classList.add('ref-property');
    content.append(detailPanel(t('strategyParameters'),values));
  }
  const target=ref[0]==='position'||ref[0]==='fill'?content.querySelector('.ref-row'):
    ['currency','window','fees'].includes(ref[0])?metrics:instrument?positionPanel:ref[0]==='parameter'&&params.length?content.lastChild:null;
  if(target){if(target.tagName==='DETAILS')target.open=true;target.scrollIntoView({block:'center'});}
}
$('reviewRefresh').onclick=route;
$('reviewSession').onchange=e=>{location.hash=reviewPath(reviewMode,e.target.value);};

// Native timelines are chronological. Page newest-first without reversing the source.
function reviewLedger(keys,entries,cells,empty,selected=-1){
  if(!entries.length)return node('p',t(empty),'subtle');
  const wrapper=node('div',undefined,'review-ledger'),grid=node('div'),pager=node('div',undefined,'review-pages');
  const prev=node('button',t('newerRows')),next=node('button',t('olderRows')),range=node('span');
  range.setAttribute('role','status');prev.type=next.type='button';
  const size=25;
  let offset=selected<0?0:Math.floor((entries.length-selected-1)/size)*size;
  function draw(){
    const end=entries.length-offset,start=Math.max(0,end-size);
    grid.replaceChildren(table(keys.map(t),entries.slice(start,end).reverse().map(cells)));
    if(selected>=start&&selected<end)grid.querySelector('tbody').rows[end-selected-1].classList.add('ref-row');
    range.textContent=number(offset+1)+'–'+number(entries.length-start)+' / '+number(entries.length);
    prev.disabled=offset===0;next.disabled=start===0;
  }
  prev.onclick=()=>{offset-=size;draw();};next.onclick=()=>{offset+=size;draw();};
  pager.append(range,prev,next);wrapper.append(grid);if(entries.length>size)wrapper.append(pager);
  draw();return wrapper;
}
function currencyReview(currencies,currency){
  const body=node('div',undefined,'currency-review');
  const heading=node('div',undefined,'section-heading');
  const box=node('section',undefined,'panel review-performance');box.append(heading,body);
  heading.append(node('h2',t('closedPerformance')));
  if(!currencies.length){body.append(node('p',t('noCurrencyReport'),'subtle'));return box;}
  const selector=node('select');selector.setAttribute('aria-label',t('currency'));
  selector.append(...currencies.map(c=>makeOption(c.currency,c.currency)));heading.append(selector);
  if(currencies.some(c=>c.currency===currency))selector.value=currency;
  function draw(){
    const c=currencies[selector.selectedIndex];
    const win=c.winRate==null?'—':new Intl.NumberFormat(lang,{style:'percent',maximumFractionDigits:2}).format(c.winRate);
    const stats=properties([[t('realizedDrawdown'),c.maxDrawdown+' '+c.currency],[t('closedCount'),number(c.closedCount)],
      [t('winRate'),win],[t('profitFactor'),number(c.profitFactor,2)],[t('fillFees'),c.fees+' '+c.currency]]);
    stats.classList.add('review-stats');
    body.replaceChildren(pnlChart(c),stats);
    if(c.curve.length)body.append(detailPanel(t('chartData'),reviewLedger(['closedTime','cumulativePnl'],c.curve,p=>[utc(p.time),p.pnl+' '+c.currency],'noClosedHistory')));
  }
  selector.onchange=draw;draw();return box;
}
function pnlChart(c){
  const fig=node('figure',undefined,'pnl-chart'),caption=node('figcaption'),label=node('span',t('realizedNetPnl'),'pnl-label');
  const amount=node('strong',c.realizedPnl),value=node('div',undefined,'pnl-amount'),time=node('span',t('closedCurve'),'pnl-time');
  value.append(amount,node('span',c.currency));caption.append(label,value,time);fig.append(caption);
  const points=c.curve;
  if(!points.length){fig.append(node('p',t('noClosedHistory'),'pnl-empty'));return fig;}

  const plot=node('div',undefined,'pnl-plot'),scale=node('div',undefined,'pnl-scale'),surface=node('div',undefined,'pnl-surface');
  const graph=svg('svg',{viewBox:'0 0 1000 160',preserveAspectRatio:'none','aria-hidden':'true'});
  const nanos=time=>BigInt(Date.parse(time))*1000000n+BigInt((time.match(/T\d\d:\d\d:\d\d\.(\d+)/i)?.[1]||'').padEnd(9,'0').slice(3,9));
  const first=nanos(points[0].time),last=nanos(points.at(-1).time);
  let low=0,high=0;
  for(const p of points){low=Math.min(low,Number(p.pnl));high=Math.max(high,Number(p.pnl));}
  const xs=points.map(p=>first===last?500:8+984*Number(nanos(p.time)-first)/Number(last-first));
  const y=pnl=>high===low?80:6+148*(high-Number(pnl))/(high-low);
  const ticks=new Intl.NumberFormat(lang,{maximumSignificantDigits:3,notation:'compact'});
  for(const v of new Set([high,0,(high+low)/2,low])){
    graph.append(svg('line',{x1:0,y1:y(v),x2:1000,y2:y(v),class:v===0?'pnl-zero':'pnl-rule'}));
  }
  if(high===low)scale.classList.add('flat');
  scale.append(node('span',ticks.format(high)));
  if(high!==low)scale.append(node('span',ticks.format(low)));
  const path=['M',xs[0],y(0)];
  for(const [i,p] of points.entries())path.push('H',xs[i],'V',y(p.pnl));
  const line=svg('path',{d:path.join(' '),class:'pnl-line'}),cursor=svg('line',{y1:0,y2:160,class:'pnl-cursor'});
  const dot=svg('path',{class:'pnl-dot'});graph.append(line,cursor,dot);
  const slider=node('input');slider.type='range';slider.min='0';slider.max=String(points.length-1);slider.className='pnl-slider';
  slider.setAttribute('aria-label',t('inspectCloses'));slider.disabled=points.length===1;
  function readPoint(i,inspect){
    const point=points[i],x=xs[i],timestamp=utc(point.time)+' UTC';
    slider.value=String(i);slider.setAttribute('aria-valuetext',point.pnl+' '+c.currency+' · '+timestamp);
    dot.setAttribute('d','M '+x+' '+y(point.pnl)+' h 0');
    cursor.setAttribute('x1',x);cursor.setAttribute('x2',x);
    fig.classList.toggle('inspecting',inspect);
    label.textContent=t(inspect?'cumulativePnl':'realizedNetPnl');
    amount.textContent=inspect?point.pnl:c.realizedPnl;time.textContent=inspect?timestamp:t('closedCurve');
  }
  const reset=()=>readPoint(points.length-1,false);
  slider.onfocus=slider.oninput=()=>readPoint(Number(slider.value),true);slider.onblur=reset;
  surface.onpointerdown=surface.onpointermove=e=>{
    const rect=surface.getBoundingClientRect(),x=1000*(e.clientX-rect.left)/rect.width;
    readPoint(nearestCurvePoint(xs,x),true);
  };
  surface.onpointerleave=e=>{if(e.pointerType==='mouse'&&slider!==document.activeElement)reset();};
  reset();
  const axis=node('div',undefined,'pnl-axis');
  const firstStamp=utc(points[0].time),lastStamp=utc(points.at(-1).time);
  const subsecond=last>first&&last-first<1000000000n;
  function datePart(stamp){
    if(subsecond)return stamp.slice(11);
    return firstStamp.slice(0,10)===lastStamp.slice(0,10)?stamp.slice(11,19):stamp.slice(0,10);
  }
  const firstLabel=node('span',datePart(firstStamp)+' UTC');
  firstLabel.title=firstStamp+' UTC';axis.append(firstLabel);
  if(first!==last){
    const lastLabel=node('span',subsecond?'+'+(last-first)+' ns':datePart(lastStamp)+' UTC');
    lastLabel.title=lastStamp+' UTC';axis.append(lastLabel);
  }
  surface.append(graph,slider);plot.append(scale,surface,axis);fig.append(plot);
  return fig;
}
function marker(parent,text){const title=svg('title');title.textContent=text;parent.append(title);return parent;}
function inspectGeneration(index,id){
  generation=index;candidate=id;
  $('detail').dataset.section='factorAnalysis';
  render();
}
function generationChart(generations){
  const figure=node('figure',undefined,'generation-chart');
  const instrument=node('div',undefined,'generation-instrument'),readout=node('div',undefined,'generation-readout');
  const current=node('strong'),legend=node('dl',undefined,'generation-legend');
  const labels=['candidates','retainedParents','elite'];
  const values=labels.map(key=>{
    const item=node('div'),value=node('dd');item.append(node('dt',t(key),key),value);legend.append(item);return value;
  });
  const rows=generations.map(g=>[g.index,take(g.rows).length,take(g.parents).length,take(g.elites).length]);
  function read([index,...counts]){
    current.textContent=t('generation')+' '+number(index,0);
    values.forEach((value,i)=>value.textContent=number(counts[i],0));
  }
  read(rows.at(-1));readout.append(current,legend);
  const step=Math.max(1,Math.ceil(Math.max(...rows.flatMap(row=>row.slice(1)))/4));
  const plot=node('div',undefined,'generation-plot');
  const scale=node('div',undefined,'generation-scale'),bars=node('div',undefined,'generation-bars');
  scale.setAttribute('aria-hidden','true');
  for(let i=4;i>=0;i--)scale.append(node('span',number(i*step,0)));
  rows.forEach(([index,...counts],j)=>{
    const label=t('generation')+' '+number(index,0);
    const button=node('button',undefined,'generation-column');
    button.type='button';
    button.title=[label,...counts.map((v,i)=>t(labels[i])+' '+number(v,0))].join(' · ');
    button.setAttribute('aria-label',button.title);
    button.onpointerenter=button.onfocus=()=>read(rows[j]);
    button.onclick=()=>{inspectGeneration(index);$('generationPicker').focus();};
    const graph=svg('svg',{viewBox:'0 0 90 100',preserveAspectRatio:'none','aria-hidden':'true'});
    counts.forEach((v,i)=>{
      const height=v/(4*step)*100;
      graph.append(svg('rect',{x:i*30+3,y:100-height,width:24,height,class:labels[i]}));
    });
    button.append(graph);
    if(j===rows.length-1||j%Math.ceil(rows.length/8)===0){
      const tick=node('span',number(index,0),'generation-index');tick.setAttribute('aria-hidden','true');button.append(tick);
    }
    bars.append(button);
  });
  plot.append(scale,bars);
  instrument.append(readout,plot);
  figure.append(instrument,node('figcaption',t('inspectGeneration')),detailPanel(t('chartData'),
    table([t('generation'),...labels.map(t)],rows.map(row=>row.map(v=>number(v,0))))));
  return figure;
}
function distribution(g,group,k,rules){
  const fig=node('figure',undefined,'distribution');
  const {values:vals,thresholds:ref}=distributionData(g,group,k,rules);
  fig.append(node('figcaption',lookup(k)+(k==='rank_ic'?'':' · '+t('descriptiveOnly'))));
  if(!vals.length){fig.append(node('p',t('noScores'),'subtle'));return fig;}
  const bounds=[...vals,...ref.filter(Number.isFinite)];
  const min=Math.min(...bounds),max=Math.max(...bounds);
  const range=max-min;
  const plot=svg('svg',{viewBox:'0 0 220 72',role:'img','aria-label':lookup(k)+': '+number(vals[0])+' – '+number(vals.at(-1))});
  const x=n=>range===0?110:12+(n-min)/range*196;
  plot.append(svg('line',{x1:12,y1:54,x2:208,y2:54,class:'grid-line'}));
  for(let j=0;j<ref.length;j++)if(Number.isFinite(ref[j])){
    plot.append(marker(svg('line',{x1:x(ref[j]),x2:x(ref[j]),y1:10,y2:54,class:'reference '+(j?'elite':'qualified')}),t(j?'eliteThreshold':'qualifiedThreshold')+': '+number(ref[j])));
  }
  for(const [j,v] of vals.entries())plot.append(marker(svg('circle',{cx:x(v),cy:20+(j%4)*8,r:3,class:'sample'}),number(v)));
  const boundsRows=[[t('minScore'),number(vals[0])],[t('maxScore'),number(vals.at(-1))]];
  if(ref.some(Number.isFinite))boundsRows.push([t('qualifiedThreshold'),number(ref[0])],[t('eliteThreshold'),number(ref[1])]);
  fig.append(plot,properties(boundsRows));
  return fig;
}
function focusRevision(reference){
  const revision=$('revision-'+reference);
  if(revision){revision.open=true;revision.querySelector('summary').focus();}
  else $('candidate-result')?.focus();
}
function candidateGeneration(id){
  const generations=take(active.generations);
  const last=generations.at(-1);
  if(last?.selection?.controlGains&&last.selection.groups.some(group=>group.ordered.includes(id)))return last;
  return generations.find(g=>take(g.rows).some(row=>row.id===id));
}
function factorLink(reference){
  if(reference.startsWith('local:')||reference.startsWith('public:'))return libraryRef(reference,t,link);
  const [id]=reference.split('@');
  const gen=candidateGeneration(id);
  if(!gen){
    const baseline=active.factorLibrary?.selected?.find(f=>f.id===reference);
    if(!baseline)return node('span',reference,'tag');
    const button=node('button',baseline.name,'tag');button.type='button';
    button.onclick=()=>{
      $('report-nav-factorBenchmarks').click();
      const record=$('baseline-'+reference);
      record.open=true;record.querySelector('summary').focus();
    };
    return button;
  }
  const b=node('button',reference,'tag');b.type='button';
  b.onclick=()=>{
    inspectGeneration(gen.index,id);
    focusRevision(reference);
  };
  return b;
}
function holdoutNotes(g,row){
  return confirmationNotes(take(g.benchmarks).flatMap(group=>
    take(group.confirmation?.comparisons).filter(p=>p.candidateId===row.id)),t);
}
function sourcePanel(row,g){
  const latest=row.revisions.at(-1);
  const content=node('div',undefined,'candidate-content');
  if(row.duplicateOf)content.append(properties([[t('DUPLICATE_DESIGN'),factorLink(row.duplicateOf)]]));
  if(latest){
    const prediction=latest.evaluationPlan?.expectedDirection;
    content.append(properties([[t('hypothesis'),latest.hypothesis],[t('formula'),latest.formula],
      [t('evaluationMode'),t(latest.evaluationMode)],...(prediction?[[t('expectedDirection'),t('prediction_'+prediction)]]:[])]));
    if(latest.sources?.length)content.append(properties(latest.sources.map(source=>
      [t('sourceCitation'),source.url?sourceLink(source.url,link,source.title):source.title])));
  }
  for(const [label,measurement] of [['discoveryScores',row],['phase_confirmation',row.confirmation]]){
    if(!measurement)continue;
    if(measurement.scores||measurement.coverage||measurement.status)content.append(node('h3',t(label)));
    if(measurement.status)content.append(properties([[t('status'),t('confirmation_'+measurement.status)]]));
    if(measurement.scores)content.append(scoreTable(measurement));
    if(measurement.coverage)content.append(properties(candidateCoverage(measurement.coverage,lang)));
    if(measurement.detail)content.append(node('p',t(measurement.detail),'subtle'));
  }
  const compare=benchmarkRows(row,t);
  const gain=g.selection?.controlGains?.[row.id]&&g.selection.groups.some(group=>group.ordered.includes(row.id))
    ?g.selection.controlGains[row.id]:undefined;
  if(gain)compare.push([t('controlOrdering'),number(gain.adjustedGain??gain.minGain)],[t('directionTrials'),gain.trials]);
  if(compare.length)content.append(properties(compare));
  const pairs=take(g.benchmarks).flatMap(group=>['discovery','confirmation'].flatMap(phase=>
    take(group[phase]?.comparisons).filter(c=>c.candidateId===row.id).map(c=>[
      t('phase_'+phase),c.referenceKind==='control'?comparisonReference(c,t):factorLink(c.referenceId),
      t('comparison_'+c.status),number(c.delta?.rank_ic),number(c.coverage?.pairedRows,0),
    ])));
  if(pairs.length)content.append(table([t('stage'),t('referenceScore'),t('status'),t('rankDifference'),t('pairedRows')],pairs));
  content.append(properties([[t('selectionDecision'),t(selectionLabel(g,row))]]));
  const notes=holdoutNotes(g,row);
  if(notes)content.append(node('p',notes));
  if(row.promotion)content.append(properties([
    [t('promotion'),t('promotion_'+row.promotion.status)],
    ...(row.promotion.detail?[[t('reason'),t(row.promotion.detail)]]:[]),
  ]));
  if(row.baselineId)content.append(properties([
    [t(active.factorLibrary?.selected?.find(f=>f.id===row.baselineId)?.adaptation?'adaptedParent':'unchangedParent'),factorLink(row.baselineId)],
    [t('factorChange'),latest?.change],[t('changeRationale'),latest?.rationale],
  ]));
  if(row.parentFallback)content.append(properties([[t('selectionDecision'),t(row.parentFallback)]]));
  const parentLinks=node('div',undefined,'actions');
  parentLinks.append(...take(row.parents).map(factorLink));
  if(parentLinks.childNodes.length)content.append(node('h3',t('lineage')),parentLinks);
  for(const [i,revision] of take(row.revisions).entries()){
    const ref=revision.revisionId,body=node('div');
    body.append(link(t('openLibraryRevision'),libraryPath(runLibraryId(active.id,row,i)),'revision-library-link'));
    const refs=revision.parentLibraryIds;
    if(refs?.length){
      const parents=node('div',undefined,'actions');
      parents.append(node('span',t('parentRevisions')),...refs.map(factorLink));body.append(parents);
    }
    body.append(node('pre',revision.code));
    const entry=detailPanel([t('revision')+' '+ref,revision.operator??revision.stage].filter(Boolean).join(' · '),body);
    entry.id='revision-'+ref;content.append(entry);
  }
  if(take(row.reviews).length){
    const linked=row.reviews.some(r=>r.revisionId);
    const reports=table([...(linked?[t('revision')]:[]),t('stage'),t('status'),t('reason')],row.reviews.map(x=>[
      ...(linked?[x.revisionId?factorLink(x.revisionId):null]:[]),x.stage,state(x.pass?'passed':'failed',x.pass?'completed':'failed'),x.reason]));
    content.append(detailPanel(t('reviews'),reports));
  }
  const details=detailPanel(t('executionDetails'),properties([
    [t('candidate'),row.id],[t('researchRole'),row.role],[t('operator'),t(row.operation==='seed'?'seedOp':row.operation)],
    ...(row.brief?[[t('leadBrief'),row.brief]]:[]),
    ...Object.entries(row.sessions??{}).map(([role,id])=>[t(role+'Session'),id]),
    ...(row.promotion?.sessionId?[[t('promotionSession'),row.promotion.sessionId]]:[]),
    ...candidateTimingStages([row]).map(stage=>[timingLabel(stage),duration(row.timingsMs[stage],lang)]),
  ]));
  details.id='execution-'+row.id;
  content.append(details);
  const result=panel(latest?.name||row.id,content,'candidate-result');
  const header=node('div',undefined,'section-heading');
  const back=node('button',t('backToCandidates'),'secondary');back.type='button';
  back.onclick=()=>$('inspect-'+row.id)?.focus();
  header.append(result.firstChild);
  if(latest)header.append(link(t('openLibraryRevision'),libraryPath(runLibraryId(active.id,row,row.revisions.length-1)),'button'));
  header.append(back);result.prepend(header);
  result.id='candidate-result';result.tabIndex=-1;return result;
}
function strategyReport(strategies,runId){
  const all=node('div',undefined,'strategy-list');
  for(const item of Object.values(strategies)){
    const sec=node('article',undefined,'panel strategy');
    const header=node('div',undefined,'section-heading');
    const title=node('h3');title.append(link(item.plan?.title||item.id,'#backtests/'+runId+'/'+item.id));
    header.append(title,state('strategy_'+item.status,item.status));
    if(item.bundle)header.append(link(t('strategyDownload'),runUrl(runId)+'/strategies?download='+encodeURIComponent(item.id),'button secondary'));
    sec.append(header,properties([[t('strategyBacktestTarget'),targets.get(item.target)||item.target],[t('strategyBacktestStart'),date(item.start)],[t('strategyBacktestEnd'),date(item.end)],[t('strategyBrief'),item.brief||'—']]));
    if(item.blockedCallId)sec.append(node('p',t('modelRequest')+' · '+item.blockedCallId,'subtle'));
    if(item.blockedReason||item.error)sec.append(node('p',t(item.blockedReason||item.error),'problem'));
    if(item.skipped?.length)sec.append(detailPanel(t('omittedFactors'),table([t('candidate'),t('reason')],
      item.skipped.map(record=>[record.id,t(record.reason)]))));
    const metrics=item.bundle?.backtest?.metrics;
    if(metrics){
      const stats=node('div',undefined,'stat-grid');
      for(const [label,value] of backtestActivity(metrics,{t,number,duration,lang}))stats.append(stat(label,value));
      sec.append(node('h4',t('strategyBacktestMetrics')),stats);
      sec.append(...nativeStatisticPanels(metrics,{t,number,detailPanel,table,lang}));
      if(take(item.bundle.sourceCandidates).length)sec.append(properties([[t('sourceFactors'),item.bundle.sourceCandidates.join(' · ')]]));
      if(item.plan?.source)sec.append(detailPanel(t('code'),node('pre',item.plan.source)));
    }
    const ops=Object.entries(item.deployments||{});
    if(ops.length)sec.append(node('h4',t('deploymentReceipts')),table([t('strategyDeployTarget'),t('status'),t('instance'),t('reason')],ops.map(([id,op])=>[
      targets.get(id)||id,state('strategy_'+op.status,op.status),op.receipt?.instance,t(op.error||'—'),
    ])));
    all.append(sec);
  }
  return all;
}
function runLibraryParents(selection){
  const {requested,eligible,skipped}=selection;
  const details=node('details',undefined,'disclosure library-parent-report');
  const summary=t('libraryParents')+' · '+t('parentEligible')+' '+number(eligible.length,0)+' · '+t('skippedParents')+' '+number(skipped.length,0);
  details.append(node('summary',summary));
  details.ontoggle=()=>{
    if(!details.open||details.children.length>1)return;
    const reasons=new Map(skipped.map(item=>[item.id,item]));
    const rows=requested.map(id=>{
      const reason=reasons.get(id);
      const ref=reason?.code==='FACTOR_REVISION_MISSING'?node('code',id):libraryRef(id,t,link);
      return [ref,reason?t('skippedParents'):t('parentEligible'),reason?t(reason.code??reason.reason):null];
    });
    details.append(table([t('requestedParents'),t('selectionDecision'),t('reason')],rows));
  };
  return details;
}
const used=(value,limit)=>number(value,0)+' / '+number(limit,0);
function progressView(run){
  const {progress,current,status}=run;
  const info=node('div',undefined,'run-progress');
  info.id='generationProgress';
  const caption=node('div',undefined,'section-heading');
  caption.append(node('h2',t('generation')+' '+number(current,0)),node('strong',used(progress.completed,progress.total)));
  info.append(caption);
  if(onAir.has(status)){
    const bar=node('progress');
    bar.max=progress.total;bar.value=progress.completed;
    bar.setAttribute('aria-label',t('generationProgress'));info.append(bar);
    const activeCount=progress.activeCount??Object.keys(progress.active??{}).length;
    const parallel=run.parallelOverride===null?undefined:run.parallelOverride??run.input.rules.parallel;
    info.append(node('span',t('activeCandidates')+' · '+number(activeCount,0)+' · '+t('concurrency')+' '+(parallel??t('automatic'))));
  }
  const stages=Object.entries(progress.active??{}).map(([id,{stage}])=>id+' · '+timingLabel(stage));
  if(stages.length)info.append(node('span',stages.join('  /  '),'subtle'));
  if(progress.promotion)info.append(node('span',t('promotion')+' · '+used(progress.promotion.completed,progress.promotion.total)));
  appendGenerationTiming(info,progress,current,onAir.has(status));
  return info;
}
function render(){
  if(!active)return;
  const r=active,el=$('detail');
  if(el.dataset.run!==r.id){el.dataset.section='overview';benchmarkSelection={};}
  const generations=take(r.generations);
  const output=[];
  const head=mast(t('report'),t(r.preset)||t('research'));
  head.classList.add('report-mast');
  const meta=node('div',undefined,'mast-meta');
  meta.append(state(r.status),node('span',t('created')+' · '+date(r.created),'subtitle'));
  if(r.model)meta.append(node('span',r.model,'subtitle report-model'));
  if(generations.length||r.factorLibrary||r.webSearches?.length)meta.append(link(t('export'),runUrl(r.id)+'/export','button secondary'));
  const direction=r.input?.direction?.trim()||r.direction?.trim();
  if(direction)head.append(node('p',direction,'report-direction'));
  head.append(meta);output.push(head);
  if(r.blockedReason||r.error)output.push(node('p',t(r.blockedReason||r.error),'problem'));
  if(r.blockedCallId)output.push(node('p',t('modelRequest')+' · '+r.blockedCallId,'subtle'));
  if(r.possibleDuplicateCharges)output.push(node('p',t('possibleDuplicateCharges')+' · '+number(r.possibleDuplicateCharges,0),'problem'));
  if(r.usageComplete===false)output.push(node('p',t('usageIncomplete'),'subtle'));
  if(r.cleanupPending)output.push(node('p',t('cleanupPending'),'subtle'));
  const cov=r.discoveryCoverage??r.coverage;
  const stats=node('div',undefined,'stat-grid report-stats');
  const observations=stat(t('observedTimestamps'),number(cov?.observedTimestamps,0));
  const labeled=cov?.labelRows==null?null:t('labelRows')+' · '+number(cov.labelRows,0);
  stats.append(stat(t('assetCount'),number(cov?.instruments,0)),observations,stat(t(r.discoveryCoverage?'discoveryRows':'rows'),number(cov?.rows,0),labeled),stat(t('generations'),number(generations.length,0)));
  output.push(stats);
  const summary=node('section',undefined,'report-section'),analysis=node('section',undefined,'report-section');
  const last=generations.at(-1);
  if(last&&Object.keys(last.failures).length){
    const failures=Object.entries(last.failures).map(([code,count])=>[t(code),number(count,0)]);
    const failed=panel(t('candidateFailures'),table([t('reason'),t('candidates')],failures));
    if(last.firstFailure){
      const {code,candidateId,stage}=last.firstFailure;
      const first=node('p',[t('firstFailure'),t(stage),t(code)].join(' · ')+' ');
      first.append(factorLink(candidateId));failed.append(first);
    }
    summary.append(failed);
  }
  const sections=[['overview',summary]];
  if(r.progress?.total>0&&!generations.some(g=>g.index===r.current))summary.append(progressView(r));
  const input=r.input;
  const candidateBudget=node('span',used(r.candidateSubmissions,input.rules.maxCandidates));
  const submissionBudget=node('span',used(r.modelSubmissions,input.rules.maxModelCalls));
  const attempts=node('span',number(r.modelAttempts,0));
  candidateBudget.id='candidateBudget';submissionBudget.id='submissionBudget';attempts.id='modelAttempts';
  summary.append(properties([[t('candidateBudget'),candidateBudget],[t('submissionBudget'),submissionBudget],
    [t('modelAttempts'),attempts],
    [t('webResearch'),t(input.webResearch?'enabled':'disabled')],[t('localFactorSearch'),t(input.localFactorSearch?'enabled':'disabled')]]));
  if(r.stopReason)summary.append(node('p',t(r.stopReason),'subtle'));
  if(r.exposure?.overlaps?.length)summary.append(node('p',t('windowHistory')+' '+r.exposure.overlaps.map(o=>o.phase+' / '+o.query+' / '+o.id).join(' · '),'problem'));
  else if(r.exposure?.priorRuns?.length)summary.append(node('p',t('reusedWindow')+' '+r.exposure.priorRuns.join(' · '),'problem'));
  if(r.measurements)summary.append(properties(['distinctImplementations','admitted','passed'].map(key=>
    [t('measured_'+key),number(r.measurements[key],0)])));
  for(const [label,source] of [['phase_discovery',cov],['phase_confirmation',r.confirmationCoverage]]){
    if(source?.labelStats)summary.append(panel(t(label)+' · '+t('labelQuality'),labelTable(source.labelStats,{t,number,table})));
  }
  const settings=properties([...(r.runtime?[['Codex',r.runtime.version]]:[]),
    [t(r.profiles?'defaultModel':'model'),[r.connection,r.model].filter(Boolean).join('/')],[t('effort'),packs[lang]['effort_'+r.effort]||r.effort],[t('serviceTier'),packs[lang]['serviceTier_'+r.serviceTier]||r.serviceTier||t('serviceDefault')],
    [t('horizon'),number(input.horizon,0)],[t('startDate'),input.start],[t('endExclusive'),input.end],
    ...(r.benchmarkWindows?.discovery?[[t('discoveryEnd'),utcNanos(r.benchmarkWindows.discovery.endExclusiveNs)]]:[]),
    ...(input.evaluationMode?[[t('evaluationMode'),t(input.evaluationMode)]]:[]),
    ...(input.benchmarkComparisons==='all'?[[t('factorBenchmarks'),t('allBenchmarkComparisons')]]:[]),
    ...(input.decisionIntervalSeconds!=null?[[t('decisionIntervalSeconds'),number(input.decisionIntervalSeconds,0)],[t('maxQuoteAgeSeconds'),number(input.maxQuoteAgeSeconds,0)]]:[]),
    ...(cov?.decisionLabelRows!=null?[[t('quoteRows'),number(cov.quoteRows,0)],[t('decisionRows'),number(cov.decisionRows,0)],[t('decisionLabelRows'),number(cov.decisionLabelRows,0)]]:[]),
    ...catalogSourceRows(input.data,t),
    ...(input.instrumentField?[[t('instrumentField'),input.instrumentField]]:[]),
    ...(input.evaluationMode!=='cross_sectional'&&(input.targetField||cov?.targetField)?[[t('targetField'),cov?.targetField??input.targetField]]:[]),
    ...(cov?[[t('firstObservation'),cov.from],[t('lastObservation'),cov.through]]:[]),
    ...(cov?.columns?.length?[[t('featureColumns'),cov.columns.join(', ')]]:[]),
    [t('runId'),r.id],...(direction?[[t('direction'),direction]]:[])]);
  if(direction)settings.lastElementChild.className='parameter-direction';
  const shortlist=r.confirmationShortlist;
  if(shortlist)summary.append(detailPanel(t('confirmationShortlist')+' · '+number(shortlist.length,0),shortlist.length?
    table([t('revision'),t('factorDirection')],shortlist.map(item=>[factorLink(item.revisionId),signalDirection(item.direction,t)])):
    node('p',t('emptyShortlist'))));
  if(generations.length){
    sections.push(['factorAnalysis',analysis]);
    summary.append(panel(t('generationProgress'),generationChart(generations),'generation-history'));
    const selected=generations.find(g=>g.index===generation)||generations.at(-1);
    const rankedAcross=selected.selection.controlGains;
    const rankedIds=new Set(selected.selection.groups.flatMap(group=>group.ordered));
    const current=rankedAcross?{...selected,rows:[...selected.rows,...generations.filter(g=>g!==selected)
      .flatMap(g=>g.rows.filter(row=>rankedIds.has(row.id)))],benchmarks:generations.flatMap(g=>g.benchmarks??[])}:selected;
    const sel=node('select');sel.setAttribute('aria-label',t('generation'));
    sel.append(...generations.map(g=>makeOption(g.index,t('generation')+' '+number(g.index,0))));
    sel.value=current.index;
    sel.onchange=()=>{inspectGeneration(Number(sel.value));$('generationPicker').focus();};
    sel.id='generationPicker';
    const chartHeader=node('div',undefined,'section-heading');
    chartHeader.append(node('h2',current.rows?.some(c=>c.direction)?t('orientedScore'):t('discoveryScores')),sel);
    const score=node('section',undefined,'panel score-panel');
    score.append(chartHeader);
    if(rankedAcross)score.append(node('p',t('acrossGenerations'),'subtle'));
    if(!current.selection.groups.length)score.append(node('p',t('noRankedGroup'),'subtle'));
    for(const group of current.selection.groups){
      const plots=node('div',undefined,'distributions');
      plots.append(...current.keys.map(k=>distribution(current,group,k,input.rules)));
      score.append(node('h3',[t(group.mode),t('signal_'+group.signalKind),number(group.ordered.length,0)+' '+t('candidates'),
        t(group.quantileApplied?'withQuantile':'withoutQuantile')].join(' · ')),plots);
    }
    analysis.append(score);
    if(take(current.rows).length){
      const rows=current.rows.map(c=>{
        const name=take(c.revisions).at(-1)?.name;
        const b=node('button',undefined,'record candidate-record');
        b.id='inspect-'+c.id;b.append(node('span',name||c.id));
        if(name&&name!==c.id)b.append(node('small',c.id));
        const notes=c.promotion&&holdoutNotes(current,c);
        if(notes)b.append(node('small',notes));
        b.type='button';b.onclick=()=>{candidate=c.id;render();$('candidate-result')?.focus();};
        if(c.id===candidate)b.setAttribute('aria-pressed','true');
        const key=selectionLabel(current,c);
        const status=state(key,key==='elite'?'elite':key==='retainedParents'?'qualified':c.failure?'failed':'evaluated');
        return [b,status,...current.keys.map(k=>number((c.selectionScores??c.scores)?.[k]))];
      });
      const focus=current.rows.find(c=>c.id===candidate);
      if(focus)analysis.append(sourcePanel(focus,current));
      analysis.append(panel(t('candidates'),candidateTable([t('candidate'),t('status'),...take(current.keys).map(lookup)],rows),'table-panel candidates-panel'));
    }
    const examples=feedbackExamples(current.feedback);
    if(examples.length)analysis.append(panel(t('feedback'),table([t('status'),t('candidate'),t('hypothesis'),t('reason')],
      examples.map(row=>[t('example_'+row.group),factorLink(row.id),row.hypothesis,t(row.reason??row.failure??'—')]))));
    const audit=node('div');
    appendGenerationTiming(audit,current,current.index);
    if(audit.childElementCount)analysis.append(detailPanel(t('executionDetails'),audit));
    if(current.lead){
      const plan=node('div',undefined,'lead-plan');
      if(current.lead.sessionId)plan.append(properties([[t('leadSession'),current.lead.sessionId]]));
      plan.append(table([t('candidate'),t('leadBrief')],Object.entries(current.lead.briefs)));
      analysis.append(detailPanel(t('leadPlan'),plan));
    }
  }else summary.append(blank(t('noGenerations')));
  const selection=r.parentSelection;
  if(selection&&(selection.requested.length||selection.eligible.length||selection.skipped.length))summary.append(runLibraryParents(selection));
  const parameters=detailPanel(t('researchParameters'),settings);
  if(r.profiles){
    const rows=Object.entries(r.profiles).map(([role,m])=>[
      t('profile'+role[0].toUpperCase()+role.slice(1)),m.connection+'/'+m.model,packs[lang]['effort_'+m.effort]||m.effort,packs[lang]['serviceTier_'+m.serviceTier]||m.serviceTier||t('serviceDefault')]);
    parameters.append(table(['modelProfile','model','effort','serviceTier'].map(t),rows));
  }
  summary.append(parameters);
  if(r.factorLibrary||r.webSearches?.length||r.researchSearches?.length||generations.some(g=>g.benchmarks?.length)){
    sections.push(['factorBenchmarks',factorBenchmarks(r,benchmarkSelection,{t,lang,node,link,number,lookup,factorLink,panel,detailPanel,properties,table,scoreTable})]);
  }
  if(Object.keys(r.strategies||{}).length){
    sections.push(['strategyDelivery',strategyReport(r.strategies,r.id)]);
  }
  if(sections.length>1){
    const nav=node('div',undefined,'report-sections');nav.setAttribute('role','group');nav.setAttribute('aria-label',t('reportSections'));
    function show(key){
      el.dataset.section=key;
      sections.forEach(([name,section],i)=>{
        section.hidden=name!==key;nav.children[i].setAttribute('aria-pressed',String(name===key));
      });
    }
    for(const [key,section] of sections){
      const button=node('button',t(key));button.type='button';button.id='report-nav-'+key;
      section.id='report-section-'+key;section.setAttribute('aria-labelledby',button.id);
      button.setAttribute('aria-controls',section.id);button.onclick=()=>show(key);nav.append(button);
    }
    show(sections.some(([key])=>key===el.dataset.section)?el.dataset.section:'overview');
    output.push(nav);
  }
  el.dataset.run=r.id;
  output.push(...sections.map(([,section])=>section));
  // Keep disclosure and focus state across incoming snapshots.
  const previousFocus=document.activeElement;
  const priorControls=[...el.querySelectorAll('a,button,select,summary,[tabindex]')];
  const focusIndex=priorControls.indexOf(previousFocus);
  const expanded=new Set([...el.querySelectorAll('details[open]')].map(item=>item.dataset.key));
  el.replaceChildren(...output);
  updateTimers();
  for(const [sectionId,section] of sections){
    const scope=sectionId==='factorAnalysis'?[generation??generations.at(-1)?.index,candidate]:[];
    for(const [i,item] of section.querySelectorAll('details').entries()){
      item.dataset.key=[r.id,sectionId,...scope,item.id||i].join('/');
      if(expanded.has(item.dataset.key))item.open=true;
    }
  }
  if(focusIndex>=0){
    const nextControl=previousFocus.id?$(previousFocus.id):el.querySelectorAll('a,button,select,summary,[tabindex]')[focusIndex];
    if(nextControl?.tagName===previousFocus.tagName&&nextControl.textContent===previousFocus.textContent)
      nextControl.focus({preventScroll:true});
  }
}
function localize(){
  document.documentElement.lang=lang;
  for(const el of document.querySelectorAll('[data-i]'))el.textContent=t(el.dataset.i);
  for(const el of document.querySelectorAll('[data-placeholder]'))el.placeholder=t(el.dataset.placeholder);
  $('lang').value=lang;paired.render();
  $('methodMount').replaceChildren();
  showToday();
  err(errorCode);drawRuns();
  if(view==='overview')overview();else if(view==='run')render();else if(view==='library')library.render();else if(view==='evaluations')evaluations.render();else if(view==='backtests')drawBacktests();else if(view==='performance')renderReview();else if(view==='settings')settings.localize();
}
$('lang').onchange=e=>{lang=e.target.value;try{localStorage.setItem('alpha.locale',lang);}catch{}localize();};
document.querySelector('.skip').onclick=e=>{e.preventDefault();$('main').focus();};
window.addEventListener('hashchange',()=>{window.scrollTo(0,0);route();});
localize();route();void refreshRuns();
void api('/strategy-targets').then(data=>updateTargets(take(data.targets))).catch(()=>{});
setInterval(updateTimers,1000);
setInterval(()=>{if(!document.hidden)void refreshRuns();},25000);
