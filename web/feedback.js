// The report renders the frozen discovery decisions. It never reranks a group after confirmation.
export function selectionLabel(g,row){
  const reason=g.reasons[row.id];
  if(reason==='REVIEW_REJECTED'&&row.promotion?.status==='unconfirmed')return 'promotion_unconfirmed';
  if(reason)return reason;
  if(g.elites.includes(row.id))return 'elite';
  if(g.parents.includes(row.id))return 'retainedParents';
  if(row.failure)return row.failure;
  return row.scores?'notShortlisted':'noScores';
}

export function distributionData(g,group,key,rules){
  const ids=new Set(group.ordered);
  const values=g.rows.filter(row=>ids.has(row.id)).map(row=>(row.selectionScores??row.scores)?.[key])
    .filter(Number.isFinite).sort((a,b)=>a-b);
  const i=g.keys.indexOf(key);
  if(key!=='rank_ic'||i<0||!values.length)return {values,thresholds:[]};
  const thresholds=[rules.floors[i],rules.eliteFloors[i]];
  if(group.quantileApplied){
    thresholds[0]=Math.max(thresholds[0],group.qualified[i]);
    thresholds[1]=Math.max(thresholds[1],group.elite[i]);
  }
  return {values,thresholds};
}

export function feedbackExamples(feedback){
  return ['positive','negative','unscored'].flatMap(group=>feedback.sample[group].map(example=>({group,...example})));
}

// Progress and budgets are updated in place. Reload candidate and strategy
// details only at an actual transition, even if the full read is slow.
export function reportChanged(before,after){
  if(before.blockedCallId!==after.blockedCallId||before.blockedReason!==after.blockedReason||before.possibleDuplicateCharges!==after.possibleDuplicateCharges||
    before.usageComplete!==after.usageComplete||
    before.status!==after.status||before.current!==after.current||before.cleanupPending!==after.cleanupPending||
    !!before.progress!==!!after.progress)return true;
  const previous=before.strategies??{},next=after.strategies??{};
  return Object.keys(previous).length!==Object.keys(next).length||Object.entries(next).some(([id,item])=>{
    const prior=previous[id];
    if(item.status!==prior?.status||item.blockedCallId!==prior?.blockedCallId)return true;
    const deliveries=Object.entries(item.deployments);
    return deliveries.length!==Object.keys(prior.deployments).length||
      deliveries.some(([key,op])=>prior.deployments[key]?.status!==op.status);
  });
}
