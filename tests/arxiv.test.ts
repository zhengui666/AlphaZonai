import assert from 'node:assert/strict';
import test, {type TestContext} from 'node:test';
import timers from 'node:timers/promises';
import {arxivEndpoint, searchArxiv} from '../src/arxiv.ts';

const atom = 'http://www.w3.org/2005/Atom', api = 'http://arxiv.org/schemas/atom';
const feed = (body = '') => `<feed xmlns="${atom}" xmlns:arxiv="${api}">${body}</feed>`;
const published = '2003-07-03T13:47:30Z';
const entry = (id: string, more: string) => `<entry><id>http://arxiv.org/abs/${id}</id><published>${published}</published>${more}</entry>`;
const signal = new AbortController().signal;
let testDay = 0;

function transport(t: TestContext, respond: (url: URL, init: RequestInit) => Response | Promise<Response>) {
  let now = Date.UTC(2030, 0, testDay += 2);
  const calls: {url: URL; at: number; init: RequestInit}[] = [];
  t.mock.method(Date, 'now', () => now);
  t.mock.method(timers, 'setTimeout', async (ms: number, _: unknown, options: {signal: AbortSignal}) => {
    options.signal.throwIfAborted();
    now += ms;
  });
  t.mock.method(globalThis, 'fetch', async (input: string, init: RequestInit) => {
    const url = new URL(input);
    calls.push({url, at: now, init});
    return respond(url, init);
  });
  return {calls, advance: (ms: number) => { now += ms; }};
}

test('retains the latest version, original publication date, official link, journal DOI and author list', async t => {
  const xml = feed(
    entry('2401.00001v9', '<title>Older title</title><arxiv:doi>10.1234/Journal</arxiv:doi>') +
    entry('hep-ex/0307015', '<title>Old-style identifier</title><link rel="alternate" type="text/html" href="http://arxiv.org/abs/hep-ex/0307015v3"/>') +
    entry('2401.00001v10', `<title>Order flow &amp; returns</title><author><name>Ada Smith</name></author>
      <author><name>Sam Jones</name></author><summary>Prices <![CDATA[< 10]]> at   the ask.</summary>`) +
    entry('hep-ex/0307015v1', '<title>Old-style identifier</title><arxiv:doi>10.1234/Old</arxiv:doi>') +
    entry('2501.00002', '<title>Unversioned paper</title><link rel="alternate" href="https://arxiv.org/abs/2501.12345v2"/>')
  );
  const {calls} = transport(t, () => new Response(xml));
  const papers = await searchArxiv('ti:"order flow" AND cat:q-fin.TR', signal);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url.origin + calls[0].url.pathname, arxivEndpoint);
  assert.equal(calls[0].url.searchParams.get('search_query'), 'ti:"order flow" AND cat:q-fin.TR');
  assert.equal(calls[0].url.searchParams.get('max_results'), '5');
  assert.equal(calls[0].init.redirect, 'error');
  assert.deepEqual(papers.map(p => p.url), ['https://arxiv.org/abs/2401.00001v10',
    'https://arxiv.org/abs/hep-ex/0307015v3', 'https://arxiv.org/abs/2501.00002']);
  assert.deepEqual(papers[0], {id:'2401.00001', version:'v10', url:'https://arxiv.org/abs/2401.00001v10',
    title:'Order flow & returns', authors:['Ada Smith', 'Sam Jones'], published, abstract:'Prices < 10 at the ask.', doi:'10.1234/Journal'});
  assert.equal(papers[1].doi, '10.1234/Old');
});

test('recognizes prefixed Atom, isolates foreign elements and reads an explicit DOI link', async t => {
  transport(t, () => new Response(`<a:feed xmlns:a="${atom}" xmlns:x="urn:other" xmlns:arxiv="${api}"><a:entry>
    <a:id>http://arxiv.org/abs/0704.0001v2</a:id><x:title>Other</x:title><a:title>Liquidity</a:title>
    <a:published>${published}</a:published><x:author><a:name>Unrelated</a:name></x:author>
    <a:author><a:name>Jane Doe</a:name></a:author><a:author/><x:doi>10.5678/other</x:doi>
    <arxiv:doi>10.48550/arXiv.0704.0001</arxiv:doi>
    <a:link title="doi" rel="related" href="https://dx.doi.org/10.1234/paper"/></a:entry>
    <a:entry><a:id>https://arxiv.org/abs/0704.0002v1</a:id><a:title>Volume</a:title><a:published>${published}</a:published>
    <arxiv:doi>https://doi.org/10.48550/ARXIV.0704.0002</arxiv:doi></a:entry></a:feed>`));
  const [paper, preprint] = await searchArxiv('ti:liquidity', signal);
  assert.equal(paper.title, 'Liquidity');
  assert.deepEqual(paper.authors, ['Jane Doe', '']);
  assert.equal(paper.doi, '10.1234/paper');
  assert.equal(preprint.doi, undefined);
});

test('caches empty feeds for one day but retries a malformed or unavailable response', async t => {
  const replies = [new Response(feed()), new Response(feed()), new Response('<html/>'), new Response(feed('<entry>')),
    new Response(feed('<entry><id>http://arxiv.org/api/errors#bad</id><title>Error</title><summary>Bad input</summary></entry>')),
    new Response('x', {headers: {'content-length': String(1024 * 1024 + 1)}}), new Response(feed())];
  const {calls, advance} = transport(t, () => replies.shift()!);
  assert.deepEqual(await searchArxiv('  ti:empty ', signal), []);
  assert.deepEqual(await searchArxiv('ti:empty', signal), []);
  assert.equal(calls.length, 1);
  advance(24 * 3600 * 1000);
  await searchArxiv('ti:empty', signal);
  assert.equal(calls.length, 2);
  for (const reason of [/Atom feed/, /tag/i, /arXiv API error: Bad input/, /exceeds/]) {
    await assert.rejects(searchArxiv('ti:retry', signal), reason);
  }
  assert.deepEqual(await searchArxiv('ti:retry', signal), []);
  assert.equal(calls.length, 7);
});

test('shares duplicate requests, preserves independent cancellation and spaces serialized queries', async t => {
  const started = Promise.withResolvers<void>(), finish = Promise.withResolvers<Response>();
  const {calls, advance} = transport(t, (url) => {
    if (url.searchParams.get('search_query') === 'ti:shared') { started.resolve(); return finish.promise; }
    return new Response(feed());
  });
  const first = new AbortController(), queued = new AbortController();
  const abandoned = searchArxiv('ti:shared', first.signal), shared = searchArxiv('ti:shared', signal);
  const skipped = searchArxiv('ti:abandoned', queued.signal), next = searchArxiv('ti:different', signal);
  await started.promise;
  first.abort(); queued.abort();
  await Promise.all([assert.rejects(abandoned, {name: 'AbortError'}), assert.rejects(skipped, {name: 'AbortError'})]);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].init.signal!.aborted, false);
  advance(3500);
  const finishedAt = Date.now();
  finish.resolve(new Response(feed()));
  await Promise.all([shared, next]);
  assert.deepEqual(calls.map(c => c.url.searchParams.get('search_query')), ['ti:shared', 'ti:different']);
  assert.ok(calls[1].at - finishedAt >= 3000);
  await searchArxiv('ti:shared', signal);
  assert.equal(calls.length, 2);
});

test('observes Retry-After and resumes without caching transport failures', async t => {
  const replies = [new Response('', {status:429, headers:{'retry-after':'60'}}), new Response(feed())];
  const {calls, advance} = transport(t, () => replies.shift()!);
  await assert.rejects(searchArxiv('ti:backoff', signal), /HTTP 429/);
  await assert.rejects(searchArxiv('ti:backoff', signal), /retry after 60 seconds/);
  assert.equal(calls.length, 1);
  advance(60_000);
  assert.deepEqual(await searchArxiv('ti:backoff', signal), []);
  await assert.rejects(searchArxiv('ti:backoff', AbortSignal.abort()), {name: 'AbortError'});
  assert.equal(calls.length, 2);
});

test('rejects the fourth distinct query immediately when three queue intervals exceed the budget',async t=>{
  const pending=Promise.withResolvers<Response>();
  const {calls}=transport(t,()=>calls.length===1?pending.promise:new Response(feed()));
  const first=['a','b','c'].map(id=>searchArxiv('ti:pending-'+id,signal));
  await assert.rejects(searchArxiv('ti:pending-d',signal),/queue wait exceeds/);
  assert.equal(calls.length,1);
  pending.resolve(new Response(feed()));
  await Promise.all(first);
  assert.equal(calls.length,3);
});
