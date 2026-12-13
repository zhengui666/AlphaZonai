import type {EvaluationIndex} from '../../src/evaluations.ts';

export type Summary = ReturnType<typeof EvaluationIndex.initial>['entries'][string];
export const pending = ({status}:Summary) => status==='queued'||status==='running';

// The evaluations endpoint returns its entire index, unlike the paged factor library.
export function evaluationsPage(records:Summary[], query:URLSearchParams) {
  const q=query.get('q')?.toLowerCase(), status=query.get('status'), kind=query.get('kind');
  const offset=Number(query.get('offset'))||0, limit=50;
  const matches=records.filter(e=>(!status||status===e.status) && (!kind||kind===e.kind) &&
    (!q || [e.id,e.revisionId].some(id=>id?.toLowerCase().includes(q))));
  return {entries:matches.slice(offset,offset+limit),total:matches.length,limit,offset};
}
