import type {DiscoverySkip,DiscoveredFactor,FactorLibrary,FactorSource} from './factor-discovery.ts';

export type Publication={
  provider:'arxiv'|'crossref';title:string;authors:string[];published?:string;
  arxivId?:string;doi?:string;journal?:boolean;
};

export function isPublication(raw:any):raw is Publication {
  if(!raw||typeof raw.title!=='string'||!raw.title.trim()||!Array.isArray(raw.authors)||
    !raw.authors.every((name:unknown)=>typeof name==='string'))return false;
  if(raw.published!==undefined&&typeof raw.published!=='string'||raw.doi!==undefined&&typeof raw.doi!=='string')return false;
  return raw.provider==='arxiv'?typeof raw.arxivId==='string'&&Boolean(raw.arxivId.trim()):
    raw.provider==='crossref'&&typeof raw.doi==='string'&&Boolean(raw.doi.trim());
}

type PaperSource=FactorSource & {publication:Publication};
const hasPaper=(source:FactorSource):source is PaperSource=>source.kind==='public'&&isPublication(source.publication);
const key=(p:Publication)=>p.provider+':'+(p.provider==='arxiv'?p.arxivId!:p.doi!).toLowerCase();
const version=(source:PaperSource)=>Number(source.revision?.match(/v(\d+)$/i)?.[1]??source.location.match(/v(\d+)$/i)?.[1]??0);
const normalized=(value:string)=>value.normalize('NFKD').toLowerCase().replace(/\p{M}/gu,'')
  .replace(/[^\p{L}\p{N}]+/gu,' ').trim();

function sameAuthors(left:string[],right:string[]){
  if(!left.length||left.length!==right.length)return false;
  return left.every((name,i)=>{
    const a=normalized(name).split(' '),b=normalized(right[i]).split(' ');
    // A surname on its own, or initials shared by two different full names, cannot verify an author.
    return a.length>=2&&a.length===b.length&&a.at(-1)===b.at(-1)&&a.every((part,j)=>
      part===b[j]||part.length===1&&b[j].startsWith(part)||b[j].length===1&&part.startsWith(b[j]));
  });
}

function matchPublications(papers:Map<string,PaperSource>){
  const journalsByTitle=new Map<string,PaperSource[]>();
  for(const source of papers.values()){
    const p=source.publication;
    if(p.provider!=='crossref'||p.journal!==true)continue;
    const title=normalized(p.title);
    if(title)journalsByTitle.set(title,[...(journalsByTitle.get(title)??[]),source]);
  }
  const matches=new Map<string,string>(),byJournal=new Map<string,string[]>(),unique=new Set<string>();
  for(const [id,{publication:p}] of papers){
    if(p.provider!=='arxiv')continue;
    if(p.doi){
      const journal='crossref:'+p.doi.toLowerCase();
      if(papers.get(journal)?.publication.journal===true)matches.set(id,journal);
      continue;
    }
    const candidates=(journalsByTitle.get(normalized(p.title))??[]).filter(s=>sameAuthors(p.authors,s.publication.authors));
    if(candidates.length===1)unique.add(id);
    for(const candidate of candidates){
      const journal=key(candidate.publication);
      byJournal.set(journal,[...(byJournal.get(journal)??[]),id]);
    }
  }
  const explicit=new Set(matches.values());
  for(const [journal,ids] of byJournal)if(ids.length===1&&unique.has(ids[0])&&!explicit.has(journal))matches.set(ids[0],journal);
  return matches;
}

// Older checkpoints already store the canonical DOI URL. A fresh observation can supply
// its missing bibliographic identity without changing the frozen definition or citation.
export function refreshPublicationMetadata(previous:FactorLibrary,findings:readonly {url:string;publication?:Publication}[]):FactorLibrary {
  const observed=new Map<string,Publication>();
  for(const f of findings)if(isPublication(f.publication))observed.set(f.url,f.publication);
  if(!observed.size)return previous;
  function refresh<T extends DiscoverySkip|DiscoveredFactor>(row:T):T {
    const provenance=row.provenance.map(source=>{
      const publication=source.kind==='public'?observed.get(source.location):undefined;
      return publication&&(!source.publication||!source.publication.doi&&publication.doi)?{...source,publication}:source;
    });
    return {...row,provenance};
  }
  return {selected:previous.selected.map(refresh),skipped:previous.skipped.map(refresh)};
}

// Group citations across both the frozen kickoff and subsequent evidence-gap searches.
// A transcription remains attached to the exact source from which it was derived.
export function reconcilePublications(library:FactorLibrary):FactorLibrary {
  const papers=new Map<string,PaperSource>();
  for(const row of [...library.skipped,...library.selected]){
    for(const source of row.provenance.filter(hasPaper)){
      const id=key(source.publication),old=papers.get(id);
      if(!old){papers.set(id,source);continue;}
      const newer=version(source)>version(old)||version(source)===version(old)&&old.formula&&!source.formula;
      const [best,other]=newer?[source,old]:[old,source];
      // arXiv can add the journal DOI separately from revising the preprint.
      papers.set(id,!best.publication.doi&&other.publication.doi?
        {...best,publication:{...best.publication,doi:other.publication.doi}}:best);
    }
  }
  if(!papers.size)return library;
  const matches=matchPublications(papers);
  const groups=new Map<string,PaperSource[]>();
  for(const [id,source] of papers){
    const group=matches.get(id)??id;
    groups.set(group,[...(groups.get(group)??[]),source]);
  }
  // Keep explicit implementation provenance; inferred citation-only links can be rebuilt
  // if a later search reveals another journal record with the same title and authors.
  function withCitations<T extends DiscoveredFactor|DiscoverySkip>(row:T):T {
    const originals=row.provenance.filter(s=>hasPaper(s)&&!s.relatedPublication);
    if(!originals.length)return row;
    const provenance=row.provenance.filter(s=>!s.relatedPublication);
    const included=new Set(provenance.filter(hasPaper).map(s=>key(s.publication)));
    for(const source of originals){
      const id=key(source.publication!),group=groups.get(matches.get(id)??id)!;
      for(const other of group){
        const ref=key(other.publication);
        if(!included.has(ref)){provenance.push({...other,relatedPublication:true});included.add(ref);}
      }
    }
    return {...row,provenance};
  }
  const emitted=new Set<string>(),skipped:DiscoverySkip[]=[];
  for(const row of library.skipped){
    if(row.status!=='inspiration'||row.formula||!row.provenance.length||!row.provenance.every(hasPaper)){
      skipped.push(withCitations(row));
      continue;
    }
    for(const source of row.provenance){
      const id=key(source.publication),groupId=matches.get(id)??id;
      if(emitted.has(groupId))continue;
      emitted.add(groupId);
      const group=groups.get(groupId)!,primary=papers.get(groupId)!;
      const provenance=[primary,...group.filter(s=>s!==primary)];
      const hypothesis=provenance.find(s=>s.mechanism)?.mechanism;
      skipped.push({status:row.status,reason:row.reason,name:primary.publication.title,...(hypothesis&&{hypothesis}),provenance});
    }
  }
  return {selected:library.selected.map(withCitations),skipped};
}
