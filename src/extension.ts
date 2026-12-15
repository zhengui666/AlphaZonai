import {codexAsk,json,type Ask} from './agent.ts';
import {createStudyTask,type Workers} from './studies.ts';
import {createPerformanceReview} from './review.ts';

export type {Ask} from './agent.ts';

export function createCogAlpha(workers:Workers,ask:Ask=codexAsk){
  const Study=createStudyTask(workers,ask);
  const PerformanceReview=createPerformanceReview(ask,json);
  return {Study,PerformanceReview,jobs:[Study,PerformanceReview]};
}
