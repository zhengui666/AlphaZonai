import {randomUUID} from 'node:crypto';
import {mkdir,readFile,rename,rm,writeFile} from 'node:fs/promises';
import {isIP,type Socket} from 'node:net';
import {join,resolve} from 'node:path';
import {z} from 'zod';
import {createRemoteJWKSet,jwtVerify} from 'jose';
import type {ModelState} from './model-settings.ts';
import {isPublicManifestUrl,MAX_FACTOR_SOURCES,MAX_SOURCE_LENGTH,type FactorSources} from './factor-discovery.ts';
import {validateTargets,type ReceiverSettings} from './strategy.ts';

export type ReviewSettings={enabled:boolean;time:string;language:'zh-CN'|'en';objective:string};
export const defaultReview:ReviewSettings={enabled:false,time:'08:00',language:'zh-CN',objective:''};
type AccessSettings={accessTeam?:string;accessAud?:string};
export type Settings={
  model:ModelState;
  nautilus:ReceiverSettings & {strategyToken:string;targetsRevision:number};
  review:ReviewSettings;
  data:{catalog:string;stateDir:string;host:string;port:number;agentToken:string;factorSources?:FactorSources} & AccessSettings;
};

export function localSettingsRequest(host:string|undefined,socket:Pick<Socket,'remoteAddress'|'localAddress'>,gateway?:string){
  const peer=socket.remoteAddress?.replace(/^::ffff:/,'');
  return /^(localhost|127\.0\.0\.1|\[::1\])(?::\d{1,5})?$/i.test(host??'')&&
    Boolean(peer&&(peer.startsWith('127.')||peer==='::1'||socket.remoteAddress===socket.localAddress||peer===gateway));
}

let signingKeys:{issuer:string;keys:ReturnType<typeof createRemoteJWKSet>}|undefined;
export async function cloudflareSettingsAccess(assertion:string|string[]|undefined,{accessTeam,accessAud}:AccessSettings){
  if(typeof assertion!=='string'||!assertion||!accessTeam||!accessAud)return false;
  const issuer=`https://${accessTeam}.cloudflareaccess.com`;
  if(signingKeys?.issuer!==issuer){
    signingKeys={issuer,keys:createRemoteJWKSet(new URL('/cdn-cgi/access/certs',issuer))};
  }
  try{
    const {payload}=await jwtVerify(assertion,signingKeys.keys,{issuer,audience:accessAud,algorithms:['RS256'],requiredClaims:['exp']});
    return payload.type==='app';
  }catch{return false;}
}

const pathValue=z.string().regex(/^(?!\s*$)[^\u0000\r\n]+$/);
const manifestList=z.array(pathValue.max(MAX_SOURCE_LENGTH)).max(MAX_FACTOR_SOURCES);
const token=z.string().regex(/^[!-~]*$/);
const nautilusPatch=z.strictObject({
  python:pathValue,targets:z.array(z.unknown()),targetsRevision:z.int().nonnegative(),strategyToken:token,
}).partial();
const reviewPatch=z.strictObject({
  enabled:z.boolean(),time:z.string().regex(/^(?:[01][0-9]|2[0-3]):[0-5][0-9]$/),
  language:z.enum(['zh-CN','en']),objective:z.string().max(2000),
}).partial();
const dataPatch=z.strictObject({
  catalog:pathValue,stateDir:pathValue,host:z.string().min(1).max(253),port:z.int().min(1).max(65535),agentToken:token,
  factorSources:z.strictObject({local:manifestList,public:manifestList}).partial(),
  accessTeam:z.string().regex(/^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)?$/),accessAud:z.string().regex(/^(?:[0-9a-f]{64})?$/),
}).partial();

function parsePatch<T>(schema:z.ZodType<T>,value:unknown){
  const result=schema.safeParse(value);
  if(!result.success)throw Error('BAD_REQUEST');
  return result.data;
}

export function applySettings(s:Settings,section:string,value:unknown){
  if(section==='nautilus'){
    const patch=parsePatch(nautilusPatch,value);
    const {targets,targetsRevision,...rest}=patch;
    if((targets===undefined)!==(targetsRevision===undefined))
      throw Object.assign(Error('BAD_REQUEST'),{field:'targetsRevision',reason:'REVISION_REQUIRED_WITH_TARGETS'});
    if(targets!==undefined&&targetsRevision!==s.nautilus.targetsRevision)throw Error('TARGETS_CHANGED');
    s.nautilus={...s.nautilus,...rest,...(targets!==undefined&&{
      targets:validateTargets(targets),targetsRevision:s.nautilus.targetsRevision+1,
    })};
  }else if(section==='review'){
    const patch=parsePatch(reviewPatch,value);
    s.review={...s.review,...patch};
    s.review.objective=s.review.objective.trim();
  }else if(section==='data'){
    const patch=parsePatch(dataPatch,value);
    if(patch.host&&!isIP(patch.host)&&!patch.host.split('.').every(part=>/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i.test(part)))
      throw Error('BAD_REQUEST');
    const {factorSources,...data}=patch;
    if(factorSources){
      if(factorSources.public?.some(url=>!isPublicManifestUrl(url)))throw Error('BAD_REQUEST');
      s.data.factorSources={...s.data.factorSources,...factorSources,
        ...(factorSources.local&&{local:[...new Set(factorSources.local.map(path=>resolve(path)))]}),
        ...(factorSources.public&&{public:[...new Set(factorSources.public)]})};
    }
    s.data={...s.data,...data};
    if(!/^[a-z][a-z\d+.-]*:\/\//i.test(s.data.catalog))s.data.catalog=resolve(s.data.catalog);
    s.data.stateDir=resolve(s.data.stateDir);
  }else throw Error('BAD_REQUEST');
}

export function settingsStore(dir:string,defaultHost='127.0.0.1'){
  const file=join(dir,'settings.json');
  let tail:Promise<unknown>=Promise.resolve();
  async function read():Promise<Settings>{
    try{return JSON.parse(await readFile(file,'utf8'));}
    catch(e:any){if(e.code!=='ENOENT')throw e;}
    return {model:{},nautilus:{python:'python3',targets:[],strategyToken:'',targetsRevision:0},review:{...defaultReview},
      data:{catalog:'/catalog',stateDir:resolve(dir),host:defaultHost,port:8787,agentToken:''}};
  }
  function edit<T>(change:(s:Settings)=>T|Promise<T>){
    const op=tail.then(async()=>{
      const s=await read(),result=await change(s);
      await mkdir(dir,{recursive:true,mode:0o700});
      const tmp=join(dir,'.settings-'+randomUUID());
      try{
        await writeFile(tmp,JSON.stringify(s),{mode:0o600,flag:'wx'});
        await rename(tmp,file);
      }finally{await rm(tmp,{force:true});}
      return result;
    });
    tail=op.catch(()=>{});
    return op;
  }
  return {read,edit};
}
