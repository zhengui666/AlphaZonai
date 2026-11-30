import {readFile} from 'node:fs/promises';
import type {Candidate,FactorOperator} from './method.ts';
import type {FactorEntry} from './factor-library.ts';

export function operatorFor(stage:string,operation:string):FactorOperator {
  switch(stage.split(':')[1]??stage){
    case 'generation': return operation==='inject'?'factor-inject':'factor-seed';
    case 'mutation': return 'factor-mutate';
    case 'crossover': return 'factor-crossover';
    case 'code_repair':
    case 'runtime_repair': return 'factor-repair';
    case 'logic_improvement': return 'factor-improve';
    default: throw Error('Unknown factor draft stage: '+stage);
  }
}
export function loadOperator(operator:FactorOperator) {
  return readFile(new URL('../skills/'+operator+'/SKILL.md',import.meta.url),'utf8');
}

type Source = Pick<Candidate,'id'|'revisions'>;
export function revisionId(row:Source,index=row.revisions.length-1) {
  return row.revisions[index]?.revisionId??`${row.id}@${index+1}`;
}
export function localRevisionId(runId:string,id:string) {
  return id.startsWith('local:')||id.startsWith('public:')?id:`local:${runId}:${id}`;
}
export function revisionReferences(runId:string,row:Source,index:number,legacyParents:string[] = []) {
  const revision=row.revisions[index];
  const alias=revisionId(row,index);
  const parents=revision.parentRevisionIds??(index?[revisionId(row,index-1)]:legacyParents);
  return {revisionId:alias,libraryId:revision.libraryId??localRevisionId(runId,alias),parentRevisionIds:parents,
    parentLibraryIds:revision.parentLibraryIds??parents.map(id=>localRevisionId(runId,id))};
}
export function revisionLineage(row:Candidate,operator:FactorOperator,ancestors:Source[]) {
  const sources=row.revisions.length?[row]:ancestors;
  return {revisionId:`${row.id}@${row.revisions.length+1}`,operator,
    parentRevisionIds:sources.filter(s=>s.revisions.length).map(s=>revisionId(s))};
}

type FactorRun = {generations:{elites:string[];rows:Candidate[]}[]};
export function eliteCandidates(run:FactorRun):Candidate[] {
  const rows=new Map(run.generations.flatMap(g=>g.rows.map(row=>[row.id,row] as const)));
  return [...new Set(run.generations.flatMap(g=>g.elites))].map(id=>rows.get(id)).filter(row=>row!==undefined);
}
export function factorExport(run:FactorRun & {id:string}) {
  const rows=run.generations.flatMap(g=>g.rows);
  const latest=new Map(rows.filter(row=>row.revisions.length).map(row=>[row.id,revisionId(row)]));
  function linked(row:Candidate,i:number) {
    const legacyParents=row.parents.map(id=>latest.get(id)).filter(id=>id!==undefined);
    return {...row.revisions[i],origin:'local' as const,runId:run.id,...revisionReferences(run.id,row,i,legacyParents),
      ...(row.parentFallback&&{parentFallback:row.parentFallback})};
  }
  const factors=eliteCandidates(run).map(row=>({id:row.id,parents:row.parents,scores:row.scores,
    ...(row.coverage&&{coverage:row.coverage}),...(row.revisions.length?linked(row,row.revisions.length-1):{})}));
  const lineage=rows.flatMap(row=>row.revisions.map((_,i)=>{
    const revision=linked(row,i);
    const reviews=row.reviews.filter(review=>review.revisionId===revision.revisionId);
    return {candidateId:row.id,...revision,...(row.sessions&&{sessions:row.sessions}),...(reviews.length&&{reviews})};
  }));
  return {factors,lineage};
}

/** Include pinned definitions from earlier runs and public sources once, parents first. */
export async function libraryAncestors(lineage:{libraryId:string;parentLibraryIds:string[]}[],
    read:(id:string)=>Promise<FactorEntry|null|undefined>) {
  const seen=new Set(lineage.map(revision=>revision.libraryId));
  const ancestors:FactorEntry[]=[];
  async function visit(id:string) {
    if(seen.has(id))return;
    seen.add(id);
    const entry=await read(id);
    if(!entry)return;
    for(const parent of entry.parentRevisionIds)await visit(parent);
    ancestors.push(entry);
  }
  for(const revision of lineage){
    for(const parent of revision.parentLibraryIds)await visit(parent);
  }
  return ancestors;
}
