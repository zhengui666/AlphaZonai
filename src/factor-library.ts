import type {StudySummary} from './studies.ts';

export function readyFactor(s:Pick<StudySummary,'action'|'status'>|undefined){
  return s?.status==='ready'&&(s.action==='generate'||s.action==='import');
}

export function factorLibrary(studies:StudySummary[]){
  const entries=studies.filter(readyFactor).map(s=>({
    ...s,generation:s.generation??1,parents:s.parents??[],feedback:s.feedback??[],
    children:[] as string[],replays:[] as string[],
  }));
  const byId=new Map(entries.map(entry=>[entry.id,entry]));
  for(const child of entries)
    for(const parent of child.parents)byId.get(parent)?.children.push(child.id);
  for(const replay of studies)
    if(replay.action==='replay')for(const factor of replay.factors!)byId.get(factor)?.replays.push(replay.id);
  return entries;
}
