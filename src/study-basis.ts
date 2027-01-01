import type {StudySummary} from './studies.ts';
import type {Tx} from './store.ts';

export function studyIndex(tx:Tx){
  const query=tx.db.prepare('SELECT data FROM study_index WHERE id=?');
  const cache=new Map<string,StudySummary>();
  return (id:string)=>{
    if(!cache.has(id)){
      const row=query.get(id);
      if(row)cache.set(id,JSON.parse(String(row.data)));
    }
    return cache.get(id);
  };
}

// Only follow inputs to this decision. Later replays of the same factor aren't inputs.
export function basisSummary(study:StudySummary,read:ReturnType<typeof studyIndex>){
  const seen=new Set<string>(),context=new Set<string>(),selected=new Set<string>();
  let end=study.researchEnd,incomplete=false;
  const include=(date?:string)=>{if(date&&date>end)end=date;};
  function reference(id:string){
    selected.add(id);
    const replay=read(id);
    if(!replay?.end)incomplete=true;
    include(replay?.end);
    visit(replay);
  }
  function visit(item?:StudySummary){
    if(!item){incomplete=true;return;}
    if(seen.has(item.id))return;
    seen.add(item.id);
    include(item.researchEnd);
    const {basis,researchId}=item;
    if(basis?.incomplete||(!basis&&!researchId))incomplete=true;
    include(basis?.externalEnd);
    for(const id of basis?.contextReplays??[]){context.add(id);reference(id);}
    basis?.selectedBy?.forEach(reference);
    item.feedback?.forEach(reference);
    if(item.fromReplay){
      // Copy the original selection, without treating its subsequent outcome as read.
      const source=read(item.fromReplay);
      if(source?.factors?.some(id=>item.factors?.includes(id)))visit(source);
    }
    for(const id of item.factors??item.parents??[])visit(read(id));
    if(item.repairOf)visit(read(item.repairOf));
    if(item.failedReplay)reference(item.failedReplay);
    if(!researchId)return;
    const owner=read(researchId);
    visit(owner);
    if(!owner)return;
    if(owner.search&&item.action==='replay'){
      owner.branchIds?.forEach(id=>rounds(read(id)));
      if(owner.holdoutReplay===item.id||owner.holdoutControlIds?.includes(item.id))
        owner.validationIds?.forEach(reference);
    }else if(owner.rounds){
      const index=owner.rounds.findIndex(r=>[r.factor,r.replay,r.baselineReplay].includes(item.id));
      rounds(owner,index<0?(item.generation??1)-1:index);
    }
  }
  function rounds(owner?:StudySummary,count=owner?.rounds?.length){
    if(!owner)incomplete=true;
    for(const r of owner?.rounds?.slice(0,count)??[]){
      if(r.replay)reference(r.replay);
      if(r.baselineReplay)reference(r.baselineReplay);
    }
  }
  visit(study);
  return {end,incomplete,retrospective:!!study.retrospective||end>(study.start??study.researchEnd),
    contextReplays:[...context],selectedBy:[...selected]};
}

export function selectionHistory(study:StudySummary,read:ReturnType<typeof studyIndex>){
  const {end,incomplete,retrospective}=basisSummary(study,read);
  return {end,incomplete,retrospective};
}
