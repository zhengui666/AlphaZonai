import test from 'node:test';
import assert from 'node:assert/strict';
import cluster from 'node:cluster';
import {once} from 'node:events';
import {mkdtemp,rm} from 'node:fs/promises';
import {get,type IncomingMessage} from 'node:http';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {json} from 'node:stream/consumers';
import {fileURLToPath} from 'node:url';
import {BACKGROUND_CONTEXT as ctx} from '@earendil-works/chord/context';
import {createSession,UsageDoc} from '@earendil-works/pi-durable';
import {openNodeSqliteStorage} from '@earendil-works/pi-durable/storage/sqlite/node';
import {settingsStore} from '../src/settings.ts';

async function withServer(cwd:string,check:(port:number)=>Promise<void>){
  // A cluster worker reports its actual listening port even when configured to use port zero.
  cluster.setupPrimary({exec:fileURLToPath(new URL('../src/server.ts',import.meta.url)),cwd,execArgv:[]});
  const worker=cluster.fork(),exited=once(worker,'exit');
  try{
    const [address]=await once(worker,'listening',{signal:AbortSignal.timeout(15_000)});
    await check(address.port);
  }finally{
    worker.process.kill('SIGTERM');
    await exited;
  }
}

async function readUsage(port:number,host='localhost'){
  const res=await new Promise<IncomingMessage>((resolve,reject)=>{
    get({hostname:'127.0.0.1',port,path:'/api/settings/model/usage',headers:{host}},resolve).on('error',reject);
  });
  return {status:res.statusCode,body:await json(res)};
}

function usage(units:number){
  return {input:8*units,output:4*units,cacheRead:2*units,cacheWrite:units,reasoning:units,totalTokens:15*units,
    cost:{input:units/8,output:units/4,cacheRead:units/16,cacheWrite:units/16,total:units/2}};
}

test('model settings report persisted per-provider usage across conversations to authorized clients',async t=>{
  const cwd=await mkdtemp(join(tmpdir(),'az-model-usage-'));
  t.after(()=>rm(cwd,{recursive:true,force:true}));
  const dir=join(cwd,'state');
  await settingsStore(dir).edit(settings=>{
    settings.data.port=0;
    settings.review.enabled=false;
  });
  await withServer(cwd,async port=>{
    assert.deepEqual(await readUsage(port),{status:200,body:{models:{}}});
  });

  const session=createSession(await openNodeSqliteStorage(join(dir,'pi.sqlite')));
  try{
    await session.commit(async tx=>{
      for(const units of [1,2]){
        const conversation=await tx.createConversation({ownership:{kind:'ownerless'}});
        const ledger=await tx.doc(UsageDoc,conversation.id);
        ledger.models['openai/shared-model']=usage(units);
        if(units===2){
          ledger.models['openai-codex/shared-model']=usage(4);
          ledger.tools['private-tool']=usage(8);
        }
      }
    },ctx);
  }finally{await session.close(ctx);}

  await withServer(cwd,async port=>{
    assert.deepEqual(await readUsage(port,'remote.example'),{status:403,body:{error:'SETTINGS_ACCESS'}});
    assert.deepEqual(await readUsage(port),{status:200,body:{models:{
      'openai/shared-model':usage(3),'openai-codex/shared-model':usage(4),
    }}});
  });
});
