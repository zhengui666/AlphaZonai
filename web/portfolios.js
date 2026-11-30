const totalPnl='PnL (total)',totalReturn='PnL% (total)',winRate='Win Rate';
const sharpe='Sharpe Ratio (252 days)',drawdown='Max Drawdown';

export function nativeStatValue(key,value,number){
  if(!Number.isFinite(value))return number(value);
  const fraction=key===winRate||key===drawdown;
  const percent=fraction||key===totalReturn;
  const result=fraction?value*100:value;
  const digits=percent?2:8;
  const tiny=result!==0&&Math.abs(result)<10**-digits;
  const formatted=tiny?Number(result.toPrecision(3)).toString():number(result,digits);
  return percent?formatted+'%':formatted;
}

export function backtestActivity(metrics,{t,number,duration,lang}){
  const rows=[];
  for(const [key,label] of [['filledOrders','strategyFills'],['orders','orders'],['positions','positions'],
    ['iterations','simulatedEvents'],['instruments','assetCount'],['bars','sourceBars']]){
    if(metrics[key]!=null)rows.push([t(label),number(metrics[key],0)]);
  }
  if(Number.isFinite(metrics.replayMs))rows.push([t('replayTime'),duration(metrics.replayMs,lang)]);
  return rows;
}

export function nativeStatisticPanels(metrics,{t,number,detailPanel,table}){
  const panels=[];
  for(const section of ['pnl','returns']){
    const rows=[];
    for(const [key,value] of Object.entries(metrics[section]??{})){
      if(value&&typeof value==='object'){
        for(const [name,stat] of Object.entries(value))rows.push([key+' · '+name,nativeStatValue(name,stat,number)]);
      }else rows.push([key,nativeStatValue(key,value,number)]);
    }
    if(rows.length)panels.push(detailPanel(t(section),table([t('statistic'),t('value')],rows)));
  }
  return panels;
}

const groupPath=runId=>'#portfolios/'+encodeURIComponent(runId);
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
  const outcomes=node('section',undefined,'portfolio-outcomes');
  outcomes.append(node('h3',t('portfolioOutcomes')));
  for(const [currency,stats] of Object.entries(metrics.pnl??{})){
    if(!stats||typeof stats!=='object')continue;
    const value=stats[totalPnl],amount=node('span',undefined,'pnl-amount');
    const formatted=nativeStatValue(totalPnl,value,number);
    const digits=node('strong',value>0?'+'+formatted:formatted);
    if(value>0)digits.className='gain';
    if(value<0)digits.className='loss';
    amount.append(digits,node('span',currency));
    const values=properties([[t('portfolioPnl'),amount],
      [t('portfolioReturn'),nativeStatValue(totalReturn,stats[totalReturn],number)],
      [t('winRate'),nativeStatValue(winRate,stats[winRate],number)]]);
    values.classList.add('portfolio-currency');outcomes.append(values);
  }
  if(outcomes.childElementCount===1)outcomes.append(node('p',t('portfolioNoCurrency'),'subtle'));
  body.append(outcomes);
  const risk=[];
  for(const [name,label] of [[sharpe,'portfolioSharpe'],[drawdown,'portfolioDrawdown']]){
    if(Number.isFinite(metrics.returns?.[name]))risk.push([t(label),nativeStatValue(name,metrics.returns[name],number)]);
  }
  if(risk.length)body.append(properties(risk));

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

export function renderPortfolios(groups,runId,strategyId,ui){
  const {t,node,link,blank,icon}=ui;
  const group=runId?groups.find(group=>group.runId===runId):groups.find(group=>group.strategies.some(item=>item.metrics))??groups[0];
  const choices=group?.strategies??[];
  const selected=strategyId?choices.find(item=>item.id===strategyId):choices.find(item=>item.metrics)??choices[0];
  if(!selected){
    if(runId){
      const missing=blank(t('portfolioMissing'));missing.append(link(t('portfolioAll'),'#portfolios'));return missing;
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
