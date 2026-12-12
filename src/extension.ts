import {defineExtension} from '@earendil-works/pi-durable';
import {budgetedAsk,piAsk,json,providerHook,type Ask} from './agent.ts';
import {nautilusDriver,type Driver,type Workers} from './driver.ts';
import {PublicResearchSearch,LocalFactorSearch} from './research-tools.ts';
import {createRunTasks} from './run-tasks.ts';
import {createStrategyTasks} from './strategy-tasks.ts';
import {createPerformanceReview} from './review.ts';
import type {CacheArm} from './prompt-cache.ts';

export {nautilusDriver,type Driver} from './driver.ts';
export {setModelSpeed,type Ask} from './agent.ts';
export {paper as defaultRules} from './method.ts';

export function createCogAlpha(workers:Workers & {promptCacheArm?:CacheArm},driver:Driver=nautilusDriver(workers),ask:Ask=piAsk){
  const {Run,Gen,CandidateTask,PromotionTask}=createRunTasks(workers,driver,budgetedAsk(ask));
  const {StrategyBuild,StrategyPush}=createStrategyTasks(workers,ask);
  const PerformanceReview=createPerformanceReview(ask,json);
  const extension=defineExtension({name:'alphazonai',tools:[PublicResearchSearch,LocalFactorSearch],
    tasks:[Run,Gen,CandidateTask,PromotionTask,StrategyBuild,StrategyPush,PerformanceReview],
    hooks:[providerHook(workers.promptCacheArm??'family')]});
  return {Run,StrategyBuild,StrategyPush,PerformanceReview,extension,driver};
}
