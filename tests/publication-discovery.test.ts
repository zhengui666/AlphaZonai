import assert from 'node:assert/strict';
import test from 'node:test';
import {Store} from '../src/store.ts';
import {ctx} from '../src/store.ts';
import {discoverFactors,manifestOrigin,pinDiscoveredFactors} from '../src/factor-discovery.ts';
import {researchExamples} from '../src/factor-benchmark.ts';
import type {Publication} from '../src/publication.ts';
import type {PublicFinding} from '../src/public-research.ts';

const context={runId:'research',check:async()=>({}),fieldCatalog:{time_series:{native:['bid','ask'],index:[],derived:[],aliases:{ask:'ask',bid:'bid'}}}};
const title='Order flow and prices',authors=['Ana Gómez','John Wayne Smith'];
const journalDoi='10.1234/market';
function journal(doi=journalDoi,overrides:Partial<Publication>={}):PublicFinding {
  const publication:Publication={provider:'crossref',title,authors,doi,journal:true,published:'2025-03',...overrides};
  return {status:'source',url:'https://doi.org/'+doi,citation:'Journal · '+doi,name:publication.title,reason:'Journal discusses price impact.',publication};
}
function preprint(version:number,overrides:Partial<Publication>={}):PublicFinding {
  const publication:Publication={provider:'arxiv',title,authors,arxivId:'2401.12345',published:'2024-01-30',...overrides};
  const id=publication.arxivId+'v'+version;
  return {status:'source',url:'https://arxiv.org/abs/'+id,citation:'arXiv:'+id,name:publication.title,version:'v'+version,
    mechanism:'Increasing queue imbalance predicts price changes.',reason:'Discusses order flow.',publication};
}

test('historical searches exclude unfinished calendar periods and later editions before merging citations',async()=>{
  const startNs=String(BigInt(Date.parse('2025-03-15T12:00:00Z'))*1000000n);
  const dates=['2024','2025','2025-02','2025-03','2025-03-14','2025-03-15','2026-01'];
  const findings=dates.map(published=>journal('10.1234/'+published,{published,title:published}));
  const later=preprint(2,{updated:'2025-03-15T13:00:00+01:00'});
  const prior=preprint(1);
  const library=await discoverFactors({...context,confirmationStartNs:startNs,findings:[...findings,later,prior]});
  assert.deepEqual(library.skipped.map(row=>row.provenance[0].location),
    ['https://doi.org/10.1234/2024','https://doi.org/10.1234/2025-02','https://doi.org/10.1234/2025-03-14',prior.url]);
  const archive=await discoverFactors({...context,findings:[later]});
  assert.deepEqual(researchExamples(archive,{startNs,endExclusiveNs:String(BigInt(startNs)+1n)},{}),[]);
});

test('merges explicit journal DOI and preprint editions in either search order and retains each citation',async()=>{
  const published=journal(),first=preprint(2),latest=preprint(10,{title:'An earlier title',authors:[],doi:journalDoi.toUpperCase()});
  for(const [kickoff,followup] of [[[first,latest],[published]],[[published],[latest,first]]] as const){
    const previous=await discoverFactors({...context,findings:[...kickoff]});
    const saved=JSON.stringify(previous);
    const library=await discoverFactors({...context,previous,findings:[...followup]});
    assert.equal(JSON.stringify(previous),saved);
    assert.equal(library.selected.length,0);
    assert.equal(library.skipped.length,1);
    const lead=library.skipped[0];
    assert.equal(lead.status,'inspiration');
    assert.equal(lead.name,published.name);
    assert.deepEqual(lead.provenance.map(p=>[p.location,p.citation,p.fitReason,p.publication?.published]),[
      [published.url,published.citation,published.reason,published.publication!.published],
      [latest.url,latest.citation,latest.reason,latest.publication!.published]]);
    assert.equal(lead.provenance[1].publication?.arxivId,latest.publication!.arxivId);
    assert.equal(lead.provenance[1].revision,'v10');
    const repeat=await discoverFactors({...context,previous:library,findings:[first,latest,published]});
    assert.deepEqual(repeat.skipped,library.skipped);
  }
});

test('requires a unique journal and verified author roster when a preprint has no journal DOI',async()=>{
  const paper=preprint(1,{title:'ORDER—FLOW and Prices',authors:['A. Gomez','J. W. Smith']});
  const linked=await discoverFactors({...context,findings:[paper,journal()]});
  assert.equal(linked.skipped.length,1);
  for(const alternative of [
    journal(journalDoi,{authors:[]}),journal(journalDoi,{authors:['Ana Gómez','Other Smith']}),
    journal(journalDoi,{title:'Order flow with prices'}),journal(journalDoi,{journal:false}),
  ]){
    const separate=await discoverFactors({...context,findings:[paper,alternative]});
    assert.equal(separate.skipped.length,2);
    assert.ok(separate.skipped.every(row=>row.provenance.length===1));
  }
  const explicitConflict=await discoverFactors({...context,findings:[preprint(1,{doi:'10.9999/unrelated'}),journal()]});
  assert.equal(explicitConflict.skipped.length,2);
  const otherDoi=journal('10.4321/also-matches');
  for(const additional of [otherDoi,preprint(1,{arxivId:'2401.67890'})]){
    const ambiguous=await discoverFactors({...context,previous:linked,findings:[additional]});
    assert.equal(ambiguous.skipped.length,3);
    assert.ok(ambiguous.skipped.every(row=>row.provenance.length===1));
  }
});

test('a journal DOI added after the preprint remains linked when a later edition omits it',async()=>{
  const article=journal(),first=preprint(1);
  const before=await discoverFactors({...context,findings:[first]});
  const old=preprint(1,{doi:journalDoi});
  const linked=await discoverFactors({...context,previous:before,findings:[article,old]});
  assert.equal(before.skipped[0].provenance[0].publication?.doi,undefined);
  assert.equal(linked.skipped.length,1);
  const revision=preprint(2,{title:'Revised title'});
  const latest=await discoverFactors({...context,previous:linked,findings:[revision]});
  assert.deepEqual(latest.skipped.map(p=>p.provenance.map(s=>s.location)),[[article.url,revision.url]]);
});

test('compatible journal formulas retain matched citations across pinning and a manifest round trip',async t=>{
  const article=journal(),pre=preprint(3,{doi:journalDoi});
  const findings=[article,...[' + ',' - '].map(operator=>({...article,adaptation:'Transcribed journal equation.',
    definition:{id:article.name,formula:'ask'+operator+'bid',code:'def factor(df):\n    return df.ask'+operator+'df.bid',
      evaluationMode:'time_series' as const,inputs:{fields:['ask','bid']}}}))];
  const first=await discoverFactors({...context,findings});
  const session=new Store(':memory:',[]);
  t.after(()=>session.close(ctx));
  const frozen=await session.commit(tx=>pinDiscoveredFactors(tx,first),ctx);
  const followup=await discoverFactors({...context,previous:frozen,findings:[pre]});
  const results=await session.commit(tx=>pinDiscoveredFactors(tx,followup),ctx);
  assert.equal(results.selected.length,2);
  assert.equal(results.skipped.length,1);
  for(const factor of results.selected){
    assert.equal(factor.adaptation,'Transcribed journal equation.');
    assert.equal(factor.provenance.length,2);
    const [exact,related]=factor.provenance;
    assert.equal(exact.location,article.url);
    assert.equal(exact.formula,factor.formula);
    assert.equal(related.location,pre.url);
    assert.equal(related.formula,undefined);
    assert.deepEqual(manifestOrigin({},factor).aliases.map(s=>s.publication),[article.publication,pre.publication]);
  }
  const repeat=await discoverFactors({...context,previous:results,findings:[...findings,pre]});
  assert.deepEqual(repeat.selected,results.selected);
  assert.deepEqual(repeat.skipped,results.skipped);
});
