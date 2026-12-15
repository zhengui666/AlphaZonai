import {test} from 'node:test';
import assert from 'node:assert/strict';
import {passages} from '../src/passages.ts';

test('PDF context includes late results, preserves original page numbers and limits text',()=>{
  const filler='Many pages of introduction. '.repeat(200);
  const text=['Cover',...Array(30).fill(filler),filler+'Empirical results: intra-\nday spread '+filler,'References '+filler].join('\f');
  const context=passages(text,['spread']);
  assert.match(context,/^\[p. 2\]/);
  assert.match(context,/\[p. 32\].*Empirical results: intraday spread/);
  assert.ok(context.length<7300);
  assert.equal(passages('   \f',['spread']),'');
});
