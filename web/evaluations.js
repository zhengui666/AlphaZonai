import {catalogSourceRows,comparisonReference,signalDirection} from './locale.js';
import {libraryPath,rankGain} from './factor-library.js';

const ageColumns=stats=>stats?.cross_sectional?.p95QuoteEventAgeSeconds==null?[]:
  ['p95QuoteEventAgeSeconds','p95TargetQuoteEventAgeSeconds','p95SourceAgeSeconds'];

export function labelRows(stats,{t,number}){
  const rows=[];
  for(const [mode,metric] of Object.entries(stats??{})){
    rows.push([t(mode),metric.targetField,t('clock_'+metric.clock),number(metric.horizonMinutes,0),
      metric.maxAgeSeconds==null?t('noAgeLimit'):number(metric.maxAgeSeconds),
      number(metric.validRows,0),metric.coverage==null?'—':number(100*metric.coverage,2)+'%',
      number(metric.p50GapSeconds),number(metric.p95GapSeconds),number(metric.maxGapSeconds),
      ...ageColumns(stats).map(key=>metric[key]==null?'—':number(metric[key],2))]);
  }
  return rows;
}
export function labelTable(stats,ui){
  return ui.table(['evaluationMode','targetField','labelClock','horizon','labelAge','labelRows','labelCoverage',
    'p50Gap','p95Gap','maxGap',...ageColumns(stats)].map(ui.t),labelRows(stats,ui));
}

export function eventSummary(result,{t,number}){
  const {hits,matured,up,meanReturn,upRate}=result;
  const headline=[t('hits')+' '+number(hits,0),t('matured')+' '+number(matured,0)];
  if(!matured)return [...headline,t('noMatured')].join(' · ');
  return [...headline,t('up')+' '+number(up,0)+' / '+number(matured,0)+' ('+number(100*upRate,2)+'%)',
    t('meanReturn')+' '+number(100*meanReturn,4)+'%'].join(' · ');
}

export function evaluationsPage(root,ui){
  const {api,t,node,mast,link,number,date,table,state,blank,panel,detailPanel,properties,scoreTable}=ui;
  let request,timer,selected,data;
  function detail(item){
    const {scope,snapshot,result}=item;
    const body=node('div',undefined,'measurement');
    body.append(properties([[t('status'),state(item.status)],[t('created'),date(item.created)],
      [t('measurementId'),item.id],...(item.revisionId?[[t('revision'),link(item.revisionId,libraryPath(item.revisionId))]]:[])]));
    if(item.error)body.append(node('p',t(item.error),'problem'));
    if(item.exposure?.overlaps.length)body.append(node('p',t('measurementHistory')+' '+item.exposure.overlaps.map(o=>o.phase+' / '+o.query+' / '+o.id).join(' · '),'problem'));
    if(item.previousMeasurement){
      const {id,content,snapshotId}=item.previousMeasurement;
      body.append(properties([
        [t('previousMeasurement'),link(id,'#evaluations/'+id)],
        [t('measurementContent'),node('span',t('measurementContent_'+content),content==='changed'?'problem':'')],
        [t('previousSnapshot'),snapshotId],[t('currentSnapshot'),snapshot?.snapshotId],
      ]));
    }
    if(item.kind==='event'&&result){
      const describe=condition=>[t('dropGreaterThan')+' '+number(100*condition.dropThreshold,6)+'%',
        number(condition.horizon)+' '+t('minutes'),t(condition.cooldown?'eventCooldown':'eventEvery')].join(' · ');
      const requested=describe({...item,horizon:scope.horizon});
      const measured=describe(result.condition);
      body.append(node('h2',eventSummary(result,ui)),properties([
        [t('requestedCondition'),requested],[t('measuredCondition'),measured],[t('targetField'),result.condition.targetField],
        ...['eligibleRows','missing','flat','overlapping','suppressed'].map(key=>[t(key),number(result[key],0)]),
      ]));
      if(result.overlapping)body.append(node('p',t('overlapCaution'),'subtle'));
    }else if(result){
      body.append(properties([[t('factorDirection'),result.direction?signalDirection(result.direction,t):t('noDirection')],
        ...(item.directionFrom?[[t('directionFrom'),link(item.directionFrom,'#evaluations/'+item.directionFrom)]]:[]),
        ...(result.controlDirectionSource==='original_universe'?[[t('controlDirectionSource'),t('originalUniverse')]]:[]),
        [t('sampleWindow'),t('overlap_'+result.overlap)],[t('scopeMatch'),t('scope_'+result.scopeMatch)]]));
      if(result.rawScores)body.append(scoreTable(result));
      if(result.coverage)body.append(properties(ui.coverageRows(result.coverage)));
      const {comparisons,failure}=result.comparison;
      if(failure)body.append(node('p',t(failure),'problem'));
      if(comparisons.some(pair=>pair.diagnostic))body.append(node('p',t('diagnosticHint'),'subtle'));
      if(comparisons.length)body.append(panel(t('benchmarkEvidence'),
        table(['referenceScore','pairedRows','rankDifference','status','reason'].map(t),comparisons.map(pair=>[
          pair.referenceKind==='control'?comparisonReference(pair,t):link(pair.referenceId,libraryPath(pair.referenceId)),
          number(pair.coverage?.pairedRows,0),rankGain(pair,ui),
          t('comparison_'+pair.status),pair.reason&&t(pair.reason),
        ]))));
      body.append(detailPanel(t('measurementDetails'),node('pre',JSON.stringify(result.comparison,null,2))));
    }
    body.append(node('h2',t('evaluationScope')),properties([
      [t('startDate'),scope.start],[t('endExclusive'),scope.end],[t('horizon'),number(scope.horizon,0)],
      [t('evaluationMode'),t(scope.evaluationMode)],
      ...(item.referenceIds??[]).map(id=>[t('referenceScore'),link(id,libraryPath(id))]),
      ...catalogSourceRows(scope.data,t),
    ]));
    if(snapshot?.labelStats)body.append(labelTable(snapshot.labelStats,ui));
    if(snapshot)body.append(detailPanel(t('snapshotDetails'),node('pre',JSON.stringify(snapshot,null,2))));
    return body;
  }
  function render(){
    const header=mast(t('research'),selected&&data?t('kind_'+data.kind):t('evaluations'));
    if(selected)header.append(link(t('evaluations'),'#evaluations','button secondary'));
    else{
      const refresh=node('button',t('refreshReports'));
      refresh.type='button';refresh.onclick=()=>open();
      header.append(refresh);
    }
    root.replaceChildren(header);
    if(!data)return root.append(blank(t('loading')));
    if(selected)return root.append(detail(data));
    root.append(detailPanel(t('measurementPreview'),node('pre',[
      'alphazonai factors evaluate --id "$MEASUREMENT_ID" --revision "$REVISION_ID" --start "$START" --end "$END" --dry-run',
      'alphazonai events stats --id "$EVENT_ID" --drop-threshold 0.02 --start "$START" --end "$END" --dry-run',
    ].join('\n'))));
    if(!data.length)return root.append(blank(t('noEvaluations')));
    const rows=data.map(item=>[link(t('kind_'+item.kind)+' · '+item.id.slice(0,8),'#evaluations/'+item.id),
      item.revisionId?link(item.revisionId,libraryPath(item.revisionId)):null,state(item.status),date(item.created)]);
    root.append(panel(t('measurementHistory'),table(['measurementId','revision','status','created'].map(t),rows)));
  }
  function close(){
    request?.abort();clearTimeout(timer);
  }
  async function open(id){
    close();selected=id;data=undefined;render();
    request=new AbortController();
    const {signal}=request;
    async function read(){
      try{
        const result=await api('/evaluations'+(id?'/'+encodeURIComponent(id):''),undefined,signal);
        if(signal.aborted)return;
        data=result;render();
        if(id&&['queued','running'].includes(result.status))timer=setTimeout(read,2500);
      }catch(error){
        if(signal.aborted)return;
        const retry=node('button',t('retry'));
        retry.type='button';retry.onclick=read;
        root.replaceChildren(blank(t(error.message)),retry);
      }
    }
    await read();
  }
  return {open,close,render};
}
