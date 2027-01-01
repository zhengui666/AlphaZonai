import {hash} from 'node:crypto';
import type {z} from 'zod';
import type {Literature} from './literature.ts';
import type {nativeFactor,paperNotes,studyLiterature} from './output-contract.ts';
import {tableRecord,type Tx} from './store.ts';

export type Factor=z.infer<typeof nativeFactor>&Pick<z.infer<typeof studyLiterature>,'notes'>&{papers?:Reading[]};
export type PaperEntry=Literature&{id:string;notes?:z.infer<typeof paperNotes>;factors:string[]};
const Paper=tableRecord<PaperEntry,PaperEntry|null>({table:'papers',initial:entry=>{
  if(!entry)throw Error('STUDY_PAPER_NOT_FOUND');
  return entry;
}});

export function listPapers(tx:Tx):PaperEntry[]{
  return tx.db.prepare('SELECT data FROM papers ORDER BY rowid DESC').all().map(row=>JSON.parse(String(row.data)));
}

export function paperId(doc:Literature){
  const key=[doc.kind,doc.arxivId||doc.doi?.toLowerCase()||doc.url,doc.published,doc.format];
  return hash('sha1',JSON.stringify(key),'base64url').slice(0,16);
}

export async function archivePapers(tx:Tx,documents:Literature[]){
  const papers=new Map<string,PaperEntry>();
  for(const doc of documents){
    // A preprint revision or a full article must never inherit notes from an abstract.
    const id=paperId(doc);
    const entry=await tx.edit(Paper,id,{...doc,id,factors:[]});
    // A different query can select different pages of the same paper.
    if(entry.text!==doc.text)Object.assign(entry,{notes:undefined},doc,{factors:entry.factors});
    papers.set(id,entry);
  }
  return [...papers.values()];
}

type Reading=Omit<PaperEntry,'factors'>;
export function readingList(papers:Reading[]){
  return papers.map(({text,notes,...meta})=>notes?{...meta,notes}:{...meta,text});
}

export function annotatedReading(papers:Reading[],notes:Factor['notes']){
  const fresh=new Set(papers.filter(p=>!p.notes).map(p=>p.id));
  const byId=new Map(notes.map(({paperId,...note})=>{
    if(!fresh.delete(paperId)||Object.values(note).some(s=>!s.trim()))throw Error('STUDY_NOTES_INVALID');
    return [paperId,note];
  }));
  if(fresh.size)throw Error('STUDY_NOTES_INVALID');
  return readingList(papers.map(p=>({...p,notes:p.notes??byId.get(p.id)})));
}

export function checkResearch(papers:Reading[],factor:Factor){
  const kinds=new Set<string>();
  for(const ref of factor.references){
    const paper=papers.find(p=>p.id===ref.paperId);
    if(!paper||!ref.section.trim()||!ref.application.trim())throw Error('STUDY_REFERENCE_INVALID');
    kinds.add(paper.kind);
  }
  if(!factor.hypothesis.trim()||!kinds.has('paper'))throw Error('STUDY_REFERENCE_INVALID');
}

export async function linkResearch(tx:Tx,id:string,{notes,references,papers}:Factor){
  for(const {paperId,...values} of notes){
    const entry=await tx.edit(Paper,paperId,null);
    // Another study may have refreshed this entry while the model was reading.
    if(!papers||papers.find(p=>p.id===paperId)?.text===entry.text)entry.notes??=values;
  }
  for(const key of new Set(references.map(r=>r.paperId))){
    const paper=await tx.edit(Paper,key,null);
    if(!paper.factors.includes(id))paper.factors.push(id);
  }
}
