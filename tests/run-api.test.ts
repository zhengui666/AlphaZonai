import test from 'node:test';
import assert from 'node:assert/strict';
import {EventEmitter} from 'node:events';
import {spawnSync} from 'node:child_process';
import {mkdtemp,readFile,readdir,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {agentWriteError,runStatus,streamRun} from '../src/run-api.ts';
import type {RunRecordData} from '../src/run-state.ts';
import {settingsStore} from '../src/settings.ts';
import {rm} from 'node:fs/promises';

test('old application state is rejected without opening the database or writing a new protocol marker',async t=>{
  const cwd=await mkdtemp(join(tmpdir(),'az-protocol-'));
  t.after(()=>rm(cwd,{recursive:true,force:true}));
  const state=join(cwd,'state');
  await settingsStore(state).edit(s=>{s.data.port=0;});
  const db=join(state,'pi.sqlite');
  await writeFile(db,'opaque previous release');
  for(const marker of [undefined,1,2]){
    if(marker)await writeFile(join(state,'protocol.json'),JSON.stringify({version:marker}));
    const before=await readdir(state);
    const result=spawnSync(process.execPath,[fileURLToPath(new URL('../src/server.ts',import.meta.url))],{cwd,encoding:'utf8',timeout:10000});
    assert.equal(result.status,1,result.stderr);
    assert.match(result.stderr,/STATE_PROTOCOL_MISMATCH/);
    assert.equal(await readFile(db,'utf8'),'opaque previous release');
    assert.deepEqual(await readdir(state),before);
  }
});

test('slow subscribers get just the newest status, without history, model prompts or unrelated strategies',async t=>{
  const large='private source '.repeat(100_000);
  const run={id:'a',status:'running',current:0,limit:1,modelSubmissions:2,candidateSubmissions:1,
    admission:{direction:large},generations:[{rows:[{code:large}]}],
    strategies:{wanted:{id:'wanted',status:'validated',bundle:large,deployments:{earlier:{status:'failed'},chosen:{status:'pushing'}}},
      other:{id:'other',status:'backtesting',deployments:{}}},
    progress:{completed:0,total:100,startedAt:10,timingsMs:{},modelCalls:{one:{large}}}} as unknown as RunRecordData;
  const params=new URLSearchParams({strategy:'wanted',target:'chosen'});
  const small=runStatus(run,params);
  assert.deepEqual(Object.keys(small.strategies!),['wanted']);
  assert.deepEqual(Object.keys(small.strategies!.wanted.deployments),['chosen']);
  assert.ok(JSON.stringify(small).length<500);
  const frames:string[]=[];
  const response=Object.assign(new EventEmitter(),{writeHead:()=>{},write:(data:string)=>{frames.push(data);return frames.length>1;}});
  let stopped=false;
  let notify:(v:object)=>Promise<void>;
  const watch={value:run,start(fn:typeof notify){notify=fn;},stop(){stopped=true;}};
  t.after(()=>{response.emit('close');});
  streamRun(response,watch,params);
  for(let i=1;i<=100;i++)await notify({kind:'value',value:{...run,progress:{...run.progress,completed:i}}});
  assert.equal(frames.length,1);
  response.emit('drain');
  assert.deepEqual(frames.map(line=>JSON.parse(line.slice(6))).map(x=>[x.version,x.progress.completed]),[[1,0],[2,100]]);
  await notify({kind:'value',value:{...run,progress:{...run.progress,completed:100},generations:[]}});
  assert.equal(frames.length,2);
  response.emit('close');
  assert.ok(stopped);
});

test('agent write paths separate browser use, local CLI and configured bearer auth',()=>{
  const localHost=true;
  assert.equal(agentWriteError({localHost,origin:'http://localhost:25447'}),'WEB_READ_ONLY');
  assert.equal(agentWriteError({localHost,browser:'same-origin',authorization:'Bearer one'},'one'),'WEB_READ_ONLY');
  assert.equal(agentWriteError({localHost}),null);
  assert.equal(agentWriteError({localHost:false}),'AGENT_AUTH_REQUIRED');
  assert.equal(agentWriteError({localHost,authorization:'Bearer two'},'one'),'AGENT_AUTH_REQUIRED');
  assert.equal(agentWriteError({localHost:false,authorization:'Bearer one'},'one'),null);
});
