import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {exportJWK,generateKeyPair,SignJWT} from 'jose';
import {applySettings,cloudflareSettingsAccess,localSettingsRequest,settingsStore} from '../src/settings.ts';

test('section edits persist together and a rejected edit leaves the saved values intact',async t=>{
  const dir=await mkdtemp(join(tmpdir(),'az-settings-'));
  t.after(()=>rm(dir,{recursive:true,force:true}));
  const store=settingsStore(dir);
  const save=(section:string,patch:unknown)=>store.edit(s=>applySettings(s,section,patch));
  const dataDir=join(dir,'research');
  await Promise.all([
    save('data',{stateDir:dataDir,agentToken:'research-token'}),
    save('review',{time:'23:30',enabled:false}),
    save('nautilus',{python:'/usr/bin/python3',strategyToken:'delivery-token'}),
  ]);
  await assert.rejects(save('review',{time:'24:00',enabled:true}),/BAD_REQUEST/);
  await assert.rejects(save('data',{port:0}),/BAD_REQUEST/);
  await assert.rejects(save('data',{accessTeam:'outside.example/path'}),/BAD_REQUEST/);
  await assert.rejects(save('data',{accessAud:'wrong application tag'}),/BAD_REQUEST/);
  await assert.rejects(save('nautilus',{strategyToken:'',targetsRevision:0,targets:[{}]}),/STRATEGY_TARGET_CONFIG/);
  await save('data',{catalog:join(dir,'catalog')});
  const saved=await settingsStore(dir).read();
  assert.equal(saved.data.stateDir,dataDir);
  assert.equal(saved.data.agentToken,'research-token');
  assert.deepEqual(saved.review,{enabled:false,time:'23:30',language:'zh-CN',objective:''});
  assert.deepEqual(saved.nautilus,{python:'/usr/bin/python3',targets:[],targetsRevision:0,strategyToken:'delivery-token'});
  await save('data',{agentToken:''});
  assert.equal((await store.read()).data.agentToken,'');

  await save('data',{catalog:'research-catalog'});
  assert.equal((await store.read()).data.catalog,resolve('research-catalog'));
  const catalog='s3://market-data/venue/catalog';
  await save('data',{catalog});
  await save('data',{port:8686});
  assert.equal((await settingsStore(dir).read()).data.catalog,catalog);
});

test('cash audit target setting survives target changes and can be turned off',async t=>{
  const dir=await mkdtemp(join(tmpdir(),'az-cash-audit-settings-'));
  t.after(()=>rm(dir,{recursive:true,force:true}));
  const store=settingsStore(dir);
  const target={id:'history',label:'History',kind:'local',profile:'/history.json',
    roles:['backtest','deploy'],requireCashAudit:true,requireSessionAudit:true};
  const save=(next:typeof target)=>store.edit(s=>applySettings(s,'nautilus',{targets:[next],targetsRevision:s.nautilus.targetsRevision}));
  await save(target);
  assert.equal((await settingsStore(dir).read()).nautilus.targets[0].requireCashAudit,true);
  await save({...target,label:'Renamed'});
  assert.equal((await settingsStore(dir).read()).nautilus.targets[0].requireSessionAudit,true);
  assert.equal((await settingsStore(dir).read()).nautilus.targets[0].requireCashAudit,true);
  await save({...target,requireCashAudit:false,requireSessionAudit:false});
  assert.equal((await settingsStore(dir).read()).nautilus.targets[0].requireSessionAudit,false);
  assert.equal((await settingsStore(dir).read()).nautilus.targets[0].requireCashAudit,false);
});

test('settings require a local host name and a connection from the host',()=>{
  const socket={localAddress:'172.17.0.2',remoteAddress:'172.17.0.1'};
  assert.equal(localSettingsRequest('localhost:8787',socket,'172.17.0.1'),true);
  assert.equal(localSettingsRequest('outside.example',socket,'172.17.0.1'),false);
  assert.equal(localSettingsRequest('127.0.0.1:8787',socket),false);
  assert.equal(localSettingsRequest('[::1]:8787',{localAddress:'::1',remoteAddress:'::1'}),true);
});

test('operator factor sources merge by kind, survive restart and clear independently',async t=>{
  const dir=await mkdtemp(join(tmpdir(),'az-factor-settings-'));
  t.after(()=>rm(dir,{recursive:true,force:true}));
  const store=settingsStore(dir);
  const configure=(factorSources:unknown)=>store.edit(s=>applySettings(s,'data',{factorSources}));
  const publicManifest='https://research.example.org/factors.json';
  await configure({local:['library.json','library.json']});
  await configure({public:[publicManifest]});
  for(const invalid of [{public:['http://research.example.org']},{public:['https://user:secret@research.example.org']},
    {local:['']},{local:Array(17).fill('library.json')},{urls:[publicManifest]}]){
    await assert.rejects(configure(invalid),/BAD_REQUEST/);
  }
  assert.deepEqual((await settingsStore(dir).read()).data.factorSources,{local:[resolve('library.json')],public:[publicManifest]});
  await configure({local:[]});
  assert.deepEqual((await store.read()).data.factorSources,{local:[],public:[publicManifest]});
});

test('remote settings accept only a signed, unexpired token for the configured Access app',async t=>{
  const config={accessTeam:'test-team',accessAud:'a'.repeat(64)};
  const issuer='https://test-team.cloudflareaccess.com';
  const {privateKey,publicKey}=await generateKeyPair('RS256');
  const jwk=await exportJWK(publicKey);
  const fetchKeys=t.mock.method(globalThis,'fetch',async(url:string)=>{
    assert.equal(url,issuer+'/cdn-cgi/access/certs');
    return Response.json({keys:[{...jwk,kid:'test-key'}]});
  });
  const claims={iss:issuer,aud:[config.accessAud],exp:Math.floor(Date.now()/1000)+60,type:'app'};
  const sign=(changes:Record<string,unknown>={})=>new SignJWT({...claims,...changes})
    .setProtectedHeader({alg:'RS256',kid:'test-key'}).sign(privateKey);
  const valid=await sign();
  assert.equal(await cloudflareSettingsAccess(valid,config),true);
  for(const change of [{aud:['another-app']},{iss:'https://other.cloudflareaccess.com'},{exp:0},{exp:undefined},{type:'org'}]){
    assert.equal(await cloudflareSettingsAccess(await sign(change),config),false);
  }
  const [header,payload]=valid.split('.');
  assert.equal(await cloudflareSettingsAccess(header+'.'+payload+'.AAAA',config),false);
  assert.equal(await cloudflareSettingsAccess(undefined,config),false);
  assert.equal(await cloudflareSettingsAccess(valid,{}),false);
  assert.equal(fetchKeys.mock.callCount(),1);
});

test('two pages cannot overwrite another target or lose an unrelated change',async t=>{
  const dir=await mkdtemp(join(tmpdir(),'az-stale-targets-'));
  t.after(()=>rm(dir,{recursive:true,force:true}));
  const store=settingsStore(dir);
  const save=(patch:unknown)=>store.edit(s=>applySettings(s,'nautilus',patch));
  const targets=['x','y'].map(id=>({id,label:id,kind:'local',profile:'/'+id+'.json',roles:['backtest']}));
  const initial=await store.read();
  assert.equal(initial.review.enabled,false);
  await assert.rejects(save({targets}),{field:'targetsRevision'});
  await save({targets,targetsRevision:0});
  const a=(await store.read()).nautilus,b=structuredClone(a);
  await store.edit(s=>applySettings(s,'review',{time:'12:00'}));
  a.targets[0].requireCashAudit=true;
  b.targets[1].label='New name';
  await save(a);
  await assert.rejects(save(b),/TARGETS_CHANGED/);
  const result=await store.read();
  assert.equal(result.nautilus.targets[0].requireCashAudit,true);
  assert.equal(result.nautilus.targets[1].label,'y');
  assert.equal(result.nautilus.targetsRevision,2);
  assert.equal(result.review.time,'12:00');
});
