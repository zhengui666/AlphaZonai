import {codexAsk,json,type Ask} from './agent.ts';
import {createStudyTask,type Workers} from './studies.ts';
import {createTranslation} from './translation.ts';
import {createPerformanceReview} from './review.ts';

export type {Ask} from './agent.ts';

export function createCogAlpha(workers:Workers,ask:Ask=codexAsk){
  const Study=createStudyTask(workers,ask);
  const PerformanceReview=createPerformanceReview(ask,json,async()=>(await workers.nautilusSettings()).python);
  const {job,translate}=createTranslation(ask);
  return {Study,PerformanceReview,translate,jobs:[Study,PerformanceReview,job]};
}
