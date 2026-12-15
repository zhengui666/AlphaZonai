import {test} from 'node:test';
import assert from 'node:assert/strict';
import dns from 'node:dns/promises';
import https from 'node:https';
import {Readable} from 'node:stream';
import {readPdf} from '../src/pdf.ts';

test('PDF retrieval rejects non-public URLs including redirected destinations',async t=>{
  let requests=0;
  t.mock.method(dns,'lookup',async host=>({address:host==='paper.example'?'8.8.8.8':'10.0.0.2'}));
  t.mock.method(https,'get',(_,options,resolve)=>{
    requests++;
    options.lookup(null,null,(_,address)=>assert.equal(address,'8.8.8.8'));
    const res=Object.assign(Readable.from([]),{statusCode:302,headers:{location:'https://internal.example/a'}});
    resolve(res);
    return res;
  });
  for(const url of ['http://paper.example','https://127.0.0.1','https://[::1]','https://paper.example/a'])
    assert.equal(await readPdf(url),undefined);
  assert.equal(requests,1);
  await assert.rejects(readPdf('https://paper.example/b',AbortSignal.abort()),{name:'AbortError'});
});

test('parallel and repeated reads share the same native text extraction',async t=>{
  const lines='(Market liquidity) Tj T*\n'.repeat(20);
  const pdf=Buffer.from(`%PDF-1.4
1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj
2 0 obj << /Type /Pages /Count 1 /Kids [3 0 R] >> endobj
3 0 obj << /Type /Page /Parent 2 0 R /MediaBox [0 0 600 800] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >> endobj
4 0 obj << >> stream
BT /F1 12 Tf 16 TL 30 760 Td
${lines}ET
endstream
endobj
5 0 obj << /Type /Font /Subtype /Type1 /BaseFont /Helvetica >> endobj
trailer << /Root 1 0 R /Size 6 >>
%%EOF`);
  t.mock.method(dns,'lookup',async()=>({address:'8.8.8.8'}));
  const get=t.mock.method(https,'get',(_,options,resolve)=>{
    const res=Object.assign(Readable.from([pdf]),{statusCode:200,headers:{}});
    resolve(res);
    return res;
  });
  const link='https://example.org/doc.pdf';
  const [a,b]=await Promise.all([readPdf(link),readPdf(link+'#page=1')]);
  assert.equal(a?.pages,1);
  assert.match(a.text,/Market liquidity/);
  assert.equal(a,b);
  assert.equal(await readPdf(link),a);
  assert.equal(get.mock.callCount(),1);
});
