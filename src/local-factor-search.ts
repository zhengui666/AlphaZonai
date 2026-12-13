import {tableRecord,type Context,type Store,type Tx} from './store.ts';
import {FactorIndex,FactorRecord,type FactorEntry,type FactorSummary,type FactorValidation} from './factor-library.ts';
import {canDerive,visibleBefore} from './factor-parents.ts';

type Reader=Pick<Store,'snapshot'>;
type Frozen={ids:Record<string,FactorValidation>};
const VisibleFactors=tableRecord<Frozen,Frozen>({
  table:'visible_factors',initial:state=>state,
});

export async function freezeLocalFactors(tx:Tx,runId:string,confirmationStartNs?:string){
  const rows=tx.db.prepare("SELECT data FROM factor_index WHERE json_extract(data,'$.origin')='local' ORDER BY rowid");
  const ids:Frozen['ids']={};
  for(const row of rows.iterate()){
    const entry=JSON.parse(String(row.data)) as FactorSummary;
    if(entry.runId!==runId&&visibleBefore(entry,confirmationStartNs))ids[entry.id]=entry.validation;
  }
  await tx.edit(VisibleFactors,runId,{ids});
}

async function frozenIndex(api:Reader,ctx:Context,runId:string):Promise<FactorSummary[]>{
  const frozen=await api.snapshot(VisibleFactors,runId,ctx);
  if(!frozen)return [];
  const index=await api.snapshot(FactorIndex,ctx);
  return Object.entries(frozen.ids).map(([id,validation])=>({...index!.entries[id],validation}));
}

export async function visibleFactors(api:Reader,ctx:Context,runId:string):Promise<FactorEntry[]>{
  const entries:FactorEntry[]=[];
  for(const summary of await frozenIndex(api,ctx,runId)){
    if(!canDerive(summary,false))continue;
    const entry=await api.snapshot(FactorRecord,summary.id,ctx);
    if(entry)entries.push({...entry,validation:summary.validation});
  }
  return entries;
}

export function findLocalFactors(entries:FactorSummary[],query:string){
  const normalized=query.trim().toLowerCase();
  const terms=[...new Set(normalized.split(/[^\p{L}\p{N}_]+/u).filter(Boolean))];
  const matches=entries.filter(entry=>entry.origin==='local').reverse().flatMap(entry=>{
    const haystack=[entry.name,entry.id,entry.formula,entry.operator,entry.evaluationMode,
      ...(entry.inputs?.fields??[])].filter(Boolean).join(' ').toLowerCase();
    const score=terms.filter(term=>haystack.includes(term)).length;
    return normalized==='*'||score||haystack.includes(normalized)
      ?[{entry,score:score+(haystack.includes(normalized)?terms.length+1:0)}]:[];
  }).sort((a,b)=>b.score-a.score);
  return {total:matches.length,entries:matches.slice(0,8).map(({entry})=>entry)};
}

const reference=({id,name,formula,validation,evaluationMode,inputs,operator}:FactorSummary)=>
  ({id,name,formula,validation,evaluationMode,inputs,operator});

export async function searchLocalFactors(api:Reader,ctx:Context,runId:string,query:string){
  const normalized=query.trim();
  if(!normalized)return {total:0,results:[]};
  if(normalized.startsWith('local:')){
    const visible=await api.snapshot(VisibleFactors,runId,ctx);
    const validation=visible?.ids[normalized];
    if(!validation)return {total:0,results:[]};
    const entry=(await api.snapshot(FactorRecord,normalized,ctx))!;
    return {total:1,results:[{...reference(entry),validation,hypothesis:entry.hypothesis,parentRevisionIds:entry.parentRevisionIds}]};
  }
  const {total,entries}=findLocalFactors(await frozenIndex(api,ctx,runId),normalized);
  return {total,results:entries.map(reference)};
}
