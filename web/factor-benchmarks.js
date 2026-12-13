import {benchmarkDetail,candidateCoverage,comparisonReference,signalDirection,utcNanos} from './locale.js';
import {comparisonRows,libraryPath,researchSourceRows,sourceLink} from './factor-library.js';

export function benchmarkRows(row,t){
  const rows=[];
  if(row.discoveryBenchmark){
    const {status,detail,quality}=row.discoveryBenchmark;
    rows.push([t('phase_discovery'),[t('discovery_'+status),benchmarkDetail(detail,t)].join(' ')]);
    if(quality)rows.push([t('directionTrials'),quality.trials],
      [t(quality.adjustedGain==null?'rawMinGain':'adjustedRankGain'),Number((quality.adjustedGain??quality.minGain).toPrecision(6))]);
  }
  if(row.benchmark){
    const {status,detail}=row.benchmark;
    rows.push([t('improvementEvidence'),[t('derivative_'+status),benchmarkDetail(detail,t)].join(' ')]);
  }
  return rows;
}

export function factorBenchmarks(run,selection,{t,lang,node,link,number,lookup,factorLink,panel,detailPanel,properties,table,scoreTable}){
  const section=node('section',undefined,'report-section');
  const {selected=[],skipped=[]}=run.factorLibrary??{};
  const definitions=new Map(selected.map(f=>[f.id,f]));
  const format=value=>value==null?'—':typeof value==='object'?JSON.stringify(value):String(value);
  const metricFormat=new Intl.NumberFormat(lang,{maximumSignificantDigits:10});
  const score=value=>Number.isFinite(value)?metricFormat.format(value):'—';
  const scoreList=scores=>Object.entries(scores??{}).map(([key,value])=>lookup(key)+' '+score(value)).join(' · ');
  const stack=()=>node('div',undefined,'benchmark-details');
  function sourceRecord(factor,isSelected){
    const body=stack();
    body.append(properties([
      [t('reason'),!isSelected&&factor.code?t(factor.code):factor.reason],...(factor.id?[[t('factorId'),factor.id]]:[]),
      ...(factor.libraryId?[[t('libraryId'),link(factor.libraryId,libraryPath(factor.libraryId),'factor-ref')]]:[]),
      ...(factor.adaptation?[[t('factorRole_adapted'),factor.adaptation]]:[]),
      ...(factor.hypothesis?[[t('hypothesis'),factor.hypothesis]]:[]),
      ...(factor.formula?[[t('formula'),factor.formula]]:[]),
      ...(factor.inputs?[[t('requiredInputs'),format(factor.inputs)]]:[]),
      ...(factor.evaluationMode?[[t('evaluationMode'),t(factor.evaluationMode)]]:[]),
    ]));
    for(const source of factor.provenance??[]){
      body.append(properties([
        [t('factorSource'),t('sourceKind_'+source.kind)],[t('sourceLocation'),source.location],
        ...(source.factorId?[[t('factorId'),source.factorId]]:[]),
        ...(source.libraryId&&source.libraryId!==factor.libraryId?[[t('libraryId'),link(source.libraryId,libraryPath(source.libraryId),'factor-ref')]]:[]),
        ...researchSourceRows(source,t,link),
        ...(source.reference&&source.reference!==source.location?[[t('sourceReference'),source.reference]]:[]),
        ...(source.revision&&source.revision!==source.citation&&source.publication?.provider!=='arxiv'?[[t('revision'),source.revision]]:[]),
        ...(source.adaptation&&source.adaptation!==factor.adaptation?[[t('factorRole_adapted'),source.adaptation]]:[]),
        ...(source.formula&&source.formula!==factor.formula?[[t('formula'),source.formula]]:[]),
        ...(source.codeSha256?[[t('codeHash'),source.codeSha256]]:[]),
        ...(source.originRun?[[t('runId'),source.originRun]]:[]),
        ...(source.start!=null?[[t('startDate'),format(source.start)]]:[]),
        ...(source.end!=null?[[t('endExclusive'),format(source.end)]]:[]),
        ...(source.endExclusiveNs?[[t('sourceEndNs'),source.endExclusiveNs]]:[]),
        ...(source.parentRevisionIds?.length?[[t('parentRevisions'),source.parentRevisionIds.join(' · ')]]:[]),
        ...(source.derivedFrom?[[t('parent'),format(source.derivedFrom)]]:[]),
      ]));
    }
    if(isSelected&&factor.code)body.append(detailPanel(t('code'),node('pre',factor.code)));
    const name=factor.name||factor.provenance?.[0]?.location||factor.id;
    const role=isSelected?(factor.adaptation?'factorRole_adapted':'factorRole_baseline'):'sourceSkip_'+factor.status;
    const item=detailPanel(t(role)+' · '+name,body);
    if(isSelected)item.id='baseline-'+factor.id;
    return item;
  }
  const library=stack();
  const searches=[...(run.researchSearches??[]),...(run.webSearches??[])];
  if(searches.length){
    library.append(node('h3',t('publicSearches')));
    for(const search of searches){
      const rows=[[t('searchQuery'),search.query],[t('sourcesFound'),number(search.found,0)]];
      if(search.sourceIds?.length)rows.push([t('sourceCitation'),search.sourceIds.join(', ')]);
      if(search.candidateId)rows.push([t('candidate'),factorLink(search.candidateId)]);
      if(search.gap)rows.push([t('evidenceGap'),search.gap]);
      if(search.error)rows.push([t('sourceSkip_unavailable'),search.error]);
      if(search.urls.length){
        const list=node('ul',undefined,'library-refs');
        for(const url of search.urls){const li=node('li');li.append(sourceLink(url,link));list.append(li);}
        rows.push([t('sourceLinks'),list]);
      }
      const title=[search.provider??t(search.gap?'followupSearch':'initialSearch'),t('generation')+' '+number(search.generation,0)].join(' · ');
      library.append(detailPanel(title,properties(rows)));
    }
  }
  if(selected.length)library.append(node('h3',t('selectedBaselines')),...selected.map(f=>sourceRecord(f,true)));
  for(const [heading,items] of [
    ['researchLeads',skipped.filter(f=>f.status==='inspiration')],
    ['skippedFactors',skipped.filter(f=>f.status!=='inspiration')],
  ]){
    if(!items.length)continue;
    const entries=stack();
    const skippedPanel=detailPanel(t(heading)+' · '+number(items.length,0),entries);
    skippedPanel.ontoggle=()=>{
      if(skippedPanel.open&&!entries.childElementCount)for(const item of items)entries.append(sourceRecord(item,false));
    };
    library.append(skippedPanel);
  }
  if(!selected.length&&!skipped.length)library.append(node('p',t('noFactorSources'),'subtle'));
  section.append(panel(t('factorSources'),library));

  const windows=(run.generations??[]).flatMap(g=>(g.benchmarks??[]).flatMap(group=>
    ['discovery','confirmation'].filter(phase=>group[phase]).map(phase=>({
      id:[g.index,group.evaluationMode,phase].join('/'),g,mode:group.evaluationMode,phase,result:group[phase],
    }))));
  if(run.benchmarkWindows?.confirmationFailure)section.append(node('p',format(run.benchmarkWindows.confirmationFailure),'problem'));
  if(!windows.length)return section;
  const evidence=stack();
  section.append(panel(t('benchmarkEvidence'),evidence));
  function picker(key,label,options,value){
    const field=node('label'),select=node('select');
    select.id='benchmark-'+key;
    for(const [id,text] of options){
      const option=node('option',text);option.value=id;select.append(option);
    }
    select.value=value;
    select.onchange=()=>{selection[key]=select.value;draw();document.getElementById(select.id)?.focus();};
    field.append(node('span',label),select);
    return field;
  }
  function draw(){
    const window=windows.find(w=>w.id===selection.window)??windows.at(-1);
    const {g,mode,phase,result}=window;
    const controls=node('div',undefined,'actions benchmark-pickers');
    controls.append(picker('window',t('evaluationScope'),windows.map(w=>[w.id,
      t('generation')+' '+number(w.g.index,0)+' · '+t(w.mode)+' · '+t('phase_'+w.phase)]),window.id));
    const standalone=result.standalone??[],comparisons=result.comparisons??[];
    const shortlist=phase==='confirmation'?g.confirmationShortlist:undefined;
    const derivatives=g.rows.filter(r=>r.baselineId&&definitions.get(r.baselineId)?.evaluationMode===mode&&
      (!shortlist||shortlist.some(selected=>selected.id===r.id)));
    const ids=[...new Set([...standalone.filter(s=>s.kind==='candidate').map(s=>s.id),...comparisons.map(c=>c.candidateId),...derivatives.map(r=>r.id)])];
    const id=ids.includes(selection.candidate)?selection.candidate:ids[0];
    const rows=new Map(g.rows.map(row=>[row.id,row]));
    const names=new Map(standalone.map(s=>[s.id,s.name]));
    const name=id=>definitions.get(id)?.name??rows.get(id)?.revisions?.at(-1)?.name??names.get(id)??id;
    const label=id=>name(id)===id?id:name(id)+' · '+id;
    if(ids.length)controls.append(picker('candidate',t('candidate'),ids.map(id=>[id,label(id)]),id));
    const scope={...run.benchmarkWindows?.[phase],...result.scope?.benchmarkWindow,...result.scope};
    const bounds=[['startNs','windowStart'],['endExclusiveNs','windowEnd']].flatMap(([key,title])=>
      scope[key]!=null?[[t(title),utcNanos(scope[key])]]:[]);
    evidence.replaceChildren(controls,properties([[t('evaluationMode'),t(mode)],...bounds,
      ...(scope.targetField?[[t('targetField'),scope.targetField]]:[]),
      ...(scope.instruments!=null?[[t('assetCount'),number(scope.instruments,0)]]:[]),
      ...(scope.scoringRows!=null?[[t('scoringRows'),number(scope.scoringRows,0)]]:[]),
      ...(scope.primaryMetric?[[t('primaryMetric'),lookup(scope.primaryMetric)]]:[]),
      ...(scope.minimumGain!=null?[[t('minimumGain'),format(scope.minimumGain)]]:[])]));
    if(Object.keys(scope).length)evidence.append(detailPanel(t('evaluationScope'),node('pre',JSON.stringify(scope,null,2))));
    if(result.failure)evidence.append(node('p',[t(result.failure),result.detail].filter(Boolean).join(' · '),'problem'));
    const row=rows.get(id),rev=row?.revisions.at(-1);
    if(row?.baselineId)evidence.append(properties([
      [t('derivedFactor'),factorLink(row.id)],[t(definitions.get(row.baselineId)?.adaptation?'adaptedParent':'unchangedParent'),factorLink(row.baselineId)],
      [t('factorChange'),rev?.change],[t('changeRationale'),rev?.rationale],
    ]));
    if(row){
      const verdict=benchmarkRows(row,t);
      if(verdict.length)evidence.append(properties(verdict));
    }
    if(row?.parents?.length>1){
      const parents=node('div',undefined,'actions');parents.append(...row.parents.map(factorLink));
      evidence.append(properties([[t('factorRole'),t('factorRole_offspring')],[t('parent'),parents]]));
    }
    if(row?.failure)evidence.append(node('p',[t(row.failure),row.detail].filter(Boolean).join(' · '),'problem'));
    const references=standalone.filter(s=>s.kind!=='candidate'||s.id===id);
    const matched=comparisons.filter(c=>c.candidateId===id);
    if(references.some(s=>s.diagnostic)||matched.some(c=>c.diagnostic))evidence.append(node('p',t('diagnosticHint'),'subtle'));
    if(references.length)evidence.append(node('h3',t('standaloneResults')),table(
      [t('factorId'),t('factorRole'),t('scoredRows'),t('scores'),t('reason')],references.map(s=>{
        const cov=s.coverage,counts=cov?candidateCoverage(cov,lang):[];
        const count=counts.length?detailPanel(number(cov.scoredRows,0)+' / '+number(cov.scoringRows,0),properties(counts)):null;
        let role=s.diagnostic?'diagnostic':s.kind;
        if(s.kind==='baseline'&&definitions.get(s.id)?.adaptation)role='adapted';
        if(s.kind==='candidate'&&rows.get(s.id)?.baselineId)role='derivative';
        if(s.kind==='candidate'&&rows.get(s.id)?.parents?.length>1)role='offspring';
        const source=s.kind==='control'?detailPanel(s.diagnostic?benchmarkDetail(s.id,t):s.name||s.id,node('pre',JSON.stringify({
          id:s.id,version:s.version,formula:s.formula,requiredData:s.requiredData,inputs:s.inputs,code:s.code},null,2))):factorLink(s.id);
        const metrics=s.rawScores&&s.scores?detailPanel(scoreList(s.scores),scoreTable(s,score)):scoreList(s.scores)||null;
        return [source,t('factorRole_'+role),count,metrics,[s.failure&&t(s.failure),s.detail].filter(Boolean).join(' · ')||null];
      })));
    if(matched.length)evidence.append(node('h3',t('commonSupportResults')));
    for(const c of matched){
      const body=stack(),scores=c.candidate?.scores??{},reference=c.reference?.scores??{},delta=c.delta??{};
      const keys=[...new Set([...Object.keys(scores),...Object.keys(reference),...Object.keys(delta)])];
      if(c.reason)body.append(node('p',t(c.reason)));
      if(c.coverage)body.append(properties([
        [t('factorIds'),c.coverage.factorIds?.join(' · ')],[t('pairedRows'),number(c.coverage.pairedRows,0)],
        ...candidateCoverage(c.coverage,lang),
      ]));
      if(keys.length){
        const left=t('candidate'),right=t('referenceScore');
        const directed=(role,entry)=>entry?.direction?role+' · '+signalDirection(entry.direction,t):role;
        body.append(table([t('statistic'),directed(left,c.candidate),directed(right,c.reference),t('scoreDifference')],
          keys.map(k=>[lookup(k),score(scores[k]),score(reference[k]),score(delta[k])])));
        if(c.candidate?.rawScores||c.reference?.rawScores)body.append(detailPanel(t('rawScore'),
          table([t('statistic'),left,right],keys.map(k=>[lookup(k),score(c.candidate?.rawScores?.[k]),score(c.reference?.rawScores?.[k])]))));
      }
      const details=comparisonRows(c,t,number);
      if(details.length)body.append(properties(details));
      const referenceName=c.referenceKind==='control'?comparisonReference(c,t):label(c.referenceId);
      const title=[label(id),referenceName,t('comparison_'+c.status)].join(' · ');
      const detail=detailPanel(title,body);
      detail.id=['pair',window.id,id,c.referenceId].join('/');
      evidence.append(detail);
    }
  }
  draw();
  return section;
}
