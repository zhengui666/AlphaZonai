import https from 'node:https';
import dns from 'node:dns/promises';
import {BlockList,isIP} from 'node:net';
import {execFile} from 'node:child_process';

type Pdf={text:string;pages:number};
const reserved=new BlockList();
for(const cidr of ['0.0.0.0/8','10.0.0.0/8','100.64.0.0/10','127.0.0.0/8','169.254.0.0/16','172.16.0.0/12',
  '192.0.0.0/24','192.0.2.0/24','192.88.99.0/24','192.168.0.0/16','198.51.100.0/24','203.0.113.0/24','224.0.0.0/3']){
  const [ip,prefix]=cidr.split('/');
  reserved.addSubnet(ip,Number(prefix));
}
// Local transparent proxies can map public DNS names onto this synthetic range.
if(process.env.ALPHA_PDF_FAKE_IP!=='1')reserved.addSubnet('198.18.0.0',15);

async function download(url:URL,signal:AbortSignal):Promise<Buffer|undefined>{
  for(let hop=0;hop<=3;hop++){
    if(url.protocol!=='https:'||url.port||url.username||url.password||!url.hostname.includes('.')||isIP(url.hostname))return;
    const {address}=await dns.lookup(url.hostname,{family:4});
    if(reserved.check(address))return;
    const res=await new Promise<import('node:http').IncomingMessage>((resolve,reject)=>{
      https.get(url,{signal,agent:false,family:4,lookup:(_,__,done)=>done(null,address,4),
        headers:{'User-Agent':'AlphaZonai (https://github.com/zhengui666/AlphaZonai)'}},resolve).on('error',reject);
    });
    try{
      if(res.statusCode && [301,302,303,307,308].includes(res.statusCode)&&res.headers.location){
        url=new URL(res.headers.location,url);
        continue;
      }
      const limit=16*1024*1024;
      if(res.statusCode!==200||Number(res.headers['content-length'])>limit)return;
      const chunks:Buffer[]=[];
      let size=0;
      for await(const chunk of res){
        size+=chunk.length;
        if(size>limit)return;
        chunks.push(chunk);
      }
      const bytes=Buffer.concat(chunks);
      if(bytes.subarray(0,5).toString()==='%PDF-')return bytes;
      return;
    }finally{res.destroy();}
  }
}

async function extract(url:URL):Promise<Pdf|undefined>{
  const bytes=await download(url,AbortSignal.timeout(12000));
  if(!bytes)return;
  return new Promise(resolve=>{
    const child=execFile('prlimit',['--as=268435456','--','pdftotext','-enc','UTF-8','-','-'],
      {timeout:4500,killSignal:'SIGKILL',maxBuffer:1024*1024},(error,out)=>{
        const text=out.endsWith('\f')?out.slice(0,-1):out;
        resolve(!error&&text.trim().length>=200?{text,pages:text.split('\f').length}:undefined);
      });
    child.stdin!.on('error',()=>{}).end(bytes);
  });
}

const pending=new Map<string,Promise<Pdf|undefined>>();
const cache=new Map<string,{pdf:Pdf|undefined;expires:number}>();
async function load(url:URL,signal:AbortSignal):Promise<Pdf|undefined>{
  signal.throwIfAborted();
  const key=url.href;
  const hit=cache.get(key);
  if(hit&&hit.expires>Date.now())return hit.pdf;
  if(pending.has(key))return pending.get(key);
  if(pending.size>=2){
    await Promise.race(pending.values());
    return load(url,signal);
  }
  const job=extract(url).catch(()=>undefined).then(pdf=>{
    pending.delete(key);
    if(cache.size>=24)cache.delete(cache.keys().next().value!);
    cache.set(key,{pdf,expires:Date.now()+(pdf?3600000:60000)});
    return pdf;
  });
  pending.set(key,job);
  return job;
}

export async function readPdf(link:string,signal?:AbortSignal):Promise<Pdf|undefined>{
  signal?.throwIfAborted();
  const url=URL.parse(link);
  if(!url)return;
  url.hash='';
  // A caller may leave without cancelling another study's shared download.
  const timeout=AbortSignal.timeout(18000);
  const stop=signal?AbortSignal.any([signal,timeout]):timeout;
  try{
    return await Promise.race([load(url,stop),new Promise<undefined>(resolve=>{
      stop.addEventListener('abort',()=>resolve(undefined),{once:true});
    })]);
  }finally{signal?.throwIfAborted();}
}
