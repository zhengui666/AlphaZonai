import {readFile} from 'node:fs/promises';
import type {Candidate,FactorOperator} from './method.ts';
import type {FactorLibrary} from './factor-library.ts';
import type {ModeBenchmark,Window} from './factor-benchmark.ts';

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
function revisionId(row:Source,index=row.revisions.length-1) {
  return row.revisions[index]?.revisionId??`${row.id}@${index+1}`;
}
export function revisionLineage(row:Candidate,operator:FactorOperator,ancestors:Source[]) {
  const sources=row.revisions.length?[row]:ancestors;
  return {revisionId:`${row.id}@${row.revisions.length+1}`,operator,
    parentRevisionIds:sources.filter(s=>s.revisions.length).map(s=>revisionId(s))};
}

type FactorRun = {
  factorLibrary?:FactorLibrary;
  benchmarkWindows?:{discovery?:Window;confirmation?:Window;confirmationFailure?:string};
  generations:{index?:number;elites:string[];rows:Candidate[];benchmarks?:ModeBenchmark[]}[];
};
export function eliteCandidates(run:FactorRun):Candidate[] {
  const rows=new Map(run.generations.flatMap(g=>g.rows.map(row=>[row.id,row] as const)));
  return [...new Set(run.generations.flatMap(g=>g.elites))].map(id=>rows.get(id)).filter(row=>row!==undefined);
}
export function factorExport(run:FactorRun) {
  const rows=run.generations.flatMap(g=>g.rows);
  const latest=new Map(rows.filter(row=>row.revisions.length).map(row=>[row.id,revisionId(row)]));
  function linked(row:Candidate,i:number) {
    const revision=row.revisions[i];
    const parents=revision.parentRevisionIds??(i?[revisionId(row,i-1)]:
      row.parents.map(id=>id===row.baselineId?id:latest.get(id)).filter(id=>id!==undefined));
    return {...revision,revisionId:revisionId(row,i),parentRevisionIds:parents};
  }
  const factors=eliteCandidates(run).map(row=>({id:row.id,parents:row.parents,scores:row.scores,
    ...(row.baselineId&&{baselineId:row.baselineId,benchmark:row.benchmark}),
    ...(row.coverage&&{coverage:row.coverage}),...(row.revisions.length?linked(row,row.revisions.length-1):{})}));
  const wanted=new Set(factors.map(f=>f.revisionId));
  const benchmarks=run.generations.flatMap((g,index)=>{
    if(!g.benchmarks?.length&&!g.rows.some(row=>row.baselineId))return [];
    const candidates=g.rows.map(row=>{
      const revision=latest.get(row.id);
      if(revision)wanted.add(revision);
      return {id:row.id,revisionId:revision,parents:row.parents,...(row.baselineId&&{baselineId:row.baselineId}),
        ...(row.benchmark&&{benchmark:row.benchmark}),...(row.promotion&&{promotion:row.promotion}),
        ...(row.failure&&{failure:row.failure,detail:row.detail})};
    });
    return [{generation:g.index??index,candidates,evaluations:g.benchmarks??[]}];
  });
  const lineage=[];
  // Parents always precede their children in the durable generation and revision histories.
  for(const row of rows.toReversed()){
    for(let i=row.revisions.length-1;i>=0;i--){
      if(!wanted.delete(revisionId(row,i)))continue;
      const revision=linked(row,i);
      for(const id of revision.parentRevisionIds)wanted.add(id);
      const reviews=row.reviews.filter(review=>review.revisionId===revision.revisionId);
      lineage.push({candidateId:row.id,...revision,...(row.sessions&&{sessions:row.sessions}),...(reviews.length&&{reviews})});
    }
  }
  return {factors,lineage:lineage.reverse(),...(run.factorLibrary&&{factorLibrary:run.factorLibrary}),
    ...(run.benchmarkWindows&&{benchmarkWindows:run.benchmarkWindows}),...(benchmarks.length&&{benchmarks})};
}
