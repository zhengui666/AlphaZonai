import {test} from 'node:test';
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {createServer,type IncomingMessage,type ServerResponse} from 'node:http';
import {mkdir,mkdtemp,readFile,rm,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {Store} from '../src/store.ts';
import {runAdmission} from '../src/research-context.ts';
import {runConfiguration} from '../src/run-api.ts';
import {createRun} from '../src/run-state.ts';
import {settingsStore} from '../src/settings.ts';

const cli=fileURLToPath(new URL('../cli/alphazonai.mjs',import.meta.url));
const run='10000000-0000-4000-8000-000000000001';
const strategy='20000000-0000-4000-8000-000000000002';
const limits=['--max-candidates','24','--max-model-calls','80'];
const budget={maxCandidates:24,maxModelCalls:80,generations:3,webResearch:false,localFactorSearch:false};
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
  const retrospective=await invoke([...args,'--retrospective']);
  assert.equal(JSON.parse(retrospective.out).data.body.retrospective,true);
  assert.match((await invoke(['studies','generate','--retrospective'])).err,/Unknown option --retrospective/);
  await fixture((req,res)=>json(res,200,{id:run,status:'ready'}),async origin=>{
    const result=await invoke(['studies','wait','--id',run,'--url',origin]);
    assert.equal(result.code,0,result.err);
    assert.equal(JSON.parse(result.out).data.status,'ready');
  });
});

test('CLI discovers commands and previews exact payload without credentials or network',async()=>{
  const s=await invoke(['schema','runs','start']);
  assert.equal(s.code,0);assert.equal(s.err,'');
  assert.equal(JSON.parse(s.out).contract,3);
  const options=JSON.parse(s.out).data.options;
  assert.equal(options['direction-file'].type,'file');
  assert.equal(options['fixed-return-control-lag'].type,'integer');
  assert.ok(!Object.hasOwn(options,'walk-forward-folds'));
  const p=await invoke(['runs','start',...limits,'--id',run,...dates,'--horizon','7','--direction-file','-','--dry-run'],
    '动量与反转\n',{ALPHAZONAI_URL:'https://unused.invalid',ALPHA_AGENT_TOKEN:'never-print-this'});
  assert.equal(p.code,0);assert.equal(p.err,'');
  assert.ok(!p.out.includes('never-print-this'));
  assert.deepEqual(JSON.parse(p.out).data,{method:'POST',url:'http://127.0.0.1:8787/api/runs',
    body:{...budget,id:run,preset:'minute',start:'2026-10-01',end:'2026-10-08',horizon:7,seed:42,direction:'动量与反转'},auth:'agent'});
  const bad=await invoke(['runs','start',...limits,'--id',run,...dates,'--walk-forward-folds','3','--dry-run']);
  assert.equal(bad.code,2);assert.equal(bad.out,'');assert.equal(JSON.parse(bad.err).error.code,'USAGE');
  assert.match(JSON.parse(bad.err).error.message,/Unknown option --walk-forward-folds/);
});

test('research submits the same native query and timestamp precision shown in the preview',async t=>{
  const dir=await mkdtemp(join(tmpdir(),'az-query-'));
  t.after(()=>rm(dir,{recursive:true,force:true}));
  const data={data_cls:'nautilus_trader.model.data:TradeTick',identifiers:['EUR/USD.SIM']};
  const file=join(dir,'query.json');
  await writeFile(file,JSON.stringify(data));
  const start='2026-10-01T10:00:00.123456789+09:00',end='2026-10-01T02:00:00Z';
  const args=['runs','start',...limits,'--id',run,'--start',start,'--end',end,'--instrument-field','instrument_id','--evaluation-mode','cross_sectional','--decision-interval-seconds','5','--max-quote-age-seconds','2','--benchmark-comparisons','all','--fixed-return-control-lag','3'];
  const expected={...budget,id:run,preset:'minute',start,end,horizon:5,seed:42,data,instrumentField:'instrument_id',evaluationMode:'cross_sectional',decisionIntervalSeconds:5,maxQuoteAgeSeconds:2,benchmarkComparisons:'all',fixedReturnControlLag:3};
  const preview=await invoke([...args,'--data-file','-','--dry-run'],JSON.stringify(data));
  assert.equal(preview.code,0,preview.err);
  assert.deepEqual(JSON.parse(preview.out).data.body,expected);
  const nanos='{"start":1790816400000000001,"end":1790816400000000002}';
  const precise=await invoke([...args,'--data-file','-','--dry-run'],nanos);
  assert.equal(precise.code,0,precise.err);
  assert.ok(precise.out.includes(nanos));
  await fixture(async(req,res)=>{
    let body='';for await(const chunk of req)body+=chunk;
    assert.deepEqual(JSON.parse(body),expected);
    json(res,202,{id:run});
  },async origin=>{
    const submitted=await invoke([...args,'--url',origin,'--data-file',file]);
    assert.equal(submitted.code,0,submitted.err);
  });
  for(const input of ['[3]','1','{broken']){
    const invalid=await invoke([...args,'--data-file','-','--dry-run'],input);
    assert.equal(invalid.code,2);
    assert.match(JSON.parse(invalid.err).error.message,/--data-file/);
  }
  const conflict=await invoke([...args,'--direction-file','-','--data-file','-','--dry-run'],'{}');
  assert.equal(conflict.code,2);
  assert.match(JSON.parse(conflict.err).error.message,/stdin/);
});

test('fixed trailing-return control is opt-in and validates inclusive observation-lag bounds',async()=>{
  const args=['runs','start',...limits,'--id',run,...dates,'--dry-run','--fixed-return-control-lag'];
  for(const value of ['2','256']){
    const result=await invoke([...args,value]);
    assert.equal(result.code,0,result.err);
    assert.equal(JSON.parse(result.out).data.body.fixedReturnControlLag,Number(value));
  }
  for(const value of ['0','1','257','2.5','2e1','9007199254740992']){
    const result=await invoke([...args,value]);
    assert.equal(result.code,2);
    assert.equal(result.out,'');
    assert.match(JSON.parse(result.err).error.message,/--fixed-return-control-lag/);
  }
});

test('CLI searches, opens and submits exact factor revision IDs',async()=>{
  const parents=[`local:${run}:0.1@2`,'public:alpha:version'];
  await fixture((req,res)=>{
    const url=new URL(req.url!,'http://localhost');
    if(url.pathname==='/api/factor-library'){
      assert.deepEqual(Object.fromEntries(url.searchParams),{q:'a+b',origin:'local',validation:'eligible',offset:'0'});
      return json(res,200,{entries:[],total:0});
    }
    assert.equal(decodeURIComponent(url.pathname),'/api/factor-library/'+parents[0]);
    json(res,200,{id:parents[0]});
  },async origin=>{
    const list=await invoke(['factors','list','--url',origin,'--q','a+b','--origin','local','--validation','eligible','--offset','0']);
    assert.equal(list.code,0,list.err);
    const detail=await invoke(['factors','show','--url',origin,'--revision',parents[0]]);
    assert.equal(JSON.parse(detail.out).data.id,parents[0]);
  });
  const args=['runs','start',...limits,'--id',run,...dates,'--dry-run','--parent-revisions'];
  const preview=await invoke([...args,JSON.stringify(parents)]);
  assert.deepEqual(JSON.parse(preview.out).data.body.parentRevisionIds,parents);
  const evaluate=['factors','evaluate','--revision','public:subject','--id',strategy,...dates,'--dry-run','--reference-revisions'];
  const refs=await invoke([...evaluate,JSON.stringify([...parents,parents[0]])]);
  assert.deepEqual(JSON.parse(refs.out).data.body.referenceIds,parents);
  const self=await invoke([...evaluate,'["public:subject"]']);
  assert.equal(JSON.parse(self.err).error.reason,'SELF_REFERENCE');
  for(const value of ['invalid','"one"','[42]','[""]',JSON.stringify(Array(33).fill(parents[0]))]){
    assert.equal((await invoke([...args,value])).code,2);
    assert.equal((await invoke([...evaluate,value])).code,2);
  }
});

test('CLI reads settings and submits each section without printing secret input values',async()=>{
  const secret='test-credential-value';
  const updates={
    model:{action:'connect-api-key',key:secret},nautilus:{targets:[],targetsRevision:0,strategyToken:secret},
    review:{enabled:false,time:'09:30',language:'en',objective:'Review fees'},
    data:{catalog:'/data/bars',factorSources:{local:['/data/factors.json'],public:[]},agentToken:secret,accessTeam:'my-team',accessAud:'a'.repeat(64)},
  };
  const schema=await invoke(['schema','settings','set']);
  const {fields,researchProfiles}=JSON.parse(schema.out).data;
  assert.deepEqual(Object.keys(fields),Object.keys(updates));
  assert.deepEqual(researchProfiles,['lead','research','coder','reviewer']);
  const defaults={connection:'api-key',model:'gpt-6.2-sol',effort:'low',serviceTier:'default'};
  const coder={...defaults,effort:'high',serviceTier:'priority'};
  const view={writable:true,model:{defaults,profiles:{coder}},nautilus:{strategyTokenConfigured:true},review:updates.review,data:{agentTokenConfigured:true}};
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
    for(const profile of ['lead','coder']){
      const readProfile=await invoke(['settings','get','--url',origin,'--profile',profile]);
      assert.deepEqual(JSON.parse(readProfile.out).data,{profile,inherited:profile==='lead',choice:profile==='lead'?defaults:coder});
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

test('CLI preserves the write ID and distinguishes acceptance from a finished run',async()=>{
  const seen:any[]=[];
  await fixture(async(req,res)=>{
    if(req.method==='POST'){
      let body='';for await(const s of req)body+=s;
      seen.push({body:JSON.parse(body),auth:req.headers.authorization,origin:req.headers.origin});
      json(res,202,{id:run});
    }else json(res,200,{id:run,status:'completed'});
  },async origin=>{
    const args=['runs','start',...limits,'--url',origin,'--id',run,...dates,'--direction','Compare rank signals','--token-file','-'];
    const a=await invoke(args,'agent-fixture\n');
    const b=await invoke(args,'agent-fixture\n');
    assert.equal(a.code,0);assert.equal(b.code,0);
    assert.deepEqual(seen[0],seen[1]);assert.equal(seen[0].auth,'Bearer agent-fixture');
    assert.equal(seen[0].origin,undefined);
    assert.equal(JSON.parse(a.out).meta.accepted,true);
    assert.equal(JSON.parse(a.out).meta.reconcile.id,run);
    const w=await invoke(['runs','wait','--url',origin,'--id',run,'--wait-ms','30000']);
    assert.equal(JSON.parse(w.out).data.status,'completed');
  });
});

test('CLI uses the independent strategy token and exposes delivery receipt',async()=>{
  const build=await invoke(['strategies','build','--id',run,'--strategy',strategy,'--target','receiver',...dates,
    '--evaluation-mode','time_series','--signal-kind','binary','--dry-run']);
  assert.deepEqual(JSON.parse(build.out).data.body,{id:strategy,target:'receiver',start:'2026-10-01',end:'2026-10-08',
    action:'build',evaluationMode:'time_series',signalKind:'binary'});
  await fixture(async(req,res)=>{
    if(req.method==='POST'){
      let s='';for await(const chunk of req)s+=chunk;
      assert.equal(req.headers.authorization,'Bearer strategy-fixture');
      assert.deepEqual(JSON.parse(s),{action:'push',id:strategy,target:'receiver'});
      json(res,202,{id:strategy});
    }else{
      const url=new URL(req.url!,'http://localhost');
      assert.equal(url.searchParams.get('strategy'),strategy);
      if(url.searchParams.get('view')==='status'){
        assert.equal(url.searchParams.get('target'),'receiver');
        return json(res,200,{strategies:{[strategy]:{status:'validated',deployments:{receiver:{status:'staged'}}}}});
      }
      assert.equal(url.searchParams.get('view'),'strategy');
      json(res,200,{status:'validated',deployments:{receiver:{status:'staged',receipt:{status:'staged',activated:false,instance:'receiver'}}}});
    }
  },async origin=>{
    const args=['--url',origin,'--id',run,'--strategy',strategy,'--target','receiver'];
    const accepted=await invoke(['strategies','push',...args,'--token-file','-'],'strategy-fixture');
    assert.equal(accepted.code,0);assert.equal(JSON.parse(accepted.out).meta.accepted,true);
    const staged=await invoke(['strategies','wait',...args]);
    assert.equal(staged.code,0);assert.equal(JSON.parse(staged.out).data.receipt.activated,false);
  });
});

test('CLI reports uncertain writes without automatically resending',async()=>{
  let count=0;
  await fixture((req,res)=>{count++;res.destroy();},async origin=>{
    const v=await invoke(['runs','start',...limits,'--url',origin,'--id',run,...dates]);
    assert.equal(v.code,4);assert.equal(v.out,'');assert.equal(count,1);
    const error=JSON.parse(v.err).error;
    assert.equal(error.outcome,'unknown');
    assert.deepEqual(error.reconcile,{origin,command:'runs get',id:run});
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

test('CLI export creates a raw artifact and never overwrites an existing file',async()=>{
  const directory=await mkdtemp(join(tmpdir(),'alpha-cli-test-'));
  try{
    const path=join(directory,'factors.json');
    await fixture((req,res)=>json(res,200,{factors:[]}),async origin=>{
      const args=['runs','export','--url',origin,'--id',run,'--output',path];
      const out=await invoke(args);
      assert.equal(out.code,0);
      assert.deepEqual(JSON.parse(await readFile(path,'utf8')),{factors:[]});
      const second=await invoke(args);
      assert.equal(second.code,2);assert.equal(JSON.parse(second.err).error.code,'OUTPUT_EXISTS');
    });
  }finally{await rm(directory,{recursive:true,force:true});}
});

test('CLI previews a live run concurrency update and rejects invalid concurrency',async()=>{
  const args=['runs','parallel','--id',run,'--parallel'];
  const preview=await invoke([...args,'8','--dry-run']);
  assert.equal(preview.code,0,preview.err);
  assert.deepEqual(JSON.parse(preview.out).data,{method:'POST',url:'http://127.0.0.1:8787/api/runs/'+run+'/actions',
    body:{action:'parallel',parallel:8},auth:'agent'});
  assert.equal((await invoke([...args,'0','--dry-run'])).code,2);
  const defaults=await invoke([...args.slice(0,-1),'--dry-run']);
  assert.equal(defaults.code,0,defaults.err);
  assert.deepEqual(JSON.parse(defaults.out).data.body,{action:'parallel'});
});

test('budget and scope are explicit and no preview silently drops incompatible flags',async()=>{
  const args=['runs','start','--id',run,...dates,'--dry-run'];
  const schema=JSON.parse((await invoke(['schema','runs','start'])).out).data.options;
  assert.ok(!Object.hasOwn(schema,'seed-only'));
  assert.ok(schema['max-candidates'].required&&schema['max-model-calls'].required);
  assert.equal(schema.generations.min,1);
  for(const more of [[],limits.slice(0,2),[...limits,'--generations','0'],[...limits,'--seed-only'],
    [...limits,'--evaluation-mode','cross_sectional','--target-field','close'],
    [...limits,'--evaluation-mode','cross_sectional','--max-label-age-seconds','0'],
    [...limits,'--warmup-seconds','60'],
    [...limits,'--evaluation-mode','time_series','--warmup-seconds','60','--decision-interval-seconds','30'],
    [...limits,'--evaluation-mode','time_series','--max-quote-age-seconds','0']]){
    assert.equal((await invoke([...args,...more])).code,2);
  }
  const warm=await invoke([...args,...limits,'--evaluation-mode','time_series','--warmup-seconds','3600']);
  assert.equal(JSON.parse(warm.out).data.body.warmupSeconds,3600);
  const panel=await invoke([...args,...limits,'--evaluation-mode','cross_sectional','--warmup-seconds','60','--max-quote-age-seconds','1']);
  assert.equal(JSON.parse(panel.out).data.body.warmupSeconds,60);
  const joint=await invoke([...args,...limits,'--evaluation-mode','time_series','--decision-interval-seconds','300','--max-quote-age-seconds','60']);
  assert.deepEqual(JSON.parse(joint.out).data.body,{...budget,id:run,preset:'minute',start:'2026-10-01',end:'2026-10-08',
    horizon:5,seed:42,evaluationMode:'time_series',decisionIntervalSeconds:300,maxQuoteAgeSeconds:60,webResearch:false,localFactorSearch:false});
  const value=await invoke([...args,...limits,'--web-research','--local-factor-search','--max-label-age-seconds','0','--service-tier','auto']);
  assert.deepEqual(JSON.parse(value.out).data.body,{...budget,id:run,preset:'minute',start:'2026-10-01',end:'2026-10-08',
    horizon:5,seed:42,serviceTier:null,maxLabelAgeSeconds:0,webResearch:true,localFactorSearch:true});
});

test('quote panels can request a paid spread on runs and fixed revisions',async()=>{
  const args=['--id',run,...dates,'--dry-run','--target-field','quote.ask_to_bid'];
  const start=['runs','start',...limits,...args],panel=[...start,'--evaluation-mode','cross_sectional'];
  const fixed=['factors','evaluate','--revision','rev-42',...args];
  for(const command of [panel,fixed]){
    const result=await invoke([...command,'--max-quote-age-seconds','2']);
    assert.equal(result.code,0,result.err);
    assert.equal(JSON.parse(result.out).data.body.targetField,'quote.ask_to_bid');
  }
  for(const command of [start,[...start,'--evaluation-mode','time_series'],[...panel,'--max-label-age-seconds','1'],
    [...fixed,'--label-clock-file','-','--max-label-age-seconds','0'],['events','stats',...args,'--drop-threshold','0.01']])
    assert.equal((await invoke(command,'["1","2"]')).code,2);
});

test('the label clock file carries exact nanosecond strings on native runs and factor evaluations',async()=>{
  const clock=['1790816400000000001','1790816400000000002'],input=JSON.stringify(clock);
  const args=['--id',run,...dates,'--dry-run','--label-clock-file','-','--max-label-age-seconds','0'];
  const start=['runs','start',...limits,...args],factor=['factors','evaluate','--revision','rev-42',...args];
  const panel=[...start,'--evaluation-mode','cross_sectional'];
  for(const command of [[...start,'--evaluation-mode','time_series','--warmup-seconds','60'],factor,
    [...panel,'--target-field','bar.open_to_close','--warmup-seconds','60'],[...factor,'--target-field','close']]){
    const result=await invoke(command,input);
    assert.equal(result.code,0,result.err);
    assert.deepEqual(JSON.parse(result.out).data.body.labelClockNs,clock);
  }
  for(const bad of ['[1,2]','["1","1"]','["2","1"]','not JSON'])
    assert.equal((await invoke(factor,bad)).code,2);
  for(const command of [start,panel,[...panel,'--target-field','open'],[...panel,'--target-field','close','--decision-interval-seconds','60'],
    factor.slice(0,-2),[...factor,'--max-quote-age-seconds','60'],
    ['events','stats',...args,'--drop-threshold','0.01']])
    assert.equal((await invoke(command,input)).code,2);
});

test('decision rosters preserve exact eligibility intervals and optional scheduled Bar decision times',async t=>{
  const dir=await mkdtemp(join(tmpdir(),'alphazonai-roster-'));
  t.after(()=>rm(dir,{recursive:true,force:true}));
  const file=join(dir,'clock.json'),clock=['1790816400000000001','1790816400000000004'];
  await writeFile(file,JSON.stringify(clock));
  const roster={instruments:{'ABC.SIP':[clock]}};
  const shifted={...roster,decisionClockNs:['1790816400000000002',clock[1]],
    quoteAudit:{maxAgeSeconds:30,windowsNs:[['1790816400000000002','1790816400000000003']]}};
  const args=['--id',run,...dates,'--dry-run','--decision-roster-file','-'];
  const start=['runs','start',...limits,...args],panel=[...start,'--evaluation-mode','cross_sectional'];
  const factor=['factors','evaluate','--revision','rev-42',...args];
  const quote=await invoke(panel,JSON.stringify(roster));
  assert.equal(quote.code,0,quote.err);
  assert.deepEqual(JSON.parse(quote.out).data.body.decisionRoster,roster);
  const bar=await invoke([...factor,'--label-clock-file',file,'--max-label-age-seconds','0','--target-field','close'],JSON.stringify(shifted));
  assert.equal(bar.code,0,bar.err);
  assert.deepEqual(JSON.parse(bar.out).data.body.decisionRoster,shifted);
  for(const command of [start,[...start,'--evaluation-mode','time_series'],['events','stats',...args,'--drop-threshold','0.01']])
    assert.equal((await invoke(command,JSON.stringify(roster))).code,2);
  for(const bad of ['[]','invalid',JSON.stringify(shifted)])assert.equal((await invoke(panel,bad)).code,2);
});

test('measurements and events have separate inputs and share the read command',async()=>{
  const args=['--id',run,...dates,'--max-label-age-seconds','30'];
  const factor=await invoke(['factors','evaluate',...args,'--revision','rev-42','--direction-from',strategy,'--warmup-seconds','600','--dry-run']);
  assert.deepEqual(JSON.parse(factor.out).data.body,{id:run,start:'2026-10-01',end:'2026-10-08',kind:'factor',revisionId:'rev-42',
    horizon:5,directionFrom:strategy,maxLabelAgeSeconds:30,warmupSeconds:600});
  await fixture(async(req,res)=>{
    if(req.method==='POST'){
      assert.equal(req.url,'/api/evaluations');
      let s='';for await(const chunk of req)s+=chunk;
      assert.deepEqual(JSON.parse(s),{id:run,kind:'event',dropThreshold:0.02,cooldown:true,start:'2026-10-01',
        end:'2026-10-08',horizon:5,maxLabelAgeSeconds:30});
      return json(res,202,{id:run});
    }
    assert.equal(req.url,'/api/evaluations/'+run);
    json(res,200,{id:run,status:'completed',result:{hits:5,up:0}});
  },async origin=>{
    const reply=await invoke(['events','stats',...args,'--url',origin,'--drop-threshold','0.02','--cooldown']);
    assert.deepEqual(JSON.parse(reply.out).meta.reconcile,{origin,command:'evaluations show',id:run});
    const read=await invoke(['evaluations','wait','--id',run,'--url',origin]);
    assert.equal(JSON.parse(read.out).data.result.up,0);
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
    const result=await invoke(['runs','start',...limits,'--id',run,...dates,'--url',origin]);
    assert.equal(result.code,3);
    assert.match(result.err,/default, priority/);
    assert.doesNotMatch(result.err,/secret-log|sensitive/);
    assert.equal(JSON.parse(result.err).error.field,'serviceTier');
  });
});

test('poll light status until paused, then fetch the full record exactly once',async()=>{
  const urls:string[]=[];
  await fixture((req,res)=>{
    urls.push(req.url!);
    return json(res,200,{id:run,status:urls.length===1?'running':'paused',...(req.url!.includes('?')?{}:{details:'final'})});
  },async origin=>{
    const result=await invoke(['runs','wait','--url',origin,'--id',run,'--interval-ms','1']);
    assert.equal(JSON.parse(result.out).data.details,'final');
  });
  assert.deepEqual(urls,['/api/runs/'+run+'?view=status','/api/runs/'+run+'?view=status','/api/runs/'+run]);
  const resume=await invoke(['runs','resume','--id',run,'--pause-seq','2','--dry-run']);
  assert.deepEqual(JSON.parse(resume.out).data.body,{action:'resume',pauseSeq:2});
});

test('wait reports failed operations and uncertain staging without another request or a timeout',async()=>{
  let requests=0;
  await fixture((req,res)=>{
    requests++;
    if(req.url?.includes('/evaluations/'))return json(res,200,{status:'failed',error:'private log text'});
    if(req.url?.includes('strategy='))return json(res,200,
      {strategies:{[strategy]:{status:'validated',deployments:{receiver:{status:'unknown'}}}}});
    json(res,200,{id:run,status:'failed',error:'TASK_ORPHANED'});
  },async origin=>{
    for(const [name,code,lastStatus] of [['runs','TASK_ORPHANED','failed'],['evaluations','OPERATION_FAILED','failed'],['strategies','STRATEGY_STAGE_UNKNOWN','unknown']]){
      const flags=name==='strategies'?['--strategy',strategy,'--target','receiver']:[];
      const result=await invoke([name,'wait','--id',run,'--url',origin,...flags]);
      assert.equal(result.code,3,result.err);
      assert.equal(result.out,'');
      assert.doesNotMatch(result.err,/private log text/);
      const error=JSON.parse(result.err).error;
      assert.equal(error.code,code);
      assert.equal(error.lastStatus,lastStatus);
      assert.equal(error.reconcile.id,run);
      assert.equal(error.reconcile.origin,origin);
    }
  });
  assert.equal(requests,3);
});

test('waiting covers headers, response body and sleep and keeps the original origin',async()=>{
  for(const stall of ['headers','body','sleep']){
    let n=0;
    await fixture((req,res)=>{
      if(++n===1)return json(res,200,{id:run,status:'running'});
      if(stall==='body')res.write('{"unfinished":');
    },async origin=>{
      const result=await invoke(['runs','wait','--id',run,'--url',origin,'--interval-ms',stall==='sleep'?'1000':'1','--wait-ms','300']);
      assert.equal(result.code,5,result.err);
      const error=JSON.parse(result.err).error;
      assert.equal(error.code,'WAIT_TIMEOUT');
      assert.deepEqual(error.reconcile,{origin,command:'runs get',id:run,lastStatus:'running'});
    });
  }
  await fixture((req,res)=>res.end('{"status":'),async origin=>{
    const result=await invoke(['runs','wait','--id',run,'--url',origin]);
    assert.equal(result.code,4);
    assert.equal(JSON.parse(result.err).error.code,'INVALID_RESPONSE');
  });
});

test('an uncertain write can only be reconciled at the service it was sent to',async()=>{
  await fixture((req,res)=>json(res,200,{status:'completed'}),async wrong=>{
    await fixture((req,res)=>req.method==='POST'?res.destroy():json(res,200,{status:'running'}),async origin=>{
      const write=await invoke(['runs','start',...limits,'--id',run,...dates,'--url',origin,'--token-file','-'],'do-not-copy');
      const lookup=JSON.parse(write.err).error.reconcile;
      assert.notEqual(lookup.origin,wrong);
      assert.ok(!write.err.includes('do-not-copy'));
      const result=await invoke([...lookup.command.split(' '),'--url',lookup.origin,'--id',lookup.id]);
      assert.equal(JSON.parse(result.out).data.status,'running');
    });
  });
});

test('native service remains available without Codex credentials and rejects model work',async t=>{
  const cwd=await mkdtemp(join(tmpdir(),'az-admission-api-'));
  t.after(()=>rm(cwd,{recursive:true,force:true}));
  let port=0;
  await fixture((_req,res)=>res.end(),async origin=>{port=Number(new URL(origin).port);});
  const state=join(cwd,'state');
  await mkdir(state);
  await writeFile(join(state,'settings.json'),JSON.stringify({
    model:{},
    review:{enabled:false,time:'08:00',language:'en',objective:''},
    nautilus:{python:'/bin/false',targets:[],targetsRevision:0,strategyToken:''},
    data:{catalog:join(cwd,'absent'),stateDir:state,host:'127.0.0.1',port,agentToken:''}
  }));
  const prior={id:run,preset:'minute',start:'2024-10-01',end:'2024-10-08',maxCandidates:1,maxModelCalls:3,
    connection:'api-key',model:'example',effort:'low'};
  const admission=runAdmission(prior);
  const {catalog,...record}=runConfiguration(admission,{...await settingsStore(state).read(),model:{references:{'api-key':'offline'}}},[{
    connection:'api-key',id:'example',name:'Example',efforts:['low'],defaultEffort:'low',serviceTiers:[],defaultServiceTier:null,
  }]);
  const store=new Store(join(state,'alpha.sqlite'));
  try{
    await store.commit(tx=>createRun(tx,{...record,admission,task:'finished',status:'completed',created:new Date().toISOString(),
      limit:1,current:0,generations:[],modelSubmissions:0,candidateSubmissions:0}));
  }finally{await store.close();}
  const proc=spawn(process.execPath,[fileURLToPath(new URL('../src/server.ts',import.meta.url))],{
    cwd,stdio:['ignore','ignore','pipe'],env:{PATH:process.env.PATH,HOME:cwd}
  });
  let stderr='';
  proc.stderr.setEncoding('utf8').on('data',s=>{stderr+=s;});
  const closed=new Promise<void>(resolve=>proc.once('close',()=>resolve()));
  const base='http://127.0.0.1:'+port;
  try{
    await t.waitFor(async()=>{
      assert.equal(proc.exitCode,null,stderr);
      const response=await fetch(base+'/api/models');
      assert.equal(response.status,200);
      assert.deepEqual((await response.json()).models,[]);
    },{timeout:10000});
    const post=(raw:unknown)=>fetch(base+'/api/runs',{method:'POST',
      headers:{'content-type':'application/json'},body:JSON.stringify(raw)});
    const response=await post({...prior,id:strategy});
    assert.equal(response.status,400);
    assert.equal((await response.json()).code,'MODEL_CREDENTIAL');
    assert.equal((await post({...prior,seed:42,horizon:5,generations:3,decisionIntervalSeconds:60})).status,202);
    const conflict=await post({...prior,maxCandidates:2});
    assert.equal(conflict.status,409);
    assert.equal((await conflict.json()).code,'RUN_ID_CONFLICT');
    const invalid=await post({...prior,horizon:'5'});
    assert.equal(invalid.status,400);
    assert.equal((await invalid.json()).field,'horizon');
    const report=await (await fetch(base+'/api/runs/'+run)).json();
    assert.equal(report.input.rules.maxCandidates,1);
    assert.equal(report.runtime.engine,'codex');
    const status=await (await fetch(base+'/api/runs/'+run+'?view=status')).json();
    assert.equal(status.id,run);
    assert.ok(!('input' in status||'generations' in status));
    const exported=await (await fetch(base+'/api/runs/'+run+'/export')).json();
    assert.equal(exported.schemaVersion,6);
    const runtime=await invoke(['runtime','--url',base]);
    assert.equal(JSON.parse(runtime.out).data.version,report.runtime.version);
    const calls=await invoke(['calls','list','--run',run,'--url',base]);
    assert.deepEqual(JSON.parse(calls.out).data.calls,[]);
    const bounds='"start":1790816400000000001,"end":1790816400000000002';
    const batch=await invoke(['evaluations','batch','--url',base,'--file','-'],
      `{"items":[{"kind":"event","id":"${strategy}","dropThreshold":0.02,${bounds},"data":{${bounds}}}]}`);
    assert.equal(batch.code,0,batch.err);
    const {scope}=await (await fetch(base+'/api/evaluations/'+strategy)).json();
    for(const query of [scope,scope.data]){
      assert.equal(query.start,'1790816400000000001');
      assert.equal(query.end,'1790816400000000002');
    }
    const replaceTargets=()=>fetch(base+'/api/settings/nautilus',{method:'POST',
      headers:{'content-type':'application/json'},body:JSON.stringify({targets:[],targetsRevision:0})});
    const [ok,stale]=(await Promise.all([replaceTargets(),replaceTargets()])).sort((a,b)=>a.status-b.status);
    assert.equal(ok.status,200);
    assert.equal((await ok.json()).nautilus.targetsRevision,1);
    assert.equal(stale.status,409);
    assert.equal((await stale.json()).code,'TARGETS_CHANGED');
  }finally{
    proc.kill('SIGKILL');await closed;
  }
});

test('Codex choices, blocked waits and call reconciliation use the v3 contract',async()=>{
  const plan=await invoke(['runs','start',...limits,'--id',run,...dates,'--connection','chatgpt','--model','future','--effort','high','--service-tier','new-tier','--dry-run']);
  assert.equal(plan.code,0,plan.err);
  const {connection,model,effort,serviceTier}=JSON.parse(plan.out).data.body;
  assert.deepEqual({connection,model,effort,serviceTier},{connection:'chatgpt',model:'future',effort:'high',serviceTier:'new-tier'});
  const blocked={status:'blocked',blockedReason:'MODEL_OUTCOME_UNKNOWN',blockedCallId:run};
  await fixture(async(req,res)=>{
    if(req.url==='/api/model-calls/'+run+'/resolve'){
      let payload='';for await(const chunk of req)payload+=chunk;
      assert.equal(req.headers.authorization,'Bearer test-key');
      assert.deepEqual(JSON.parse(payload),{action:'retry'});
      return json(res,202,{id:run});
    }
    if(req.url==='/api/model-calls?run='+run)return json(res,200,{calls:[{id:run}]});
    json(res,200,{...blocked,strategies:{[strategy]:blocked}});
  },async origin=>{
    for(const args of [['runs','wait','--id',run],['strategies','wait','--id',run,'--strategy',strategy],['performance','review-wait','--review',strategy]]){
      const result=await invoke([...args,'--url',origin]);
      assert.equal(result.code,3,result.err);
      const {error}=JSON.parse(result.err);
      assert.equal(error.code,blocked.blockedReason);
      assert.equal(error.callId,run);
      assert.equal(error.reconcile.lastStatus,'blocked');
    }
    const list=await invoke(['calls','list','--run',run,'--url',origin]);
    assert.equal(JSON.parse(list.out).data.calls[0].id,run);
    const retry=await invoke(['calls','resolve','--id',run,'--action','retry','--url',origin,'--auth','strategy','--token-file','-'],'test-key');
    assert.equal(retry.code,0,retry.err);
    assert.deepEqual(JSON.parse(retry.out).meta.reconcile,{origin,command:'calls show',id:run,auth:'strategy'});
  });
});
