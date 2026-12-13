import timers from 'node:timers/promises';
import {SaxesParser} from 'saxes';
import {readPublicBody} from './public-fetch.ts';

export const arxivEndpoint = 'https://export.arxiv.org/api/query';
export type ArxivPaper = {
  id: string; version?: string; title: string; authors: string[]; published: string; updated?: string;
  abstract: string; doi?: string; url: string;
};

const atomNamespace = 'http://www.w3.org/2005/Atom';
const arxivNamespace = 'http://arxiv.org/schemas/atom';
const maxResults = 5;
const oneDay = 24 * 60 * 60 * 1000;
const space = (text: string) => text.replace(/\s+/g, ' ').trim();

function identifier(url: string) {
  const match = /^https?:\/\/arxiv\.org\/abs\/(\d{4}\.\d{4,5}|[a-z][a-z0-9.-]*\/\d{7})(v[1-9]\d{0,5})?$/i.exec(url);
  if (match) return {id: match[1], version: match[2]};
}

type AtomEntry = {id: string; title: string; published: string; updated?: string; summary: string; authors: string[];
  alternate: string; doi: string; doiLink: string};

function journalDoi(value: string) {
  const doi = value.replace(/^(?:doi:\s*|https?:\/\/(?:dx\.)?doi\.org\/)/i, '');
  if (/^10\.\d{4,9}\/[^\s<>"]+$/i.test(doi) && !/^10\.48550\/arxiv\./i.test(doi)) return doi;
}

function paper(entry: AtomEntry): ArxivPaper | undefined {
  if (/^https?:\/\/arxiv\.org\/api\/errors(?:[#/?]|$)/i.test(entry.id)) {
    throw Error('arXiv API error: ' + (entry.summary || entry.title).slice(0, 250));
  }
  const parsed = identifier(entry.id);
  if (!parsed || !entry.title || !/^\d{4}-\d\d-\d\d/.test(entry.published) || !Number.isFinite(Date.parse(entry.published))) return;
  const alternate = identifier(entry.alternate);
  const version = parsed.version ?? (alternate?.id === parsed.id ? alternate.version : undefined);
  const doi = journalDoi(entry.doi) ?? journalDoi(entry.doiLink);
  return {id: parsed.id, ...(version && {version}), title: entry.title, authors: entry.authors,
    published: entry.published, ...(entry.updated && {updated: entry.updated}),
    abstract: entry.summary, url: 'https://arxiv.org/abs/' + parsed.id + (version ?? ''),
    ...(doi && {doi})};
}

function newest(previous: ArxivPaper | undefined, current: ArxivPaper) {
  return !previous || Number(current.version?.slice(1) ?? 0) > Number(previous.version?.slice(1) ?? 0) ? current : previous;
}

function parseFeed(xml: string): ArxivPaper[] {
  const parser = new SaxesParser({xmlns: true});
  const stack: string[] = [];
  const papers = new Map<string, {latest: ArxivPaper; journal?: ArxivPaper}>();
  let entry: AtomEntry | undefined, count = 0;
  let field: 'id' | 'title' | 'published' | 'updated' | 'summary' | 'doi' | 'author' | undefined;
  let fieldDepth = 0, content = '';
  parser.on('doctype', () => { throw Error('Unexpected document type in arXiv feed.'); });
  parser.on('opentag', tag => {
    const name = tag.uri === atomNamespace ? tag.local : tag.uri === arxivNamespace && tag.local === 'doi' ? 'arxiv:doi' : '';
    stack.push(name);
    if (stack.length === 1 && name !== 'feed') throw Error('Expected an arXiv Atom feed.');
    if (stack.length === 2 && name === 'entry') {
      count++;
      entry = {id:'', title:'', published:'', summary:'', authors:[], alternate:'', doi:'', doiLink:''};
    }
    if (!entry) return;
    if (stack.length === 3) {
      if (name === 'id' || name === 'title' || name === 'published' || name === 'updated' || name === 'summary') field = name;
      else if (name === 'arxiv:doi') field = 'doi';
      else if (name === 'author') entry.authors.push('');
      else if (name === 'link') {
        const {rel, href, title, type} = tag.attributes;
        if (rel?.value === 'alternate' && (!type || type.value === 'text/html')) entry.alternate = href?.value ?? '';
        if (rel?.value === 'related' && title?.value === 'doi') entry.doiLink = journalDoi(href?.value ?? '') ?? entry.doiLink;
      }
    } else if (stack.length === 4 && stack[2] === 'author' && name === 'name') field = 'author';
    if (field && !fieldDepth) { fieldDepth = stack.length; content = ''; }
  });
  const append = (text: string) => { if (field) content += text; };
  parser.on('text', append);
  parser.on('cdata', append);
  parser.on('closetag', () => {
    if (entry && field && fieldDepth === stack.length) {
      const value = space(content);
      if (field === 'author') entry.authors[entry.authors.length - 1] = value;
      else entry[field] = value;
      field = undefined;
      fieldDepth = 0;
    }
    if (entry && stack.length === 2) {
      const current = paper(entry);
      if (current) {
        const editions = papers.get(current.id);
        if (editions || papers.size < maxResults) papers.set(current.id, {
          latest: newest(editions?.latest, current),
          journal: current.doi ? newest(editions?.journal, current) : editions?.journal,
        });
      }
      entry = undefined;
    }
    stack.pop();
  });
  parser.write(xml).close();
  if (count && !papers.size) throw Error('The arXiv feed contained no readable entries.');
  return [...papers.values()].map(({latest, journal}) => journal && !latest.doi ? {...latest, doi: journal.doi} : latest);
}

// arXiv asks API clients to use a single connection, leaving three seconds
// between requests. The index is refreshed daily, so reuse successful feeds.
const cache = new Map<string, {expires: number; papers: ArxivPaper[]}>();
type Request = {result: Promise<ArxivPaper[]>; controller: AbortController; readers: number};
const pending = new Map<string, Request>();
let serial = Promise.resolve(), queued = 0, nextStart = 0, retryAfter = 0;

async function fetchPapers(query: string, signal: AbortSignal) {
  const url = new URL(arxivEndpoint);
  url.search = new URLSearchParams({search_query: query, start: '0', max_results: String(maxResults),
    sortBy: 'relevance', sortOrder: 'descending'}).toString();
  const response = await fetch(url.href, {signal, credentials: 'omit', redirect: 'error', headers: {
    Accept: 'application/atom+xml', 'User-Agent': 'AlphaZonai (https://github.com/zhengui666/AlphaZonai)',
  }});
  const retry = response.headers.get('retry-after');
  if ((response.status === 429 || response.status === 503) && retry) {
    const until = /^\d+$/.test(retry) ? Date.now() + Number(retry) * 1000 : Date.parse(retry);
    if (Number.isFinite(until)) retryAfter = until;
  }
  return parseFeed(await readPublicBody(response));
}

function enqueue(query: string): Request {
  const now = Date.now();
  if (retryAfter > now) throw Error('arXiv requested a retry after ' + Math.ceil((retryAfter - now) / 1000) + ' seconds.');
  // Even an immediate response leaves its successor three seconds behind.
  if (Math.max(0, nextStart - now) + queued * 3000 >= 8000) throw Error('arXiv queue wait exceeds the search deadline.');
  const controller = new AbortController();
  queued++;
  const result = serial.then(async () => {
    controller.signal.throwIfAborted();
    if (retryAfter > Date.now()) throw Error('arXiv requested a retry after ' + Math.ceil((retryAfter - Date.now()) / 1000) + ' seconds.');
    const wait = nextStart - Date.now();
    if (wait > 0) await timers.setTimeout(wait, undefined, {signal: controller.signal});
    try {
      const papers = await fetchPapers(query, controller.signal);
      if (cache.size >= 64) cache.delete(cache.keys().next().value!);
      cache.set(query, {papers, expires: Date.now() + oneDay});
      return papers;
    } finally { nextStart = Date.now() + 3000; }
  });
  const request = {result, controller, readers: 0};
  pending.set(query, request);
  const finish = () => {
    queued--;
    if (pending.get(query) === request) pending.delete(query);
  };
  serial = result.then(finish, finish);
  return request;
}

export async function searchArxiv(query: string, signal: AbortSignal, verbatim=false): Promise<ArxivPaper[]> {
  signal.throwIfAborted();
  const key = verbatim?query:space(query);
  if (!key || key.length > 2048) throw Error('Invalid arXiv search query length.');
  const cached = cache.get(key);
  if (cached && Date.now() < cached.expires) return cached.papers;
  if (cached) cache.delete(key);
  const current = pending.get(key);
  const request = current && !current.controller.signal.aborted ? current : enqueue(key);
  // One caller can abandon a shared fetch while the other readers finish it.
  const deadline = AbortSignal.any([signal, AbortSignal.timeout(8000)]);
  const {promise, reject} = Promise.withResolvers<never>();
  const cancel = () => reject(deadline.reason);
  deadline.addEventListener('abort', cancel, {once: true});
  request.readers++;
  try { return await Promise.race([request.result, promise]); }
  finally {
    deadline.removeEventListener('abort', cancel);
    if (--request.readers === 0 && deadline.aborted) request.controller.abort(deadline.reason);
  }
}
