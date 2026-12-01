import {defineTool} from '@earendil-works/pi-durable';
import {obj,str} from '@earendil-works/pi-schema';
import {FactorIndex,FactorRecord,type FactorSummary} from './factor-library.ts';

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

export const LocalFactorSearch=defineTool({
  name:'search_local_factors',
  description:'Search the existing local AlphaZonai factor library by name, formula, input or mechanism keywords. Use * for recent entries or an exact result ID for the saved hypothesis and lineage. Drafts and failed factors are not validated. This tool does not search the internet, change the library, or qualify a factor for reuse.',
  parameters:obj({query:str({minLength:1})}),
  replay:'safe',executionMode:'sequential',
  execute:async({query},api,ctx)=>{
    const normalized=query.trim();
    const respond=(value:object)=>({output:[{type:'text' as const,text:JSON.stringify(value)}]});
    if(!normalized)return respond({source:'local',status:'no_match',total:0,results:[]});
    const index=(await api.snapshot(FactorIndex,ctx))?.entries??{};
    const exact=Object.hasOwn(index,normalized)?index[normalized]:undefined;
    if(exact?.origin==='local'){
      const entry=await api.snapshot(FactorRecord,exact.id,ctx);
      return respond({source:'local',status:'matched',total:1,results:[{...reference(exact),
        ...(entry&&{hypothesis:entry.hypothesis,parentRevisionIds:entry.parentRevisionIds})}]});
    }
    const {total,entries}=findLocalFactors(Object.values(index),normalized);
    return respond({source:'local',status:total?'matched':'no_match',total,results:entries.map(reference)});
  },
});
