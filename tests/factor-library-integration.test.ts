import assert from 'node:assert/strict';
import cluster from 'node:cluster';
import {once} from 'node:events';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import {fileURLToPath} from 'node:url';
import {BACKGROUND_CONTEXT as ctx,withAbortSignal} from '@earendil-works/chord/context';
import {createModels} from '@earendil-works/pi-ai/models';
import {createRegistry,Harness} from '@earendil-works/pi-durable';
import {openNodeSqliteStorage} from '@earendil-works/pi-durable/storage/sqlite/node';
import {createCogAlpha,Runs} from '../src/extension.ts';
import {minute} from '../src/method.ts';
import {settingsStore} from '../src/settings.ts';

// A fresh server process must serve the same library as the research workers.
async function withServer<T>(cwd:string,inspect:(get:(path:string)=>Promise<any>)=>Promise<T>){
  cluster.setupPrimary({exec:fileURLToPath(new URL('../src/server.ts',import.meta.url)),cwd,execArgv:[]});
  const worker=cluster.fork(),exited=once(worker,'exit');
  try{
    const [address]=await once(worker,'listening',{signal:AbortSignal.timeout(15_000)});
    return await inspect(async path=>{
      const response=await fetch('http://127.0.0.1:'+address.port+path);
      assert.equal(response.status,200,path);
      return response.json();
    });
  }finally{
    worker.process.kill('SIGTERM');
    await exited;
  }
}

test('a restarted library supplies exact parents to later research and exports both operator steps',async t=>{
  const cwd=await mkdtemp(join(tmpdir(),'az-library-restart-')), stateDir=join(cwd,'state');
  t.after(()=>rm(cwd,{recursive:true,force:true}));
  await settingsStore(stateDir).edit(s=>{s.data.port=0;s.review.enabled=false;});
  const source='00000000-0000-4000-8000-000000000001',cross='00000000-0000-4000-8000-000000000002';
  const fallback='00000000-0000-4000-8000-000000000003',localCross='00000000-0000-4000-8000-000000000004';
  const columns=['open','high','low','close','volume'];
  const checks=new Map<string,string[]>(),prompts=new Map<string,string>();
  const {extension,Run}=createCogAlpha({stateDir,nautilusSettings:async()=>({python:'python3',targets:[]})},{
    keys:['ic'],contract:'Return an indexed series.',
    prepare:async c=>({columns:c.id===fallback?['volume']:columns,rows:80,labelRows:79,instruments:1}),
    preflight:async code=>{checks.set(code,['preflight']);return {};},
    score:async(code,c)=>{
      checks.get(code)!.push('score');
      const branch=Number(code.match(/# branch 0\.(\d+)/)![1]);
      if(c.id===fallback&&branch===0)return {scores:{ic:null}};
      return {scores:{ic:(c.id===source?0.7:0.1)+branch/10}};
    }
  },async(_api,_ctx,key,prompt,_sampling,_role,target)=>{
    const {runId}=target!;
    if(key.startsWith('feedback:'))return '{"summary":"Recorded."}';
    if(key.includes(':guidance'))return '{"guidance":"Test observed volume."}';
    if(key.includes(':review:')||key.endsWith(':promotion')){
      const verdict={pass:true,reason:'Uses observations at decision time.'};
      return JSON.stringify({codeQuality:verdict,logic:verdict});
    }
    const [branch,stage]=key.split(':');
    prompts.set(runId+'/'+key,prompt);
    const name=({[source]:'Earlier',[cross]:'Mixed',[localCross]:'Local cross',[fallback]:'Fresh'})[runId]+' '+key;
    let fields=runId===fallback?['volume']:['close'];
    let expression='df["'+fields[0]+'"]';
    if(runId===cross||runId===localCross){
      expression+=' * '+(stage==='mutation'?'1.5':'1.1');
      if(branch!=='0.0'){
        fields=['close','open','high','low'];
        expression+=' + (df["close"] - df["open"]) / (0.001 + df["high"] - df["low"])';
      }
    }
    const code='# branch '+branch+' '+name+'\ndef factor(df):\n    return '+expression;
    return JSON.stringify({name,hypothesis:'The observed level predicts the next return.',formula:expression,code,
      inputs:{fields},evaluationMode:'time_series'});
  });
  async function generation(id:string,parentRevisionIds?:string[]){
    const registry=createRegistry();registry.install(extension);
    const h=await Harness.open(await openNodeSqliteStorage(join(stateDir,'pi.sqlite')),{registry,models:createModels()},ctx);
    try{
      const root=await h.root(ctx);
      const input={start:'2026-01-01',end:id===source?'2026-01-02':'2026-01-03',horizon:1,data:{data_cls:'Bar'},
        evaluationMode:'time_series',decisionIntervalSeconds:60,...(parentRevisionIds&&{parentRevisionIds})};
      const task=await root.commit(async tx=>{
        (await tx.doc(Runs,root.id)).runs[id]={id,input,status:'queued',created:new Date().toISOString(),generations:[]};
        return tx.createTask(Run,{id,...input,seed:1,rules:{...minute,initial:3,generations:0}},{ownership:{kind:'conversation'}});
      },ctx);
      h.resume();
      await h.waitForTask(task,withAbortSignal(AbortSignal.timeout(10_000),ctx));
      const report=(await h.snapshot(Runs,root.id,ctx))!.runs[id];
      assert.equal(report.status,'completed',report.error);
      return report;
    }finally{await h.close(ctx);}
  }
  const detail=(id:string)=>'/api/factor-library/'+encodeURIComponent(id);
  await generation(source);
  const [saved,pinned]=await withServer(cwd,async get=>{
    const matches=await get('/api/factor-library?q=Earlier&origin=local&validation=eligible');
    assert.equal(matches.entries.length,1);
    const publicRows=await get('/api/factor-library?origin=public');
    const pin=publicRows.entries.find(row=>row.name.includes('101'));
    assert.ok(pin,'a source-versioned executable public factor is available');
    return Promise.all([get(detail(matches.entries[0].id)),get(detail(pin.id))]);
  });
  assert.equal(saved.runId,source);
  assert.equal(saved.evaluation.scope.end,'2026-01-02');
  assert.ok(pinned.source.version&&pinned.source.url&&pinned.code);
  const missing='local:'+source+':missing@1';
  const mixed=await generation(cross,[saved.id,pinned.id]);
  const fresh=await generation(fallback,[saved.id,pinned.id,missing]);
  assert.ok(fresh.generations[0].rows.every(row=>row.operation==='seed'));
  const getExport=(id:string)=>'/api/runs/'+id+'/export';
  const [mixedCrossover,mixedMutation]=await withServer(cwd,async get=>{
    const report=await get(getExport(cross));
    const rows=mixed.generations[0].rows;
    assert.deepEqual(rows.map(row=>row.operation),['mutation','crossover','crossover_mutation']);
    const linked=rows.map(row=>report.lineage.filter(r=>r.candidateId===row.id));
    assert.deepEqual(linked[0][0].parentLibraryIds,[saved.id]);
    assert.deepEqual(linked[2].map(r=>r.operator),['factor-crossover','factor-mutate']);
    assert.deepEqual(linked[2][1].parentLibraryIds,[linked[2][0].libraryId]);
    for(const revision of [linked[1][0],linked[2][0]]){
      assert.deepEqual([...revision.parentLibraryIds].sort(),[saved.id,pinned.id].sort());
      const prompt=prompts.get(cross+'/'+revision.candidateId+':crossover')!;
      for(const parent of [saved,pinned])assert.ok(prompt.includes(JSON.stringify(parent.code)));
    }
    assert.deepEqual(report.libraryAncestors.map(r=>r.id).sort(),[pinned.id,saved.id].sort());
    assert.deepEqual(report.sourceCatalogQueries,{[source]:{data_cls:'Bar'}});
    assert.deepEqual(report.libraryAncestors.find(r=>r.origin==='public').source,pinned.source);
    for(const revision of linked.flat()){
      assert.deepEqual(checks.get(revision.code),['preflight','score']);
      const entry=await get(detail(revision.libraryId));
      assert.equal(entry.code,revision.code);
      assert.equal(entry.evaluation.runId,cross);
      assert.equal(entry.evaluation.scope.end,'2026-01-03');
      assert.notDeepEqual(entry.evaluation.scores,saved.evaluation.scores);
    }
    assert.deepEqual(await get(detail(saved.id)),saved);
    assert.deepEqual(await get(detail(pinned.id)),pinned);
    const {parentSelection}=await get(getExport(fallback));
    const partial=await get(detail(fresh.generations[0].rows[0].revisions[0].libraryId));
    assert.equal(partial.validation,'evaluated');
    assert.deepEqual(partial.evaluation.scores,{ic:null});
    for(const id of [saved.id,pinned.id,missing]){
      assert.ok(parentSelection.skipped.some(item=>item.id===id&&item.reason));
    }
    return linked[2].map(revision=>revision.libraryId);
  });
  await generation(localCross,[saved.id,mixedMutation]);
  await withServer(cwd,async get=>{
    const report=await get(getExport(localCross));
    const cross=report.lineage.find(revision=>revision.candidateId==='0.1'&&revision.operator==='factor-crossover');
    assert.deepEqual([...cross.parentLibraryIds].sort(),[saved.id,mixedMutation].sort());
    const ancestors=new Map(report.libraryAncestors.map(entry=>[entry.id,entry]));
    assert.deepEqual([...ancestors.keys()].sort(),[saved.id,pinned.id,mixedCrossover,mixedMutation].sort());
    assert.deepEqual(ancestors.get(mixedMutation).parentRevisionIds,[mixedCrossover]);
    assert.deepEqual(ancestors.get(mixedCrossover).parentRevisionIds.toSorted(),[saved.id,pinned.id].sort());
    assert.equal(ancestors.get(mixedCrossover).revisionId,saved.revisionId);
  });
});
