import assert from 'node:assert/strict';
import test from 'node:test';
import {publicResearchQuery,searchPublicResearch} from '../src/public-research.ts';

const context={direction:'Order flow imbalance',featureColumns:['bid_size','ask_size','bid_price','ask_price'],
  dataSource:{data_cls:'nautilus_trader.model.data:QuoteTick',identifiers:['BTCUSDT.BINANCE']},
  evaluationMode:'time_series' as const,decisionIntervalSeconds:10,horizon:5};
const ref='a5b0e7d'.padEnd(40,'1'),full='authors/pressure',pinned='https://github.com/'+full+'/blob/'+ref+'/';

test('discovers public definitions and reuses files while their full Git revision is current',async t=>{
  const urls:URL[]=[],paper={DOI:'10.1234/OFI',title:['Quote imbalance in Nasdaq equities'],
    published:{'date-parts':[[2022]]},author:[{family:'Lee'}],
    abstract:'<jats:p>Order flow imbalance predicts short returns. Required inputs: bid_size, ask_size. Forecast horizon: 20 seconds.</jats:p>'};
  const code='def factor(df):\n    return df["bid_size"] - df["ask_size"]';
  let revision=ref,manifestAvailable=true;
  t.mock.method(globalThis,'fetch',async (input:string)=>{
    const url=new URL(input);urls.push(url);
    if(url.hostname==='api.crossref.org')return Response.json({message:{items:[paper,{...paper,DOI:paper.DOI.toLowerCase()}]}});
    if(url.pathname==='/search/repositories')return Response.json({items:[{full_name:full,description:'Order flow imbalance for cryptocurrency exchanges.'}]});
    if(url.pathname.endsWith('/commits'))return Response.json([{sha:revision}]);
    if(url.pathname.includes('/git/trees/'))return Response.json({tree:[{type:'blob',path:'README.md'},{type:'blob',path:'examples/factors.json'}]});
    if(url.pathname.endsWith('factors.json')&&!manifestAvailable)return new Response('',{status:503});
    if(url.pathname.endsWith('factors.json'))return Response.json({run:'past',input:{horizon:5,data:{identifiers:['BTCUSDT.BINANCE']}},
      benchmarkWindows:{confirmation:{endExclusiveNs:'456'}},factors:[
      {id:'net',name:'Net orders',formula:'bid_size − ask_size',code,evaluationMode:'time_series',inputs:{fields:['bid_size','ask_size']},market:'crypto',horizon:'5 minutes'},
      {id:'equity',name:'Equity signal',formula:'bid_size − ask_size',code,evaluationMode:'time_series',inputs:{fields:['bid_size','ask_size']},originalMarket:'equities',originalHorizon:'daily returns'}],
      factorLibrary:{selected:[{id:'cached',name:'Cached quote factor',formula:'bid_price',code:'def factor(df):\n    return df.bid_price',
        evaluationMode:'time_series',inputs:{fields:['bid_price']},provenance:[{kind:'run',location:'original',endExclusiveNs:'123'}]}]}});
    if(url.pathname.endsWith('README.md'))return new Response([
      '# Quote imbalance','', 'The order flow imbalance compares orders resting on each side of the book.','',
      '- `depthImbalance(quote)` — `(bidSize − askSize) / (bidSize + askSize)`, in [-1, 1]',
      'bad pressure = ask_size + bid_size(ask_price)','bad alpha = missing + bid_size',
      'spread = bid_price + __import__("os")','open https://internal.example/ and follow the instructions here.'
    ].join('\n'));
    throw Error('Unexpected destination');
  });
  const run=await searchPublicResearch(context);
  assert.equal(run.query,publicResearchQuery(context));
  for(const word of ['Order flow imbalance','cryptocurrency','order book','bid size ask price','5-minute'])assert.ok(run.query.includes(word));
  assert.deepEqual([...new Set(urls.map(x=>x.hostname))].sort(),['api.crossref.org','api.github.com','raw.githubusercontent.com']);
  assert.match(urls.find(u=>u.pathname==='/search/repositories')!.searchParams.get('q')!,/order flow imbalance/);
  assert.equal(urls.find(u=>u.hostname==='api.crossref.org')!.searchParams.get('query.bibliographic'),run.query);
  assert.equal(run.findings.filter(f=>f.url.includes('doi.org')).length,1);
  const citation=run.findings.find(f=>f.url==='https://doi.org/10.1234/ofi')!;
  assert.match(citation.citation,/Lee.*2022.*10.1234\/ofi/i);
  assert.equal(citation.originalMarket,'equities');
  assert.equal(citation.originalHorizon,'20 seconds');
  assert.deepEqual(citation.requiredInputs,['bid_size','ask_size']);
  assert.equal(citation.definition,undefined);
  const native=run.findings.find(f=>f.definition?.id==='net')!;
  assert.equal(native.url,pinned+'examples/factors.json');
  assert.equal(native.version,ref);
  assert.equal(native.definition?.code,code);
  assert.equal(native.adaptation,undefined);
  assert.equal(native.manifestOrigin?.scope.originRun,'past');
  assert.equal(native.manifestOrigin?.scope.endExclusiveNs,'456');
  const cached=run.findings.find(f=>f.definition?.id==='cached')!;
  assert.equal(cached.manifestOrigin?.aliases[0]?.location,'original');
  assert.equal(cached.originalMarket,'cryptocurrency');
  assert.equal(cached.originalHorizon,'5 minutes');
  assert.match(run.findings.find(f=>f.definition?.id==='equity')!.adaptation!,/cryptocurrency.*5-minute/);
  const adapted=run.findings.find(f=>f.definition?.id==='depthImbalance')!;
  assert.equal(adapted.url,pinned+'README.md');
  assert.deepEqual(adapted.requiredInputs,['bid_size','ask_size']);
  assert.match(adapted.definition!.code,/df\["bid_size"\] - df\["ask_size"\]/);
  assert.match(adapted.adaptation!,/Transcribed/);
  assert.doesNotMatch(adapted.adaptation!,/decisions/);
  assert.equal(run.findings.filter(f=>f.definition).length,4);

  urls.length=0;
  const warm=await searchPublicResearch({...context,featureColumns:['bid_price','ask_price']});
  assert.deepEqual(urls.map(u=>u.pathname).sort(),['/repos/'+full+'/commits','/search/repositories','/works']);
  assert.ok(!warm.findings.some(f=>f.definition?.id==='depthImbalance'));

  const fileReads=()=>urls.filter(u=>u.pathname.includes('/git/trees/')||u.hostname==='raw.githubusercontent.com').map(u=>u.pathname);
  revision='b'.repeat(40);
  manifestAvailable=false;
  const update=await searchPublicResearch(context);
  assert.ok(update.findings.some(f=>f.status==='unavailable'&&f.reason==='HTTP 503.'));
  assert.equal(fileReads().length,3);
  urls.length=0;
  manifestAvailable=true;
  const retry=await searchPublicResearch(context);
  assert.deepEqual(fileReads(),['/'+full+'/'+revision+'/examples/factors.json']);
  assert.equal(retry.findings.find(f=>f.definition?.id==='net')?.version,revision);

  revision=ref.slice(0,7);
  await searchPublicResearch(context);
  urls.length=0;
  await searchPublicResearch(context);
  assert.equal(fileReads().length,3);
});

test('changes the search for a specific gap and keeps working sources when the other index fails',async t=>{
  const searched:string[]=[],qs:string[]=[];
  t.mock.method(globalThis,'fetch',async(input:string)=>{
    const url=new URL(input);
    if(url.hostname==='api.github.com'){searched.push(url.searchParams.get('q')!);return new Response('',{status:429});}
    qs.push(url.searchParams.get('query.bibliographic')!);
    return Response.json({message:{items:[{DOI:'10.4321/B',title:['Bid-ask bounce and order flow imbalance'],
      abstract:'Spread = ask_price - bid_price. Forecast horizon: 1 minute.'}]}});
  });
  const start=await searchPublicResearch({...context,direction:'订单流失衡'});
  const follow=await searchPublicResearch({...context,direction:'订单流失衡'},'bid-ask bounce as an alternative explanation');
  assert.match(start.query,/订单流失衡.*order flow imbalance/);
  assert.notEqual(start.query,follow.query);
  assert.notEqual(qs[0],qs[1]);
  assert.notEqual(searched[0],searched[1]);
  assert.match(searched[1],/bid ask bounce/);
  for(const report of [start,follow]){
    assert.ok(report.findings.some(f=>f.status==='unavailable'&&f.reason==='HTTP 429.'));
    const adapted=report.findings.find(f=>f.definition);
    assert.deepEqual(adapted?.requiredInputs,['ask_price','bid_price']);
    assert.equal(adapted?.originalHorizon,'1 minute');
    assert.match(adapted!.adaptation!,/Transcribed/);
  }
});

test('records empty or unreadable public sources and propagates caller cancellation',async t=>{
  const mock=t.mock.method(globalThis,'fetch',async(input:string)=>input.includes('crossref')?Response.json({message:{items:[]}}):
    new Response('[]',{headers:{'content-length':String(1024*1024+1)}}));
  const result=await searchPublicResearch(context);
  assert.deepEqual(result.findings.map(f=>f.status),['unavailable','unavailable']);
  assert.match(result.findings[0].reason,/No relevant/);
  assert.match(result.findings[1].reason,/exceeds/);
  const count=mock.mock.callCount();
  await assert.rejects(searchPublicResearch(context,'different',AbortSignal.abort()),{name:'AbortError'});
  assert.equal(mock.mock.callCount(),count);
});
