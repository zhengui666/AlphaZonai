import {readFile} from 'node:fs/promises';
import type {Candidate,FactorOperator,FrozenSelection} from './method.ts';
import type {FactorLibrary} from './factor-discovery.ts';
import type {ResearchSearch,WebSearch} from './public-research.ts';
import type {BenchmarkResult,ModeBenchmark,Window} from './factor-benchmark.ts';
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
export async function loadOperator(operator:FactorOperator) {
  const source=await readFile(new URL('../skills/'+operator+'/SKILL.md',import.meta.url),'utf8');
  return source.replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n/,'').trim();
}

type Source = Pick<Candidate,'id'|'revisions'>;
export function recordedScores({scores,rawScores,direction,selectionScores,rawSelectionScores}:Pick<Candidate,'scores'|'rawScores'|'direction'|'selectionScores'|'rawSelectionScores'>) {
  return {...(scores&&{scores}),...(rawScores&&{rawScores}),...(selectionScores&&{selectionScores}),
    ...(rawSelectionScores&&{rawSelectionScores}),...(direction&&{direction})};
}
export function revisionId(row:Source,index=row.revisions.length-1) {
  const revision=row.revisions[index];
  if(!revision?.revisionId)throw Error('FACTOR_REVISION_MISSING');
  return revision.revisionId;
}

export function revisionLineage(row:Candidate,operator:FactorOperator,ancestors:Source[],runId:string) {
  const parents=row.revisions.length?[row]:ancestors;
  const id=`${row.id}@${row.revisions.length+1}`;
  const parentLibraryIds=parents.map(parent=>{
    const libraryId=parent.revisions.at(-1)?.libraryId;
    if(!libraryId)throw Error('FACTOR_PARENT_MISSING');
    return libraryId;
  });
  return {revisionId:id,libraryId:`local:${runId}:${id}`,operator,parentLibraryIds,
    parentRevisionIds:parents.map(parent=>revisionId(parent))};
}

type FactorRun = {
  factorLibrary?:FactorLibrary;
  webSearches?:WebSearch[];
  researchSearches?:ResearchSearch[];
  benchmarkWindows?:{discovery?:Window;confirmation?:Window;confirmationFailure?:string};
  confirmationShortlist?:{id:string;revisionId:string;direction?:1|-1}[];
  generations:{index?:number;elites:string[];rows:Candidate[];benchmarks?:ModeBenchmark[];exploratory?:boolean;
    selection?:FrozenSelection;confirmationShortlist?:FactorRun['confirmationShortlist']}[];
};
export function eliteCandidates(run:FactorRun):Candidate[] {
  const rows=new Map(run.generations.flatMap(g=>g.rows.map(row=>[row.id,row] as const)));
  return [...new Set(run.generations.flatMap(g=>g.elites))].map(id=>rows.get(id)).filter(row=>row!==undefined);
}
export const quoteGuidance='For topLongQuote, compare measured vs total decisions and meanMidpoint vs meanAskToBid in each window. The highest score already uses discovery direction. Missing outcomes are unknown. In onEntryAsk, meanMidpointMove less meanEntryCost and meanExitCost equals meanAskToBid. Only meanEntryCostAll includes missing exits. In matchedUniverse every scored name has an exit. Compare top, bottom, equalWeight and topExcess (top minus equalWeight) on that subset. All legs are long. Positive Rank IC can coexist with negative ask-to-bid returns. These quotes exclude fees, size, latency and fill risk.';
export const barGuidance='For topLongBar with a scheduled close target, meanCloseToClose measures the current close to the next scheduled close. For bar.open_to_close, compare the future bar target meanOpenToClose with meanGap and meanCloseToClose. Check whether the scores are comparable across names and whether positiveLeaders have enough measured outcomes. Price marks exclude order costs.';
type SignedCandidate=Pick<Candidate,'id'|'direction'>;
type MeasuredRun={generations:{benchmarks?:ModeBenchmark[]}[]};
export function leaderChecks(groups:ModeBenchmark[],{id,direction}:SignedCandidate){
  if(!direction)return {};
  // An earlier finalist can also appear as a baseline in a later generation.
  const mark=(phase:'discovery'|'confirmation')=>groups.flatMap(b=>b[phase]?.standalone??[])
    .find(f=>f.kind==='candidate'&&f.id===id&&f.direction===direction);
  const a=mark('discovery'),b=mark('confirmation');
  const windows=<T>(discovery?:T,confirmation?:T)=>({...(discovery&&{discovery}),...(confirmation&&{confirmation})});
  return {...((a?.topLongQuote||b?.topLongQuote)&&{topLongQuote:windows(a?.topLongQuote,b?.topLongQuote)}),
    ...((a?.topLongBar||b?.topLongBar)&&{topLongBar:windows(a?.topLongBar,b?.topLongBar)})};
}
export function comparisonSummary({referenceId,referenceKind,reference,diagnostic,status,reason,delta,coverage,stability,pairedLeaders}:BenchmarkResult['comparisons'][number]){
  return {referenceId,referenceKind,referenceDirection:reference?.direction,diagnostic,status,reason,rankGain:delta?.rank_ic,
    pairedRows:coverage?.pairedRows,scoredRows:coverage?.scoredRows,stability,...(pairedLeaders&&{pairedLeaders})};
}
export function holdoutChecks(run:MeasuredRun,id:string){
  const pairs=run.generations.flatMap(g=>g.benchmarks?.flatMap(b=>b.confirmation?.comparisons.filter(p=>p.candidateId===id)??[])??[]);
  if(!pairs.length)return;
  return pairs.map(comparisonSummary);
}
export function factorChecks(run:MeasuredRun,row:SignedCandidate){
  return {holdoutChecks:holdoutChecks(run,row.id),...leaderChecks(run.generations.flatMap(g=>g.benchmarks??[]),row)};
}
export function factorExport(run:FactorRun & {id:string}) {
  const rows=run.generations.flatMap(g=>g.rows);
  function linked(row:Candidate,i:number) {
    const revision=row.revisions[i];
    const {libraryId,parentLibraryIds}=revision;
    if(!libraryId||!parentLibraryIds)throw Error('FACTOR_REVISION_MISSING');
    return {...revision,origin:'local' as const,runId:run.id,libraryId,parentLibraryIds,
      ...(row.parentFallback&&{parentFallback:row.parentFallback})};
  }
  const factors=eliteCandidates(run).map(row=>({id:row.id,parents:row.parents,...recordedScores(row),...factorChecks(run,row),
    ...(row.confirmation&&{confirmation:row.confirmation}),...(row.discoveryBenchmark&&{discoveryBenchmark:row.discoveryBenchmark}),
    ...(row.fixedControlRequired&&{fixedControlRequired:true}),...(row.baselineId&&{baselineId:row.baselineId}),...(row.benchmark&&{benchmark:row.benchmark}),
    ...(row.coverage&&{coverage:row.coverage}),...(row.revisions.length?linked(row,row.revisions.length-1):{})}));
  const lineage=rows.flatMap(row=>row.revisions.map((_,i)=>{
    const revision=linked(row,i);
    const reviews=row.reviews.filter(review=>review.revisionId===revision.revisionId);
    return {candidateId:row.id,...revision,...(row.sessions&&{sessions:row.sessions}),...(reviews.length&&{reviews})};
  }));
  const benchmarks=run.generations.flatMap((g,index)=>{
    const candidates=g.rows.map(row=>{
      const revision=row.revisions.at(-1);
      return {id:row.id,...(revision&&{revisionId:revision.revisionId,libraryId:revision.libraryId}),
        parents:row.parents,operation:row.operation,...(row.duplicateOf&&{duplicateOf:row.duplicateOf}),...(row.baselineId&&{baselineId:row.baselineId}),...recordedScores(row),
        ...(row.coverage&&{coverage:row.coverage}),
        ...(row.confirmation&&{confirmation:row.confirmation}),
        ...(row.discoveryBenchmark&&{discoveryBenchmark:row.discoveryBenchmark}),...(row.fixedControlRequired&&{fixedControlRequired:true}),
        ...(row.benchmark&&{benchmark:row.benchmark}),...(row.promotion&&{promotion:row.promotion}),
        ...(row.failure&&{failure:row.failure,detail:row.detail})};
    });
    return [{generation:g.index??index,candidates,evaluations:g.benchmarks??[],...(g.exploratory&&{exploratory:true}),
      ...(g.selection?.controlGains&&{selection:g.selection}),
      ...(g.confirmationShortlist&&{confirmationShortlist:g.confirmationShortlist})}];
  });
  return {factors,lineage,...(run.factorLibrary&&{factorLibrary:run.factorLibrary}),...(run.webSearches&&{webSearches:run.webSearches}),
    ...(run.researchSearches&&{researchSearches:run.researchSearches}),
    ...(run.benchmarkWindows&&{benchmarkWindows:run.benchmarkWindows}),
    ...(run.confirmationShortlist&&{confirmationShortlist:run.confirmationShortlist}),...(benchmarks.length&&{benchmarks})};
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
    if(!entry)throw Error('FACTOR_PARENT_MISSING: '+id);
    for(const parent of entry.parentRevisionIds)await visit(parent);
    ancestors.push(entry);
  }
  for(const revision of lineage){
    for(const parent of revision.parentLibraryIds)await visit(parent);
  }
  return ancestors;
}
