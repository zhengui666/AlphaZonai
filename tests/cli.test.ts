import {test} from 'node:test';
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {createServer,type IncomingMessage,type ServerResponse} from 'node:http';
import {mkdtemp,rm,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {researchProfileNames} from '../src/model-settings.ts';

const cli=fileURLToPath(new URL('../cli/alphazonai.mjs',import.meta.url));
const run='10000000-0000-4000-8000-000000000001';
const strategy='20000000-0000-4000-8000-000000000002';
const dates=['--start','2026-10-01','--end','2026-10-08'];
function invoke(args:string[],stdin='',env?:Record<string,string>){
  return new Promise<{code:number;out:string;err:string}>((resolve,reject)=>{
    const child=spawn(process.execPath,[cli,...args],{env:env&&{...process.env,...env}});
    let out='',err='';
    child.stdout.setEncoding('utf8').on('data',s=>out+=s);
    child.stderr.setEncoding('utf8').on('data',s=>err+=s);
    child.stdin.on('error',()=>{});
    child.on('error',reject);
    child.on('close',code=>resolve({code:code??1,out,err}));
    child.stdin.end(stdin);
  });
}
const json=(res:ServerResponse,status:number,v:unknown)=>{
  res.writeHead(status,{'content-type':'application/json'});res.end(JSON.stringify(v));
};
async function fixture(handler:(req:IncomingMessage,res:ServerResponse)=>void|Promise<void>, use:(origin:string)=>Promise<void>){
  const server=createServer((req,res)=>void Promise.resolve(handler(req,res)).catch(()=>json(res,500,{error:'FIXTURE_ERROR'})));
  await new Promise<void>((resolve,reject)=>{
    server.once('error',reject);
    server.listen(0,'127.0.0.1',resolve);
  });
  try{
    const address=server.address();
    if(!address||typeof address==='string')throw Error('Invalid address');
    await use('http://127.0.0.1:'+address.port);
  }finally{await new Promise<void>(done=>server.close(()=>done()));}
}

test('native replays reference saved factors and opt into historical orders explicitly',async()=>{
  const args=['studies','replay','--id',run,'--factors',strategy+','+run,'--target','native',...dates,'--dry-run'];
  for(const execute of [false,true]){
    const result=await invoke(execute?[...args,'--execute']:args);
    assert.equal(result.code,0,result.err);
    assert.deepEqual(JSON.parse(result.out).data.body,{action:'replay',id:run,factors:[strategy,run],
      target:'native',start:'2026-10-01',end:'2026-10-08',execute});
  }
  const retrospective=await invoke([...args,'--retrospective','--from-replay',strategy]);
  assert.equal(JSON.parse(retrospective.out).data.body.fromReplay,strategy);
  assert.equal(JSON.parse(retrospective.out).data.body.retrospective,true);
  assert.match((await invoke(['studies','generate','--retrospective'])).err,/Unknown option --retrospective/);
  await fixture((req,res)=>json(res,200,{id:run,status:'ready'}),async origin=>{
    const result=await invoke(['studies','wait','--id',run,'--url',origin]);
    assert.equal(result.code,0,result.err);
    assert.equal(JSON.parse(result.out).data.status,'ready');
  });
});

test('CLI reads settings and submits each section without printing secret input values',async()=>{
  const secret='test-credential-value';
  const updates={
    model:{action:'connect-api-key',key:secret},nautilus:{targets:[],targetsRevision:0,strategyToken:secret},
    review:{enabled:false,time:'09:30',language:'en',objective:'Review fees'},
    data:{catalog:'/data/bars',accessTeam:'my-team',accessAud:'a'.repeat(64)},
  };
  const schema=await invoke(['schema','settings','set']);
  const {fields,researchProfiles}=JSON.parse(schema.out).data;
  assert.deepEqual(Object.keys(fields),Object.keys(updates));
  assert.deepEqual(researchProfiles,researchProfileNames);
  const defaults={connection:'api-key',model:'gpt-6.2-sol',effort:'medium',serviceTier:'default'};
  const translator={...defaults,effort:'low'};
  const coder={...defaults,effort:'high',serviceTier:'priority'};
  const view={writable:true,model:{defaults,profiles:{coder},inherited:{translator}},nautilus:{strategyTokenConfigured:true},review:updates.review,data:{}};
  const received:unknown[]=[];
  await fixture(async(req,res)=>{
    if(req.method==='POST'){
      let body='';for await(const chunk of req)body+=chunk;
      received.push([req.url,JSON.parse(body)]);
    }else assert.equal(req.url,'/api/settings');
    json(res,200,view);
  },async origin=>{
    const read=await invoke(['settings','get','--url',origin]);
    assert.deepEqual(JSON.parse(read.out).data,view);
    for(const profile of researchProfiles){
      const readProfile=await invoke(['settings','get','--url',origin,'--profile',profile]);
      const choice=profile==='coder'?coder:profile==='translator'?translator:defaults;
      assert.deepEqual(JSON.parse(readProfile.out).data,{profile,inherited:profile!=='coder',choice});
    }
    for(const [section,patch] of Object.entries(updates)){
      const args=['settings','set','--url',origin,'--section',section,'--file','-'];
      const preview=await invoke([...args,'--dry-run'],JSON.stringify(patch));
      assert.deepEqual(JSON.parse(preview.out).data.fields,Object.keys(patch));
      assert.ok(!(preview.out+preview.err).includes(secret));
      const saved=await invoke(args,JSON.stringify(patch));
      assert.deepEqual(JSON.parse(saved.out).data,view);
    }
    assert.deepEqual(received,Object.entries(updates).map(([key,value])=>['/api/settings/'+key,value]));
    const invalid=await invoke(['settings','set','--section','model','--file','-'],'{"key":"'+secret+'"');
    assert.equal(invalid.code,2);
    assert.ok(!(invalid.out+invalid.err).includes(secret));
  });
});

test('settings commands use an Access cookie and require an application token for remote updates',async t=>{
  const token='sample.header.signature',dir=await mkdtemp(join(tmpdir(),'alpha-cli-access-'));
  t.after(()=>rm(dir,{recursive:true,force:true}));
  const patch=join(dir,'settings.json');
  await writeFile(patch,'{"language":"en"}');
  const update=['settings','set','--section','review','--file',patch];
  const blocked=await invoke([...update,'--url','https://example.invalid']);
  assert.equal(blocked.code,2);assert.match(JSON.parse(blocked.err).error.message,/--token-file/);
  const invalid=await invoke([...update,'--url','https://example.invalid','--token-file','-'],'research-token');
  assert.equal(invalid.code,2);assert.ok(!invalid.err.includes('research-token'));
  await fixture((req,res)=>{
    assert.equal(req.headers.cookie,'CF_Authorization='+token);
    assert.equal(req.headers.authorization,undefined);
    json(res,200,{writable:true});
  },async origin=>{
    for(const cmd of [['settings','get'],update]){
      const result=await invoke([...cmd,'--url',origin,'--token-file','-'],token);
      assert.equal(result.code,0);assert.ok(!result.out.includes(token));
    }
  });
});

test('CLI imports the original performance report and reads its list and detail',async t=>{
  const report={id:run,mode:'paper',fills:[]};
  const directory=await mkdtemp(join(tmpdir(),'alpha-cli-token-'));
  t.after(()=>rm(directory,{recursive:true,force:true}));
  const tokenFile=join(directory,'token');
  await writeFile(tokenFile,'report-token\n',{mode:0o600});
  await fixture(async(req,res)=>{
    if(req.method==='POST'){
      assert.equal(req.url,'/api/performance');
      assert.equal(req.headers.authorization,'Bearer report-token');
      let body='';for await(const chunk of req)body+=chunk;
      assert.deepEqual(JSON.parse(body),report);
      return json(res,201,{id:run});
    }
    assert.equal(req.headers.authorization,undefined);
    if(req.url==='/api/performance')return json(res,200,{reports:[{id:run}]});
    assert.equal(req.url,'/api/performance/'+run);
    json(res,200,report);
  },async origin=>{
    const imported=await invoke(['performance','import','--url',origin,'--report-file','-','--token-file',tokenFile],JSON.stringify(report));
    assert.equal(imported.code,0);assert.deepEqual(JSON.parse(imported.out).data,{id:run});
    const list=await invoke(['performance','list','--url',origin]);
    assert.deepEqual(JSON.parse(list.out).data.reports,[{id:run}]);
    const detail=await invoke(['performance','show','--url',origin,'--id',run]);
    assert.deepEqual(JSON.parse(detail.out).data,report);
    const invalid=await invoke(['performance','import','--url',origin,'--report-file','-'],'{broken');
    assert.equal(invalid.code,2);assert.equal(JSON.parse(invalid.err).error.code,'USAGE');
  });
});

test('CLI requests an AI review and shows its persisted result',async()=>{
  const review='30000000-0000-4000-8000-000000000003';
  const history={reviews:[{id:review,trigger:'daily'}],daily:{lastDate:'2026-11-26'}};
  const objective='Compare trading costs at portfolio weights of 40% and 60%.';
  const selection=['performance','review','--id',run,'--review',review];
  const preview=await invoke([...selection,'--dry-run']);
  assert.deepEqual(JSON.parse(preview.out).data.body,{id:review,reportIds:[run],kind:'question'});
  const invalid=await invoke([...selection,'--with','invalid','--dry-run']);
  assert.equal(invalid.code,2);
  await fixture(async(req,res)=>{
    if(req.method==='POST'){
      assert.equal(req.url,'/api/performance/reviews');
      assert.equal(req.headers.authorization,'Bearer review-token');
      let body='';for await(const chunk of req)body+=chunk;
      assert.deepEqual(JSON.parse(body),{id:review,reportIds:[run,strategy],kind:'question',objective,language:'en'});
      return json(res,202,{id:review});
    }
    assert.equal(req.headers.authorization,undefined);
    if(req.url==='/api/performance/reviews')return json(res,200,history);
    assert.equal(req.url,'/api/performance/reviews/'+review);
    json(res,200,{id:review,status:'completed'});
  },async origin=>{
    const requested=await invoke([...selection,'--url',origin,'--with',strategy,'--objective',objective,'--language','en','--token-file','-'],'review-token');
    assert.equal(requested.code,0);
    assert.deepEqual(JSON.parse(requested.out).meta.reconcile,{origin,command:'performance review-show',review});
    const listed=await invoke(['performance','review-list','--url',origin]);
    assert.deepEqual(JSON.parse(listed.out).data,history);
    const result=await invoke(['performance','review-show','--url',origin,'--review',review]);
    assert.deepEqual(JSON.parse(result.out).data,{id:review,status:'completed'});
  });
});

test('review preview rejects duplicate and excess IDs, target changes need a revision',async()=>{
  for(const other of [run,strategy+','+strategy,Array(8).fill(strategy).join(',')]){
    const result=await invoke(['performance','review','--id',run,'--review',strategy,'--with',other,'--dry-run']);
    assert.equal(result.code,2);
    assert.equal(JSON.parse(result.err).error.field,'with');
  }
  const patch=await invoke(['settings','set','--section','nautilus','--file','-','--dry-run'],'{"targets":[]}');
  assert.equal(patch.code,2);
  assert.equal(JSON.parse(patch.err).error.field,'targetsRevision');
});

test('a fee summary can select a Shanghai date, other reviews cannot',async()=>{
  const request=['performance','review','--id',run,'--review',strategy,'--dry-run'];
  const value=await invoke([...request,'--kind','fees','--date','2026-12-11']);
  assert.deepEqual(JSON.parse(value.out).data.body,{id:strategy,reportIds:[run],kind:'fees',date:'2026-12-11'});
  for(const more of [['--kind','fees','--date','2026-02-31'],['--date','2026-12-11']]){
    const result=await invoke([...request,...more]);
    assert.equal(result.code,2);
    assert.equal(JSON.parse(result.err).error.field,'date');
  }
});

test('report imports return the server retry interval without resubmitting',async()=>{
  let attempts=0;
  await fixture((req,res)=>{
    attempts++;res.setHeader('Retry-After','10');json(res,429,{code:'BUSY'});
  },async origin=>{
    const result=await invoke(['performance','import','--report-file','-','--url',origin],JSON.stringify({id:run}));
    assert.equal(result.code,3,result.err);
    assert.equal(JSON.parse(result.err).error.retryAfterMs,10000);
    assert.equal(attempts,1);
  });
});

test('server errors retain safe field details and omit raw log output',async()=>{
  await fixture((req,res)=>json(res,400,{code:'SERVICE_TIER_UNSUPPORTED',field:'serviceTier',params:{available:['default','priority'],log:'secret-log'},raw:'sensitive'}),async origin=>{
    const result=await invoke(['studies','get','--id',run,'--url',origin]);
    assert.equal(result.code,3);
    assert.match(result.err,/default, priority/);
    assert.doesNotMatch(result.err,/secret-log|sensitive/);
    assert.equal(JSON.parse(result.err).error.field,'serviceTier');
  });
});

test('waiting covers headers, response body and sleep and keeps the original origin',async()=>{
  for(const stall of ['headers','body','sleep']){
    let n=0;
    await fixture((req,res)=>{
      if(++n===1)return json(res,200,{id:run,status:'running'});
      if(stall==='body')res.write('{"unfinished":');
    },async origin=>{
      const result=await invoke(['studies','wait','--id',run,'--url',origin,'--interval-ms',stall==='sleep'?'1000':'1','--wait-ms','300']);
      assert.equal(result.code,5,result.err);
      const error=JSON.parse(result.err).error;
      assert.equal(error.code,'WAIT_TIMEOUT');
      assert.deepEqual(error.reconcile,{origin,command:'studies get',id:run,lastStatus:'running'});
    });
  }
  await fixture((req,res)=>res.end('{"status":'),async origin=>{
    const result=await invoke(['studies','wait','--id',run,'--url',origin]);
    assert.equal(result.code,4);
    assert.equal(JSON.parse(result.err).error.code,'INVALID_RESPONSE');
  });
});

test('Blocked waits and call reconciliation use the v4 contract',async()=>{
  const blocked={status:'blocked',blockedReason:'MODEL_OUTCOME_UNKNOWN',blockedCallId:run};
  await fixture(async(req,res)=>{
    if(req.url==='/api/model-calls/'+run+'/resolve'){
      let payload='';for await(const chunk of req)payload+=chunk;
      assert.equal(req.headers.authorization,'Bearer test-key');
      assert.deepEqual(JSON.parse(payload),{action:'retry'});
      return json(res,202,{id:run});
    }
    if(req.url==='/api/model-calls')return json(res,200,{calls:[{id:run}]});
    json(res,200,blocked);
  },async origin=>{
    for(const args of [['studies','wait','--id',run],['performance','review-wait','--review',strategy]]){
      const result=await invoke([...args,'--url',origin]);
      assert.equal(result.code,3,result.err);
      const {error}=JSON.parse(result.err);
      assert.equal(error.code,blocked.blockedReason);
      assert.equal(error.callId,run);
      assert.equal(error.reconcile.lastStatus,'blocked');
    }
    const list=await invoke(['calls','list','--url',origin]);
    assert.equal(JSON.parse(list.out).data.calls[0].id,run);
    const retry=await invoke(['calls','resolve','--id',run,'--action','retry','--url',origin,'--token-file','-'],'test-key');
    assert.equal(retry.code,0,retry.err);
    assert.deepEqual(JSON.parse(retry.out).meta.reconcile,{origin,command:'calls show',id:run,auth:'strategy'});
  });
});

test('study generation reconciles an uncertain write at its original origin without retry',async t=>{
  const dir=await mkdtemp(join(tmpdir(),'alpha-cli-study-'));
  t.after(()=>rm(dir,{recursive:true,force:true}));
  const config=join(dir,'config.json');
  await writeFile(config,'{"top":1}');
  let submissions=0;
  await fixture(async(req,res)=>{
    submissions++;
    assert.equal(req.url,'/api/studies');
    assert.equal(req.headers.authorization,'Bearer test-key');
    let body='';
    for await(const chunk of req)body+=chunk;
    assert.deepEqual(JSON.parse(body),{action:'generate',id:run,brief:'Test',target:'history',execute:true,query:'liquidity',config:{top:1},parents:[strategy],feedback:[run],researchEnd:'2026-10-01'});
    res.destroy();
  },async origin=>{
    const brief=join(dir,'brief.txt');
    await writeFile(brief,'Test');
    const result=await invoke(['studies','generate','--id',run,'--brief-file',brief,'--config-file',config,
      '--target','history','--for-account','--query','liquidity','--parents',strategy,'--feedback',run,'--research-end','2026-10-01','--url',origin,'--token-file','-'],'test-key');
    assert.equal(result.code,4,result.err);
    assert.equal(submissions,1);
    assert.deepEqual(JSON.parse(result.err).error.reconcile,{origin,command:'studies get',id:run});
  });
});

test('automatic research defaults to three generations and literature search starts no study',async t=>{
  const dir=await mkdtemp(join(tmpdir(),'alpha-research-'));
  t.after(()=>rm(dir,{recursive:true,force:true}));
  const config=join(dir,'config.json');
  await writeFile(config,'{"top":1}');
  const query='small cap liquidity';
  const args=['studies','research','--id',run,'--brief-file','-','--config-file',config,'--query',query,'--target','history',...dates,'--dry-run'];
  const result=await invoke(args,'Test');
  assert.equal(result.code,0,result.err);
  assert.deepEqual(JSON.parse(result.out).data.body,{action:'research',id:run,brief:'Test',config:{top:1},query,
    target:'history',start:'2026-10-01',end:'2026-10-08',generations:3,execute:false});
  assert.equal(JSON.parse((await invoke([...args,'--generations','5'],'Test')).out).data.body.generations,5);
  assert.equal(JSON.parse((await invoke([...args,'--fixed-generations'],'Test')).out).data.body.fixedGenerations,true);
  const portfolio=join(dir,'search.json');
  const spec={objective:'net',branches:4,additionalGroups:[[1,3],[2,4]]};
  await writeFile(portfolio,JSON.stringify(spec));
  const configured=await invoke([...args,'--literature-limit','5','--search-file',portfolio],'Test');
  assert.equal(configured.code,0,configured.err);
  assert.deepEqual(JSON.parse(configured.out).data.body.search,spec);
  assert.equal(JSON.parse(configured.out).data.body.literatureLimit,5);
  const search=await invoke(['literature','search','--query',query,'--before','2026-01-01','--dry-run']);
  assert.equal(search.code,0,search.err);
  const plan=JSON.parse(search.out).data;
  assert.equal(new URL(plan.url).pathname,'/api/literature');
  assert.deepEqual(plan.body,{query,before:'2026-01-01'});
});

test('DOI lookup sends the exclusive cutoff to the literature endpoint',async()=>{
  const result=await invoke(['literature','doi','--doi','10.1234/paper','--before','2015-01-01','--dry-run']);
  const plan=JSON.parse(result.out).data;
  assert.equal(new URL(plan.url).pathname,'/api/literature');
  assert.deepEqual(plan.body,{doi:'10.1234/paper',before:'2015-01-01'});
});

test('arXiv-only lookup uses the literature API and preserves the date',async()=>{
  const result=await invoke(['literature','arxiv','--query','stock liquidity','--before','2016-12-01','--dry-run']);
  const plan=JSON.parse(result.out).data;
  assert.equal(new URL(plan.url).pathname,'/api/literature');
  assert.deepEqual(plan.body,{source:'arxiv',query:'stock liquidity',before:'2016-12-01'});
});

test('papers list reads persisted notes and linked factors without starting a search',async()=>{
  const papers=[{id:'doc',kind:'paper',title:'Liquidity',notes:{section:'Methods'},factors:[strategy]}];
  await fixture((req,res)=>{
    assert.equal(req.method,'GET');
    assert.equal(req.url,'/api/papers');
    json(res,200,{papers});
  },async origin=>{
    const result=await invoke(['papers','list','--url',origin]);
    assert.equal(result.code,0,result.err);
    assert.deepEqual(JSON.parse(result.out).data,{papers});
  });
});

test('rerun copies saved replay conditions and compares the new ID with its source',async()=>{
  const original={action:'replay',id:strategy,target:'previous',factors:[strategy],execute:true,retrospective:true,
    start:'2026-10-01',end:'2026-10-08'};
  const requests:string[]=[];
  await fixture(async(req,res)=>{
    requests.push(req.method+' '+req.url);
    if(req.method==='POST'){
      let body='';for await(const chunk of req)body+=chunk;
      assert.deepEqual(JSON.parse(body),{...original,id:run,fromReplay:strategy});
      return json(res,202,{id:run,status:'backtesting'});
    }
    json(res,200,{...original,receipt:{}});
  },async origin=>{
    for(const args of [['rerun','--from-replay'],['compare','--baseline']]){
      const result=await invoke(['studies',...args,strategy,'--id',run,'--url',origin]);
      assert.equal(result.code,0,result.err);
    }
  });
  assert.deepEqual(requests,['GET /api/studies/'+strategy,'POST /api/studies','GET /api/compare/'+strategy+'/'+run]);
});

test('target discovery keeps calendars compact until a target is selected',async()=>{
  const summary={dates:['2026-10-01','2026-10-05'],latencyNs:123};
  const targets=[{id:'history',summary},{id:'other',summary}];
  const urls:string[]=[];
  await fixture((req,res)=>{urls.push(req.url!);json(res,200,{targets});},async origin=>{
    const args=['strategies','targets','--url',origin];
    const list=await invoke(args);
    assert.deepEqual(JSON.parse(list.out).data.targets[0].summary,{sessions:2,first:'2026-10-01',last:'2026-10-05',latencyNs:123});
    const detail=await invoke([...args,'--target','history']);
    assert.deepEqual(JSON.parse(detail.out).data.targets,[targets[0]]);
    assert.deepEqual(urls,['/api/strategy-targets','/api/strategy-targets?target=history']);
  });
});

test('version alias, group help and offline validation respect output mode',async()=>{
  assert.deepEqual(await invoke(['version']),await invoke(['--version']));
  assert.match((await invoke(['studies','--help','--format','text'])).out,/studies replay/);
  const result=await invoke(['studies','replay','--id',run,'--factors',strategy+','+strategy,'--target','native',...dates,'--dry-run']);
  assert.equal(result.code,2);
  assert.equal(JSON.parse(result.err).error.field,'factors');
  await fixture((req,res)=>json(res,200,{studies:[{id:run,status:'blocked'}]}),async url=>{
    assert.match((await invoke(['studies','list','--url',url,'--format=text'])).out,/blocked/);
  });
});
