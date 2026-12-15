import type {Candidate} from './method.ts';
import type {ModeBenchmark} from './factor-benchmark.ts';

export function leaderMarks(groups:ModeBenchmark[],{id,direction}:Pick<Candidate,'id'|'direction'>){
  if(!direction)return {};
  // A finalist can appear again as a baseline, including with a different sign.
  const mark=(phase:'discovery'|'confirmation')=>groups.flatMap(b=>b[phase]?.standalone??[])
    .find(f=>f.kind==='candidate'&&f.id===id&&f.direction===direction);
  return {discovery:mark('discovery'),confirmation:mark('confirmation')};
}
