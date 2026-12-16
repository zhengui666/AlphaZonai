import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {mkdtempSync,readFileSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';

const out=mkdtempSync(join(tmpdir(),'codex-protocol-'));
try{
  execFileSync('./node_modules/.bin/codex',['app-server','generate-ts','--experimental','--out',out]);
  const generated=file=>readFileSync(join(out,file+'.ts'),'utf8');
  const methods={
    ClientRequest:['initialize','account/read','account/rateLimits/read','account/login/start','account/login/cancel','account/logout',
      'model/list','thread/start','thread/resume','thread/fork','thread/unsubscribe','thread/turns/list',
      'thread/items/list','turn/start','turn/interrupt'],
    ClientNotification:['initialized'],
    ServerNotification:['turn/completed','item/completed','item/agentMessage/delta','thread/tokenUsage/updated',
      'account/login/completed','error'],
    ServerRequest:['item/tool/call']
  };
  for(const [file,expected] of Object.entries(methods)){
    const types=generated(file);
    for(const method of expected)assert.ok(types.includes('"'+method+'"'),method);
  }
  assert.equal(generated('v2/TokenUsageBreakdown'),readFileSync('src/codex/TokenUsageBreakdown.ts','utf8'));
}finally{rmSync(out,{recursive:true,force:true});}
