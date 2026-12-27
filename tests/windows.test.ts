import {test} from 'node:test';
import assert from 'node:assert/strict';
import {researchWindow} from '../src/windows.ts';

test('generation boundaries preserve leap days and the entire exclusive range',()=>{
  assert.deepEqual([0,1,2].map(i=>researchWindow('2024-02-27','2024-03-05',3,i)),[
    {start:'2024-02-27',end:'2024-02-29'},
    {start:'2024-02-29',end:'2024-03-02'},
    {start:'2024-03-02',end:'2024-03-05'},
  ]);
  assert.throws(()=>researchWindow('2024-02-28','2024-03-01',3),/STUDY_RESEARCH_DATES/);
});

test('calendar windows keep the requested span and split scheduled sessions only',()=>{
  const dates=['2026-12-10','2026-12-11','2026-12-14','2026-12-15','2026-12-16'];
  assert.deepEqual([0,1,2].map(i=>researchWindow('2026-12-11','2026-12-16',3,i,dates)),[
    {start:'2026-12-11',end:'2026-12-14'},
    {start:'2026-12-14',end:'2026-12-15'},
    {start:'2026-12-15',end:'2026-12-16'},
  ]);
  assert.throws(()=>researchWindow('2026-12-11','2026-12-14',3,0,dates),/STUDY_RESEARCH_DATES/);
});

test('ordered observation requires uninterrupted dates, trades only forbid cash',async()=>{
  const {windowError}=await import('../src/windows.ts');
  const start='2024-02-28',end='2024-03-02';
  const trade={dates:[start,'2024-03-01'],inputs:['TradeTick']};
  assert.equal(windowError(trade,start,end,false,2),undefined);
  assert.equal(windowError(trade,start,end,true),'STRATEGY_PLAN_INVALID');
  assert.equal(windowError({...trade,observationOnly:true},start,end,false),'STRATEGY_BACKTEST_DATES');
});
