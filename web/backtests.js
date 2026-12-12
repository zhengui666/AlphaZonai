import {utcNanos} from './locale.js';

export function backtestActivity(metrics,{t,number,duration,lang}){
  const rows=[];
  for(const [key,label] of [['filledOrders','strategyFills'],['orders','orders'],['positions','positions'],
    ['iterations','simulatedEvents']]){
    if(metrics[key]!=null)rows.push([t(label),number(metrics[key],0)]);
  }
  if(Number.isFinite(metrics.replayMs))rows.push([t('replayTime'),duration(metrics.replayMs,lang)]);
  return rows;
}

export function nativeStatisticPanels(metrics,{t,number,detailPanel,table,lang}){
  const statistic=metrics.statistics;
  const label=(zh,en)=>lang==='zh-CN'?zh:en;
  const panels=[];
  const add=(title,rows)=>{
    const panel=detailPanel(title,table([t('statistic'),t('value')],rows));
    panel.open=true;
    panels.push(panel);
  };
  const {cashAudit:cash,sessionAudit:session}=metrics;
  if(cash)add(label('现金核对通过','Cash reconciled')+' · '+cash.currency,[
    [label('核对时点数','Checkpoints'),number(cash.checkpoints,0)],
    [label('首个时点现金','Cash at first checkpoint'),cash.openingCash],
    [label('末个时点现金','Cash at last checkpoint'),cash.closingCash],
    [label('已扣手续费','Fees charged'),cash.chargedCommission],
    [label('成交笔数','Fill events'),number(cash.fills,0)],
  ]);
  if(session)add(label('交易时段核对通过','Sessions reconciled')+' · '+session.calendar,[
    [label('核对时段数','Sessions checked'),number(session.sessions,0)],
    [label('成交笔数','Fill events'),number(session.fills,0)],
  ]);
  const missing=label('缺少可核实的数据','Unavailable');
  if(statistic?.status!=='computed'){
    add(t('portfolioOutcomes'),[[t('status'),statistic?.status==='not_computed'?
      label('本次回测没有启用统计分析','Analysis disabled for this run'):missing]]);
    return panels;
  }
  for(const account of statistic.accounts){
    const scope=[statistic.engine,account.venues.join(', ')||label('场所未知','Unknown venue'),account.account].join(' · ');
    for(const c of account.currencies){
      const rows=[
        [label('期初余额','Opening balance'),c.openingBalance??missing],
        [label('期末余额','Closing balance'),c.closingBalance??missing],
        [label('余额变化','Balance change'),c.balanceChange??missing],
        [label('已实现损益','Realized P&L'),c.realizedPnl??missing],
        [label('未平仓数','Open positions'),number(c.openPositions,0)],
      ];
      for(const position of c.inventory){
        const name=position.instrument+' × '+(position.quantity??'—');
        const reason=position.reason==='unsupported_valuation'?label('不支持该合约的估值','Unsupported valuation'):
          position.reason==='missing_quantity'?label('没有持仓数量','Missing quantity'):label('缺少报价','Missing quote');
        if(position.value==null){rows.push([name,reason]);continue;}
        const side=position.side==='bid'?label('买一','Bid'):label('卖一','Ask');
        const time=utcNanos(position.atNs)+' UTC';
        rows.push([name,position.value+' · '+side+' '+position.price+' · '+time]);
      }
      const {mean,samples}=c.returns;
      if(samples>0&&Number.isFinite(mean)){
        rows.push([label('逐仓平均回报（未年化）','Mean return per closed position, unannualized'),number(mean*100,5)+'%'],
          [label('样本数（每笔平仓一次）','Samples, one per closed position'),number(samples,0)]);
      }
      add(scope+' · '+c.currency,rows);
    }
  }
  const scope=[[label('权益收益率','Equity return'),label('缺少完整的估值和出入金记录','Valuations and funding flows are incomplete')]];
  if(statistic.accounts.length>1||statistic.accounts.some(a=>a.venues.length>1||a.currencies.length>1)){
    scope.push([label('合计','Total'),label('按账户和币种分列，未合计','Separate account and currency results only')]);
  }
  add(label('统计范围','Measurement scope'),scope);
  return panels;
}

const groupPath=runId=>'#backtests/'+encodeURIComponent(runId);
const nameOfGroup=(group,t)=>group.runDirection||t(group.runPreset||'research')+' · '+group.runId.slice(0,8);
const nameFor=(item,t)=>item.title||item.strategyClass||t('tradingStrategy')+' · '+item.id.slice(0,8);

function strategyDirectory(groups,selectedGroup,selected,ui){
  const {t,node,link,icon,number,makeOption}=ui;
  const directory=node('div',undefined,'portfolio-directory');
  const nav=node('nav',undefined,'portfolio-list');
  const heading=node('h2',t('portfolioLibrary'));heading.id='portfolioLibraryTitle';
  nav.setAttribute('aria-labelledby',heading.id);
  nav.append(heading,node('p',t('portfolioGroupBy'),'subtle'));
  const picker=node('label',undefined,'portfolio-picker'),select=node('select');
  picker.append(node('span',t('portfolioChoose')),select);
  for(const group of groups){
    const path=groupPath(group.runId),label=nameOfGroup(group,t);
    const section=node('section'),title=node('h3'),groupLink=link(label,path),options=node('optgroup');
    groupLink.title=label;title.append(groupLink);
    const counts=t('portfolioGroupCounts').replace('{total}',number(group.strategies.length,0))
      .replace('{tested}',number(group.strategies.filter(item=>item.metrics).length,0));
    section.append(title,node('p',counts,'portfolio-group-count'));options.label=label;
    for(const item of group.strategies){
      const href=path+'/'+encodeURIComponent(item.id),name=nameFor(item,t);
      const entry=link('',href,'portfolio-item');
      entry.append(node('span',name),node('small',t('strategy_'+item.status)));
      if(item===selected){entry.setAttribute('aria-current','page');entry.append(icon('chevron-right'));}
      section.append(entry);options.append(makeOption(href,name));
    }
    nav.append(section);select.append(options);
  }
  select.value=groupPath(selectedGroup.runId)+'/'+encodeURIComponent(selected.id);
  select.onchange=()=>{location.hash=select.value;};
  directory.append(nav,picker);
  return directory;
}

function backtestResults(metrics,ui){
  const {t,node,number,properties}=ui;
  const body=node('div',undefined,'portfolio-results');
  const counts=backtestActivity(metrics,ui);
  if(counts.length){
    const activity=node('section',undefined,'portfolio-activity');
    activity.append(node('h3',t('portfolioExecution')),properties(counts));
    body.append(activity);
  }
  body.append(...nativeStatisticPanels(metrics,ui));
  return body;
}

function strategyResult(group,item,ui){
  const {t,node,link,icon,state,date,properties,detailPanel,targets}=ui;
  const sheet=node('article',undefined,'portfolio-sheet');
  const header=node('header',undefined,'portfolio-heading'),top=node('div',undefined,'mast-meta');
  top.append(node('span','NautilusTrader · '+t('portfolioBacktest'),'eyebrow'),state('strategy_'+item.status,item.status));
  const title=node('h2',nameFor(item,t));title.id='portfolioStrategyTitle';sheet.setAttribute('aria-labelledby',title.id);
  const report=link('','#run/'+encodeURIComponent(group.runId),'portfolio-source');
  report.title=nameOfGroup(group,t);
  report.append(node('span',t('report')+' · '+report.title),icon('arrow-up-right'));
  header.append(top,title,report);
  const context=[];
  if(item.start||item.end)context.push([t('portfolioWindow'),date(item.start)+' – '+date(item.end)+' · '+t('portfolioEndExclusive')]);
  if(item.target)context.push([t('strategyBacktestTarget'),targets.get(item.target)||item.target]);
  if(context.length)header.append(properties(context));
  sheet.append(header);
  if(item.error)sheet.append(node('p',t(item.error),'problem'));
  if(item.metrics)sheet.append(backtestResults(item.metrics,ui));
  else sheet.append(node('p',t('portfolioNoResult'),'portfolio-pending'));

  const details=[[t('strategyPackage'),item.id]];
  if(item.strategyClass)details.push([t('tradingStrategy'),item.strategyClass]);
  if(item.nautilus)details.push(['NautilusTrader',item.nautilus]);
  if(item.sourceCandidates?.length)details.push([t('sourceFactors'),item.sourceCandidates.join(' · ')]);
  if(item.brief)details.push([t('strategyBrief'),item.brief]);
  sheet.append(detailPanel(t('portfolioDetails'),properties(details)));
  return sheet;
}

export function renderBacktests(groups,runId,strategyId,ui){
  const {t,node,link,blank,icon}=ui;
  const group=runId?groups.find(group=>group.runId===runId):groups.find(group=>group.strategies.some(item=>item.metrics))??groups[0];
  const choices=group?.strategies??[];
  const selected=strategyId?choices.find(item=>item.id===strategyId):choices.find(item=>item.metrics)??choices[0];
  if(!selected){
    if(runId){
      const missing=blank(t('portfolioMissing'));missing.append(link(t('portfolioAll'),'#backtests'));return missing;
    }
    const empty=node('section',undefined,'panel portfolio-empty snapshot-guidance');
    const report=link(t('portfolioBrowseResearch'),'#overview');
    report.append(icon('arrow-up-right'));
    empty.append(icon('layers'),node('h2',t('portfolioEmpty')),node('p',t('portfolioEmptyHint')),
      node('code','alphazonai strategies build --help'),report);
    return empty;
  }
  const layout=node('div',undefined,'portfolio-layout');
  layout.append(strategyDirectory(groups,group,selected,ui),strategyResult(group,selected,ui));
  return layout;
}

const diagnosticPath='/api/backtests?view=paired-diagnostics';
const diagnosticId=/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const diagnosticStatus={
  not_started:'pairedNotStarted',running:'pairedRunning',unknown:'pairedUnknown',timeout:'pairedTimeout',failed:'pairedFailed',
  completed_terminal_diagnostics:'pairedCompleted',unresolved:'pairedUnresolved',
};
const diagnosticOutcome={
  completed_no_fills:'pairedNoFills',completed_with_fills:'pairedWithFills',unresolved_terminal:'pairedUnresolved',
};
const diagnosticCounts=[
  ['orders','orders'],['filledOrders','strategyFills'],['fillEvents','pairedFillEvents'],
  ['openPositions','pairedOpenPositions'],
];
const own=(o,k)=>typeof k==='string'&&Object.hasOwn(o,k);

export function mountPairedDiagnostics(root,{t,node,number},page=location,request=fetch){
  const local=page.protocol==='http:'&&['127.0.0.1','localhost','[::1]'].includes(page.hostname);
  root.hidden=!local;
  if(!local)return {clear(){},render(){}};
  const field=root.querySelector('[data-paired-token]'),lookup=root.querySelector('[data-paired-lookup]');
  const start=root.querySelector('[data-paired-start]'),forget=root.querySelector('[data-paired-clear]');
  const cancel=root.querySelector('[data-paired-cancel]'),status=root.querySelector('[data-paired-status]');
  const result=root.querySelector('[data-paired-result]');
  let token='',current,record,message='pairedIdle';

  function render(){
    lookup.disabled=!!current||(!token&&!field.value);
    start.disabled=!!current||!token||record?.status!=='not_started';
    cancel.hidden=!current;
    forget.disabled=!token&&!field.value&&!record&&!current;
    const arm=record?.stage==='candidate'?'pairedCandidate':record?.stage==='control'?'pairedControl':null;
    status.textContent=(arm?t(arm)+' · ':'')+t(message);
    result.setAttribute('aria-busy',String(!!current));
    result.replaceChildren();
    if(!record?.arms)return;
    for(const [arm,label] of [['candidate','pairedCandidate'],['control','pairedControl']]){
      const a=record.arms[arm],pane=node('section',undefined,'paired-diagnostic-arm'),dl=node('dl');
      pane.append(node('h3',t(label)),node('p',t(diagnosticOutcome[a.outcome]),'subtle'));
      for(const [key,label] of diagnosticCounts)dl.append(node('dt',t(label)),node('dd',number(a[key],0)));
      pane.append(dl);result.append(pane);
    }
  }
  function clear(next='pairedIdle'){
    current?.abort();current=undefined;
    token='';field.value='';record=undefined;message=next;render();
  }
  async function perform(method){
    if(current)return;
    const starting=method==='POST';
    if(starting&&(!token||record?.status!=='not_started'||!diagnosticId.test(record.id)))return;
    if(!starting&&field.value){
      token=field.value;field.value='';
      if(!/^[!-~]{32,256}$/.test(token)){clear('pairedUnavailable');return;}
    }
    if(!token)return;
    const id=starting?record.id:undefined;
    const controller=new AbortController();
    current=controller;record=undefined;message='loading';render();
    try{
      const headers={Authorization:'Bearer '+token};
      if(starting)headers['Content-Type']='application/json';
      const response=await request(diagnosticPath,{method,headers,mode:'same-origin',credentials:'omit',
        redirect:'error',cache:'no-store',referrerPolicy:'no-referrer',signal:controller.signal,
        ...(starting?{body:JSON.stringify({id})}:{})});
      if(current!==controller)return;
      if(!response.ok){
        clear(response.status===401?'pairedAuth':'pairedUnavailable');return;
      }
      const data=await response.json();
      if(current!==controller)return;
      if(typeof data?.id!=='string'||!diagnosticId.test(data.id)||!own(diagnosticStatus,data.status)||
        (starting&&(data.id!==id||data.status==='not_started')))throw Error('Unexpected diagnostic response');
      const summary=['completed_terminal_diagnostics','unresolved'].includes(data.status);
      const arms={};
      if(summary){
        for(const arm of ['candidate','control']){
          const a=data.arms?.[arm];
          if(!own(diagnosticOutcome,a?.outcome)||!diagnosticCounts.every(([key])=>
            Number.isSafeInteger(a[key])&&a[key]>=0))throw Error('Unexpected diagnostic summary');
          arms[arm]={outcome:a.outcome,...Object.fromEntries(diagnosticCounts.map(([key])=>[key,a[key]]))};
        }
      }
      record={id:data.id,status:data.status,stage:data.stage,...(summary?{arms}:{})};
      message=diagnosticStatus[data.status];
    }catch{
      if(current===controller)clear('pairedUnavailable');
    }finally{
      if(current===controller){current=undefined;render();}
    }
  }
  field.oninput=()=>{
    current?.abort();current=undefined;token='';record=undefined;message='pairedIdle';render();
  };
  lookup.onclick=()=>perform('GET');
  start.onclick=()=>perform('POST');
  forget.onclick=()=>clear();
  cancel.onclick=()=>clear('pairedWaitCanceled');
  root.ontoggle=()=>{if(!root.open)clear();};
  render();
  return {clear,render};
}
