import {readFile} from 'node:fs/promises';
import type {Candidate,FactorOperator} from './method.ts';
import type {FactorLibrary} from './factor-discovery.ts';
import type {ResearchSearch,WebSearch} from './public-research.ts';
import type {ModeBenchmark,Window} from './factor-benchmark.ts';
import type {FactorEntry} from './factor-library.ts';
import type {ShadowCohort} from './shadow.ts';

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
export function recordedScores({scores,rawScores,direction}:Pick<Candidate,'scores'|'rawScores'|'direction'>) {
  return {...(scores&&{scores}),...(rawScores&&{rawScores}),...(direction&&{direction})};
}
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

type FactorRun = {
  factorLibrary?:FactorLibrary;
  webSearches?:WebSearch[];
  researchSearches?:ResearchSearch[];
  benchmarkWindows?:{discovery?:Window;confirmation?:Window;confirmationFailure?:string};
  confirmationShortlist?:{id:string;revisionId:string;direction?:1|-1}[];
  shadow?:ShadowCohort;
  generations:{index?:number;elites:string[];rows:Candidate[];benchmarks?:ModeBenchmark[];exploratory?:boolean;confirmationShortlist?:FactorRun['confirmationShortlist']}[];
};
export function eliteCandidates(run:FactorRun):Candidate[] {
  const rows=new Map(run.generations.flatMap(g=>g.rows.map(row=>[row.id,row] as const)));
  return [...new Set(run.generations.flatMap(g=>g.elites))].map(id=>rows.get(id)).filter(row=>row!==undefined);
}
export function factorExport(run:FactorRun & {id:string}) {
  const rows=run.generations.flatMap(g=>g.rows);
  const latest=new Map(rows.filter(row=>row.revisions.length).map(row=>[row.id,revisionId(row)]));
  const baselines=new Map(run.factorLibrary?.selected.map(parent=>[parent.id,parent]));
  function linked(row:Candidate,i:number) {
    const legacyParents=row.parents.map(id=>{
      if(id===row.baselineId||id.startsWith('public:')||id.startsWith('local:'))return id;
      return latest.get(id);
    }).filter(id=>id!==undefined);
    const revision=row.revisions[i];
    const refs=revisionReferences(run.id,row,i,legacyParents);
    if(!revision.parentLibraryIds&&row.baselineId){
      const parent=baselines.get(row.baselineId);
      refs.parentLibraryIds=refs.parentRevisionIds.map((id,j)=>id===row.baselineId?(parent?.libraryId??id):refs.parentLibraryIds[j]);
    }
    return {...revision,origin:'local' as const,runId:run.id,...refs,
      ...(row.parentFallback&&{parentFallback:row.parentFallback})};
  }
  const factors=eliteCandidates(run).map(row=>({id:row.id,parents:row.parents,...recordedScores(row),
    ...(row.confirmation&&{confirmation:row.confirmation}),
    ...(row.baselineId&&{baselineId:row.baselineId,benchmark:row.benchmark}),
    ...(row.coverage&&{coverage:row.coverage}),...(row.revisions.length?linked(row,row.revisions.length-1):{})}));
  const lineage=rows.flatMap(row=>row.revisions.map((_,i)=>{
    const revision=linked(row,i);
    const reviews=row.reviews.filter(review=>review.revisionId===revision.revisionId);
    return {candidateId:row.id,...revision,...(row.sessions&&{sessions:row.sessions}),...(reviews.length&&{reviews})};
  }));
  const benchmarks=run.generations.flatMap((g,index)=>{
    if(!g.benchmarks?.length&&!g.confirmationShortlist&&!g.rows.some(row=>row.baselineId||row.rawScores))return [];
    const candidates=g.rows.map(row=>{
      const revision=latest.get(row.id);
      return {id:row.id,...(revision&&{revisionId:revision,libraryId:row.revisions.at(-1)?.libraryId??localRevisionId(run.id,revision)}),
        parents:row.parents,operation:row.operation,...(row.baselineId&&{baselineId:row.baselineId}),...recordedScores(row),
        ...(row.coverage&&{coverage:row.coverage}),
        ...(row.confirmation&&{confirmation:row.confirmation}),
        ...(row.benchmark&&{benchmark:row.benchmark}),...(row.promotion&&{promotion:row.promotion}),
        ...(row.failure&&{failure:row.failure,detail:row.detail})};
    });
    return [{generation:g.index??index,candidates,evaluations:g.benchmarks??[],...(g.exploratory&&{exploratory:true}),
      ...(g.confirmationShortlist&&{confirmationShortlist:g.confirmationShortlist})}];
  });
  return {factors,lineage,...(run.factorLibrary&&{factorLibrary:run.factorLibrary}),...(run.webSearches&&{webSearches:run.webSearches}),
    ...(run.researchSearches&&{researchSearches:run.researchSearches}),
    ...(run.benchmarkWindows&&{benchmarkWindows:run.benchmarkWindows}),
    ...(run.confirmationShortlist&&{confirmationShortlist:run.confirmationShortlist}),...(benchmarks.length&&{benchmarks}),
    ...(run.shadow&&{shadow:run.shadow})};
}

/** Include pinned definitions from earlier runs and public sources once, parents first. */
export async function libraryAncestors(lineage:{libraryId:string;parentLibraryIds:string[]}[],
    read:(id:string)=>Promise<FactorEntry|null|undefined>,references:string[] = []) {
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
  for(const id of references)await visit(id);
  return ancestors;
}
