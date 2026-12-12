import type {Context} from '@earendil-works/chord/context';
import {defineDocFamily,type ToolExecutionApi,type Tx} from '@earendil-works/pi-durable';
import {FactorIndex,FactorRecord,type FactorEntry,type FactorSummary,type FactorValidation} from './factor-library.ts';
import {canDerive,visibleBefore} from './factor-parents.ts';

type Reader=Pick<ToolExecutionApi,'snapshot'>;
type Frozen={ids:Record<string,FactorValidation>};
const VisibleFactors=defineDocFamily<Frozen,Frozen>({
  kind:'alpha.visible-factors',version:1,scope:'session',family:true,initial:state=>state,checkpointWhen:()=>true,
});

export async function freezeLocalFactors(tx:Tx,runId:string,confirmationStartNs?:string){
  const {entries}=await tx.doc(FactorIndex);
  const ids:Frozen['ids']={};
  for(const entry of Object.values(entries)){
    if(entry.origin==='local'&&entry.runId!==runId&&visibleBefore(entry,confirmationStartNs))ids[entry.id]=entry.validation;
  }
  await tx.doc(VisibleFactors,runId,{ids});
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
  const visible=await frozenIndex(api,ctx,runId);
  const exact=visible.find(entry=>entry.id===normalized);
  if(exact){
    const entry=await api.snapshot(FactorRecord,exact.id,ctx);
    return {total:1,results:[{...reference(exact),hypothesis:entry!.hypothesis,parentRevisionIds:entry!.parentRevisionIds}]};
  }
  if(normalized.startsWith('local:'))return {total:0,results:[]};
  const {total,entries}=findLocalFactors(visible,normalized);
  return {total,results:entries.map(reference)};
}
