import {benchmarkDetail,catalogSourceRows,comparisonReference,utcNanos} from './locale.js';

export function libraryPath(id){
  return '#library'+(id?'/'+encodeURIComponent(id):'');
}
export function libraryRoute(hash){
  const match=hash.match(/^library(?:\/([^/]+))?$/);
  if(!match)return;
  if(!match[1])return {};
  try{return {id:decodeURIComponent(match[1])};}catch{return {id:match[1]};}
}
export function libraryRef(id,t,link){
  const label=id.startsWith('local:')?t('localFactor'):id.startsWith('public:')?t('publicFactor'):'';
  return link([label,id].filter(Boolean).join(' · '),libraryPath(id),'factor-ref');
}
export function runLibraryId(runId,row,index){
  return row.revisions[index].libraryId;
}
export function parentArgument(ids){
  return "--parent-revisions '"+JSON.stringify(ids).replaceAll("'","'\\''")+"'";
}

export function sourceLink(address,link,label=address){
  try{
    const url=new URL(address);
    if(url.protocol==='https:'||url.protocol==='http:')return link(label,url.href);
  }catch{}
  return label;
}

export function researchSourceRows(source,t,link){
  if(!source.citation)return [];
  const publication=source.publication;
  return [
    [t('sourceCitation'),sourceLink(source.reference??source.location,link,source.citation)],
    [t(publication?.provider==='arxiv'?'arxivSubmitted':'publicationDate'),publication?.published?.split('T',1)[0]],
    [t('sourceFit'),source.fitReason],[t('sourceMechanism'),source.mechanism],
    [t('sourceInputs'),source.requiredInputs?.join(', ')],[t('originalMarket'),source.originalMarket],
    [t('originalHorizon'),source.originalHorizon],
  ].filter(([,value])=>value);
}

export function confirmationNotes(pairs,t){
  const notes=[];
  if(pairs.some(p=>p.diagnostic&&p.status==='recycled'))notes.push(t('knownRanks'));
  if(pairs.some(p=>p.diagnostic&&p.status==='no_gain'))notes.push(t('diagnosticNoGain'));
  for(const [field,key] of [['midpoint','midpointReversal'],['delayed','delayReversal']]){
    if(pairs.some(({stability})=>stability?.[field]?.currentCandidate>0&&stability[field].candidate<=0))notes.push(t(key));
  }
  return notes.join(' · ');
}

export function stabilityRows({days,meanGain,standardError,overlappingDays,delayed,midpoint},t,number){
  const rows=[[t('pairedDays'),number(days,0)],[t('dailyRankGain'),number(meanGain,8)]];
  if(standardError!=null)rows.push([t('dailyGainError'),number(standardError,8)]);
  if(overlappingDays)rows.push([t('overlapping'),t('overlapCaution')]);
  function paired(item,groups,label){
    const change=(current,other)=>number(current,8)+' → '+number(other,8);
    rows.push([t(groups),number(item.groups,0)],
      [t('candidate')+' · '+t(label),change(item.currentCandidate,item.candidate)],
      [t('referenceScore')+' · '+t(label),change(item.currentReference,item.reference)]);
  }
  if(delayed){
    rows.push([t('returnDelay'),number(delayed.minutes,12)]);
    paired(delayed,'delayGroups','delayRank');
  }
  if(midpoint)paired(midpoint,'midpointGroups','midpointRank');
  return rows;
}

export function comparisonRows(pair,t,number){
  const similarity=pair.coverage?.similarity?.[pair.referenceId];
  const rows=similarity?[[t('signalRankCorrelation'),number(similarity.rankCorrelation,8)],
    [t('signalOverlap'),number(100*similarity.overlap,2)+'%']]:[];
  if(pair.stability)rows.push(...stabilityRows(pair.stability,t,number));
  return rows;
}

export function rankGain(pair,{node,t,properties,number}){
  const value=number(pair.delta?.rank_ic,12);
  const rows=comparisonRows(pair,t,number);
  if(!rows.length)return value;
  const detail=node('details',undefined,'disclosure');
  detail.append(node('summary',value),properties(rows));
  return detail;
}

export function factorLibraryPage(ui){
  const {$,api,t,node,link,number,date,labelTable,lookup,properties,table,scoreTable,coverageRows,state,blank,hashFor}=ui;
  const results=$('libraryResults'),picked=$('librarySelection');
  const query=$('factorQuery'),origin=$('factorOrigin'),validation=$('factorValidation');
  const selected=new Map();
  const validationLabels={eligible:'parentEligible',evaluated:'parentEvaluated',draft:'factorDraft',failed:'failed'};
  const scopeLabels={start:'startDate',end:'endExclusive',fieldUnits:'libraryFieldUnits',snapshotId:'librarySnapshot',queryDigest:'libraryQueryDigest'};
  let id,offset=0,data,error,controller,debounce;

  const knownFormula=entry=>entry.operator==='public-import'&&entry.validation==='draft';
  function validationMark(entry){
    if(knownFormula(entry))return state('libraryKnownFormula','draft');
    const value=entry.validation;
    return state(validationLabels[value]??value,value==='eligible'?'validated':value);
  }
  function selection(){
    picked.replaceChildren();
    picked.hidden=!selected.size;
    if(!selected.size)return;
    const title=node('h2',t('selectedParents'));title.id='parentSelectionTitle';
    const list=node('ul',undefined,'library-picks');
    for(const [key,item] of selected){
      const li=node('li'),remove=node('button',t('removeParent'));
      const ref=link(item.name+' · '+item.revisionId,libraryPath(key));ref.title=key;
      remove.type='button';remove.setAttribute('aria-label',t('removeParent')+' · '+item.name+' · '+key);
      remove.onclick=()=>{
        selected.delete(key);render();
        (picked.querySelector('button')??$('libraryUse')??(id?$('libraryBack'):query)).focus();
      };
      li.append(ref,remove);list.append(li);
    }
    const argument=parentArgument([...selected.keys()]);
    const command=node('div',undefined,'library-command'),code=node('code',argument);
    command.append(code);
    if(navigator.clipboard?.writeText){
      const copy=node('button',t('copyArgument')),notice=node('span',undefined,'subtle');
      notice.setAttribute('role','status');copy.type='button';
      copy.onclick=async()=>{
        try{await navigator.clipboard.writeText(argument);notice.textContent=t('argumentCopied');}
        catch{const range=document.createRange();range.selectNodeContents(code);
          const selection=window.getSelection();selection.removeAllRanges();selection.addRange(range);
          notice.textContent=t('copySelectedText');}
      };
      command.append(copy,notice);
    }
    picked.append(title,list,node('p',t('useParentsHint'),'subtle'),command);
  }
  function revisionList(entries){
    const list=node('ul',undefined,'library-refs');
    for(const entry of entries){
      const item=node('li'),ref=link([entry.revisionId,entry.operator].filter(Boolean).join(' · '),libraryPath(entry.id));
      if(entry.id===id)ref.setAttribute('aria-current','page');
      item.append(ref,validationMark(entry));list.append(item);
    }
    return list;
  }
  function inputs(entry){
    const input=entry.inputs,rows=[];
    if(input?.fields?.length)rows.push([t('inputFields'),input.fields.join(', ')]);
    for(const key of ['minHistory','windowSeconds','maxAgeSeconds'])
      if(input?.[key]!=null)rows.push([t(key),number(input[key])]);
    return rows.length?properties(rows):node('p',t(input?'noDeclaredInputs':'noRecordedInputs'),'subtle');
  }
  function evaluation(record){
    const box=node('section',undefined,'panel');
    box.append(node('h2',t('recordedEvaluation')));
    if(!record){box.append(node('p',t('noRecordedEvaluation'),'subtle'));return box;}
    if(record.runId)box.append(properties([[t('evaluationRun'),link(record.runId,hashFor(record.runId))]]));
    if(record.failure||record.detail)box.append(node('p',[record.failure&&t(record.failure),record.detail].filter(Boolean).join(' · '),'problem'));
    if(record.scores)box.append(scoreTable(record));
    else box.append(node('p',t('noScores'),'subtle'));
    if(record.selectionScores&&Object.keys(record.selectionScores).some(k=>record.selectionScores[k]!==record.scores?.[k])){
      box.append(node('h3',t('librarySelectionScores')),scoreTable({
        scores:record.selectionScores,rawScores:record.rawSelectionScores,direction:record.direction,
      }));
    }
    const coverage=record.coverage&&coverageRows(record.coverage);
    if(coverage?.length)box.append(node('h3',t('coverage')),properties(coverage));
    const scope=Object.entries(record.scope??{}).filter(([,value])=>value!=null).flatMap(([key,value])=>{
      if(key==='dataSource')return catalogSourceRows(value,t);
      if(key==='labels'||key==='discoveryWindow')return [];
      if((key==='start'||key==='end')&&record.scope.discoveryWindow)return [[t(scopeLabels[key]),utcNanos(value)+' UTC']];
      if(key==='fieldUnits')return [[t(scopeLabels[key]),Object.entries(value).map(([field,unit])=>field+' · '+unit).join(', ')]];
      const display=key==='evaluationMode'?t(value):Array.isArray(value)&&value.every(v=>typeof v==='string')?value.join(', '):
        typeof value==='object'?JSON.stringify(value,null,2):String(value);
      return [[t(scopeLabels[key]??key),display]];
    });
    if(scope.length)box.append(node('h3',t('evaluationScope')),properties(scope));
    if(record.scope.labels)box.append(node('h3',t('labelQuality')),
      labelTable({[record.scope.evaluationMode]:record.scope.labels},{t,number,table}));
    return box;
  }
  function detail(entry){
    const definition=node('section',undefined,'panel');
    const heading=node('div',undefined,'section-heading');
    heading.append(node('h2',entry.name),validationMark(entry));
    definition.append(heading);
    const facts=[[t('libraryId'),node('code',entry.id)],[t('factorOrigin'),t(entry.origin==='public'?'publicFactor':'localFactor')]];
    if(entry.sourceEndNs)facts.push([t('librarySourceEnd'),utcNanos(entry.sourceEndNs)+' UTC']);
    if(entry.runId)facts.push([t('sourceRun'),link(entry.runId,hashFor(entry.runId,entry.revisionId))]);
    if(entry.source)facts.push([t(entry.origin==='public'?'publicSource':'sourceKind_local'),sourceLink(entry.source.url,link,entry.source.name)],[t('sourceVersion'),entry.source.version]);
    const provenance=entry.sourceProvenance;
    if(provenance){
      facts.push([t('sourceLocation'),provenance.location]);
      if(provenance.reference&&provenance.reference!==provenance.location)facts.push([t('sourceReference'),provenance.reference]);
      facts.push(...researchSourceRows(provenance,t,link));
      if(provenance.codeSha256)facts.push([t('codeHash'),provenance.codeSha256]);
    }
    if(entry.operator)facts.push([t('operator'),entry.operator]);
    if(entry.adaptation)facts.push([t('factorRole_adapted'),entry.adaptation]);
    if(entry.evaluationMode)facts.push([t('evaluationMode'),t(entry.evaluationMode)]);
    if(entry.validationDetail)facts.push([t('reason'),t(entry.validationDetail)]);
    definition.append(properties(facts));
    if(entry.validation==='eligible'||knownFormula(entry)){
      const chosen=selected.has(entry.id),button=node('button',t(chosen?'removeParent':'useAsParent'),chosen?'':'primary');
      button.id='libraryUse';button.type='button';button.disabled=!chosen&&selected.size>=32;
      button.onclick=()=>{
        if(chosen)selected.delete(entry.id);else selected.set(entry.id,{name:entry.name,revisionId:entry.revisionId});
        render();$('libraryUse').focus();
      };
      definition.append(button);
      if(button.disabled)definition.append(node('p',t('parentLimit'),'subtle'));
    }
    if(entry.hypothesis)definition.append(node('h3',t('hypothesis')),node('p',entry.hypothesis));
    if(entry.sources?.length){
      const sources=node('ul');
      for(const source of entry.sources){
        const item=node('li');
        item.append(source.url?sourceLink(source.url,link,source.title):link(source.title,libraryPath(source.id)));
        sources.append(item);
      }
      definition.append(node('h3',t('librarySources')),sources);
    }
    const plan=entry.evaluationPlan;
    if(plan){
      definition.append(node('h3',t('libraryPlan')),properties([
        [t('libraryClock'),t('library_'+plan.clock)],[t('libraryMethod'),t('library_'+plan.method)],
        ...(plan.expectedDirection?[[t('expectedDirection'),t('prediction_'+plan.expectedDirection)]]:[]),
        [t('inputFields'),plan.fields.join(', ')],...(plan.baselineId?[[t('benchmarkParent'),plan.baselineId]]:[]),
      ]));
    }
    if(entry.formula)definition.append(node('h3',t('formula')),node('pre',entry.formula,'library-formula'));
    if(entry.change)definition.append(node('h3',t('factorChange')),node('p',entry.change));
    if(entry.rationale)definition.append(node('h3',t('changeRationale')),node('p',entry.rationale));
    definition.append(node('h3',t('requiredInputs')),inputs(entry));
    if(entry.code){
      const pre=node('pre',entry.code);pre.tabIndex=0;pre.setAttribute('aria-label',t('code'));
      definition.append(node('h3',t('code')),pre);
    }

    const lineage=node('section',undefined,'panel');lineage.append(node('h2',t('lineage')));
    lineage.append(node('h3',t('parentRevisions')));
    if(entry.parentRevisionIds?.length){
      const parents=node('ul',undefined,'library-refs');
      for(const key of entry.parentRevisionIds){const li=node('li');li.append(libraryRef(key,t,link));parents.append(li);}
      lineage.append(parents);
    }else lineage.append(node('p',t('noRecordedParents'),'subtle'));
    if(entry.revisions?.length>1)lineage.append(node('h3',t('factorRevisions')),revisionList(entry.revisions));
    const recorded=evaluation(entry.evaluation);
    if(entry.confirmation){
      const confirmation=entry.confirmation;
      recorded.append(node('h3',t('phase_confirmation')),properties([[t('status'),t('library_'+confirmation.status)]]));
      if(confirmation.detail)recorded.append(node('p',t(confirmation.detail)));
      if(confirmation.scores)recorded.append(scoreTable(confirmation));
    }
    const benchmark=entry.benchmark;
    if(benchmark){
      recorded.append(node('h3',t('improvementEvidence')),properties([
        [t('status'),t('derivative_'+benchmark.status)],[t('reason'),benchmarkDetail(benchmark.detail,t)],
        ...(benchmark.baselineId?[[t('benchmarkParent'),benchmark.baselineId]]:[]),[t('report'),link(benchmark.runId,hashFor(benchmark.runId,entry.revisionId))],
      ]));
      const pairs=['discovery','confirmation'].flatMap(phase=>(benchmark.evidence?.[phase]??[]).map(pair=>({phase,pair})));
      const notes=confirmationNotes(benchmark.evidence?.confirmation??[],t);
      if(notes)recorded.append(node('p',notes));
      if(pairs.some(({pair})=>pair.diagnostic))recorded.append(node('p',t('diagnosticHint'),'subtle'));
      if(pairs.length)recorded.append(table([t('evaluationScope'),t('referenceScore'),t('status'),t('scoredRows'),
        lookup('rank_ic')+' · '+t('scoreDifference')],pairs.map(({phase,pair})=>[
        t('phase_'+phase),comparisonReference(pair,t),t('comparison_'+pair.status),
        number(pair.coverage?.scoredRows,0)+' / '+number(pair.coverage?.scoringRows,0),rankGain(pair,ui),
      ])));
    }
    results.replaceChildren(definition,lineage,recorded);
    if(entry.measurements?.length){
      const measurements=node('section',undefined,'panel');
      const rows=entry.measurements.map(({id,status,created,error})=>[
        link(id,'#evaluations/'+encodeURIComponent(id)),date(created),t(status),error?t(error):'—',
      ]);
      measurements.append(node('h2',t('libraryMeasurements')),table([t('report'),t('created'),t('status'),t('reason')],rows));
      results.append(measurements);
    }
  }
  function ledger(page){
    if(!page.entries.length){
      const filtered=Boolean(query.value.trim()||origin.value||validation.value);
      const empty=blank(t(filtered?'noMatchingFactors':'noLibraryFactors'));
      if(filtered){
        const clear=node('button',t('clearFilters'));clear.type='button';
        clear.onclick=()=>{query.value=origin.value=validation.value='';offset=0;load();query.focus();};
        empty.append(clear);
      }
      results.replaceChildren(empty);return;
    }
    const rows=page.entries.map(entry=>{
      const ref=link('',libraryPath(entry.id),'report-record');ref.title=entry.id;
      ref.append(node('span',entry.name+' · '+t(entry.evaluationMode),'record-title'),node('small',entry.revisionId,'record-id'));
      const provenance=node('div',undefined,'library-origin');
      provenance.append(node('span',t(entry.origin==='public'?'publicFactor':'localFactor')));
      if(entry.runId)provenance.append(link(entry.runId.slice(0,8),hashFor(entry.runId,entry.revisionId)));
      if(entry.source)provenance.append(node('small',[entry.source.name,entry.source.version].filter(Boolean).join(' · ')));
      return [ref,provenance,validationMark(entry)];
    });
    const grid=table([t('revision'),t('factorOrigin'),t('factorValidation')],rows);
    grid.classList.add('library-table');grid.removeAttribute('tabindex');
    const pager=node('div',undefined,'library-pager'),range=node('span',number(page.offset+1)+'–'+number(page.offset+rows.length)+' / '+number(page.total),'subtle');
    range.setAttribute('role','status');pager.append(range);
    if(page.total>page.limit){
      for(const [direction,step] of [['previousPage',-1],['nextPage',1]]){
        const button=node('button',t(direction));button.type='button';
        button.disabled=step<0?page.offset===0:page.offset+rows.length>=page.total;
        button.onclick=()=>{offset=Math.max(0,page.offset+step*page.limit);load();query.focus();};
        pager.append(button);
      }
    }
    results.replaceChildren(grid,pager);
  }
  function render(){
    $('libraryBody').classList.toggle('register',!id);
    $('libraryFilters').hidden=Boolean(id);$('libraryRefresh').hidden=Boolean(id);$('libraryBack').hidden=!id;
    selection();results.setAttribute('aria-busy',String(!data&&!error));
    if(error){
      const box=blank(t(id&&error==='NOT_FOUND'?'revisionUnavailable':'libraryUnavailable'));
      const button=node('button',t('retry'));button.type='button';button.onclick=()=>load();box.append(button);
      results.replaceChildren(box);return;
    }
    if(!data){results.replaceChildren(node('p',t('loading'),'register-loading'));return;}
    if(id)detail(data);else ledger(data);
  }
  function close(){clearTimeout(debounce);controller?.abort();}
  function load(delay=0){
    close();data=error=undefined;render();
    async function read(){
      controller=new AbortController();const {signal}=controller;
      const params=new URLSearchParams({offset:String(offset),limit:'50'});
      if(query.value.trim())params.set('q',query.value.trim());
      if(origin.value)params.set('origin',origin.value);
      if(validation.value)params.set('validation',validation.value);
      try{
        const result=await api('/factor-library'+(id?'/'+encodeURIComponent(id):'?'+params),undefined,signal);
        if(signal.aborted)return;
        if(!id&&offset>0&&!result.entries.length){
          offset=Math.max(0,Math.floor((result.total-1)/result.limit)*result.limit);
          load();return;
        }
        data=result;
      }catch(e){if(signal.aborted)return;error=e.message||'SERVER_ERROR';}
      render();
    }
    if(delay)debounce=setTimeout(read,delay);else void read();
  }
  function changeFilter(){offset=0;load();}
  query.oninput=()=>{offset=0;load(180);};
  origin.onchange=validation.onchange=changeFilter;
  $('libraryRefresh').onclick=()=>load();
  return {open(key){id=key;load();},close,render};
}
