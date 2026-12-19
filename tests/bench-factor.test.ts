import assert from 'node:assert/strict';
import test from 'node:test';
import {factors} from './bench-factor.mjs';

const cases=[...factors(),...factors(true)];
test('factor splits have separate questions, per-case criteria and supported inputs',()=>{
  assert.equal(factors().length,40);
  assert.equal(factors(true).length,20);
  assert.equal(new Set(cases.map(q=>q.name)).size,60);
  assert.equal(new Set(cases.map(q=>q.rubric)).size,60);
  for(const {group,prompt,rubric} of cases){
    assert.ok(rubric.trim()&&prompt.brief.trim());
    assert.ok(['QuoteTick','TradeTick','OrderBookDelta,TradeTick'].includes(prompt.environment.inputs.join(',')));
    assert.equal(group==='repair',!!prompt.repair);
    if(prompt.repair){
      assert.ok(prompt.repair.source&&prompt.repair.error.type);
      assert.equal(prompt.repair.references[0].paperId,prompt.literature[0].id);
    }
  }
});

test('mechanical checks accept equivalent code and reject broken declarations or references',()=>{
  const q=cases.find(c=>c.name==='sampled-delay')!;
  const answer={title:'Delay',hypothesis:'Shorter delays improve one-minute marks.',
    references:[{paperId:q.prompt.literature[0].id,section:'Abstract',application:'Measure sample age.'}],
    source:`from nautilus_ext.sampled_quotes import SampledQuoteFactor as Base
class Signal(Base):
    def score(self, quotes):
        return {i: -(q.ts_init - q.ts_event) for i, q in quotes.items()}`};
  assert.ok(q.check(answer));
  assert.ok(!q.check({...answer,source:answer.source+'('}));
  assert.ok(!q.check({...answer,source:answer.source.replace('Signal(Base)','Signal(object)')}));
  assert.ok(!q.check({...answer,source:answer.source.split('return')[0]+'pass'}));
  assert.ok(!q.check({...answer,references:[]}));
});

test('both splits exercise each operator with the corresponding parent context',()=>{
  for(const rows of [factors(),factors(true)]){
    const revision=(skill:string)=>rows.find(q=>q.skill==='factor-'+skill)!.prompt;
    assert.equal(revision('seed').parents,undefined);
    assert.equal(revision('mutate').parents.length,1);
    assert.equal(revision('mutate').feedback,undefined);
    assert.deepEqual(revision('improve').feedback[0].parentIndices,[0]);
    assert.deepEqual(revision('crossover').feedback.map(row=>row.parentIndices),[[0],[1]]);
  }
});
