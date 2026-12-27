// Measure SQL projection and JSON decoding in isolation from HTTP and rendering.
import assert from 'node:assert/strict';
import {Store,Tx} from '../src/store.ts';
import {listStudies} from '../src/studies.ts';

const store=new Store(':memory:');
try{
  const tx=new Tx(store.db);
  const insert=store.db.prepare("INSERT INTO studies(id,data) VALUES(?,?)");
  const source='x'.repeat(8192);
  store.db.exec('BEGIN');
  for(let i=1;i<=10000;i++)insert.run(String(i),JSON.stringify({id:String(i),source,title:'Signal '+i,status:'ready'}));
  store.db.exec('COMMIT');
  const previous=store.db.prepare("SELECT json_remove(data,'$.source') item FROM studies ORDER BY rowid DESC LIMIT 50");
  const old=()=>previous.all().map(row=>JSON.parse(row.item));
  const page=()=>listStudies(tx,50);
  assert.deepEqual(old(),page());
  assert.equal(listStudies(tx,1,9951)[0].id,'9950');
  assert.equal(listStudies(tx,1,10001,'signal 9999')[0].id,'9999');
  function measure(fn){
    const samples=Array.from({length:101},()=>{
      const t=performance.now();
      fn();
      return performance.now()-t;
    }).sort((a,b)=>a-b);
    return {p50:samples[50],p95:samples[95]};
  }
  console.log({previousMs:measure(old),indexedMs:measure(page)});
}finally{await store.close();}
