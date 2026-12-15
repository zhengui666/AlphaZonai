import {budgetedAsk,codexAsk,json,type Ask} from './agent.ts';
import {nautilusDriver,type Driver,type Workers} from './driver.ts';
import {createRunTasks} from './run-tasks.ts';
import {createStrategyTasks} from './strategy-tasks.ts';
import {createStudyTask} from './studies.ts';
import {createPerformanceReview} from './review.ts';

export {nautilusDriver,type Driver} from './driver.ts';
export {type Ask} from './agent.ts';
export {paper as defaultRules} from './method.ts';

export function createCogAlpha(workers:Workers,driver:Driver=nautilusDriver(workers),ask:Ask=codexAsk){
  const {Run,Gen,CandidateTask,PromotionTask}=createRunTasks(workers,driver,budgetedAsk(ask));
  const {StrategyBuild,StrategyPush}=createStrategyTasks(workers,ask);
  const Study=createStudyTask(workers,ask);
  const PerformanceReview=createPerformanceReview(ask,json);
  const jobs=[Run,Gen,CandidateTask,PromotionTask,StrategyBuild,StrategyPush,Study,PerformanceReview];
  return {Run,StrategyBuild,StrategyPush,Study,PerformanceReview,jobs,driver};
}
