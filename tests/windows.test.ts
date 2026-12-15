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
