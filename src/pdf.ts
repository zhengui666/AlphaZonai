import {DatabaseSync} from 'node:sqlite';
import {join} from 'node:path';
import {promisify} from 'node:util';
import {deflate,inflate} from 'node:zlib';
import https from 'node:https';
import dns from 'node:dns/promises';
import {BlockList,isIP} from 'node:net';
import {execFile} from 'node:child_process';

type Pdf={text:string;pages:number};
type Document=Pdf&{format:'pdf'|'html'|'xml';url:string};
const reserved=new BlockList();
for(const cidr of ['0.0.0.0/8','10.0.0.0/8','100.64.0.0/10','127.0.0.0/8','169.254.0.0/16','172.16.0.0/12',
  '192.0.0.0/24','192.0.2.0/24','192.88.99.0/24','192.168.0.0/16','198.51.100.0/24','203.0.113.0/24','224.0.0.0/3']){
  const [ip,prefix]=cidr.split('/');
  reserved.addSubnet(ip,Number(prefix));
}
// Local transparent proxies can map public DNS names onto this synthetic range.
if(process.env.ALPHA_PDF_FAKE_IP!=='1')reserved.addSubnet('198.18.0.0',15);

async function download(url:URL,signal:AbortSignal):Promise<{bytes:Buffer;url:URL}|undefined>{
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
      return {bytes:Buffer.concat(chunks),url};
    }finally{res.destroy();}
  }
}

function article(source:string,url:URL):Document|undefined{
  const xml=/<article\b/i.test(source)&&!/<html\b/i.test(source)&&/<(?:front|article-meta)\b/i.test(source);
  const body=source.match(/<body\b[^>]*>([\s\S]*?)<\/body>/i)?.[1]??(xml?'':source);
  const clean=body.replace(/<(div|section)\b[^>]*\bclass=["'][^"']*\babstract\b[^"']*["'][^>]*>[\s\S]*?<\/\1>/gi,' ')
    .replace(/<(script|style|nav|footer|aside|form)\b[^>]*>[\s\S]*?<\/\1>/gi,' ');
  const paragraphs:string[]=[];
  let sections=0;
  for(const [,tag,raw] of clean.matchAll(/<(p|title|h[1-6])\b[^>]*>([\s\S]*?)<\/\1>/gi)){
    const text=raw.replace(/<[^>]+>/g,' ').replace(/&amp;/g,'&').replace(/&nbsp;/g,' ').replace(/\s+/g,' ').trim();
    if(tag.toLowerCase()!=='p'){
      if(/^(references|bibliography|acknowledg|supporting information)/i.test(text))break;
      if(/^(?:[0-9. ]+)?(?:introduction|background|methods?|methodology|results?|discussion|conclusions?|data|analysis|findings|model|experiments?)\b/i.test(text))sections++;
    }
    if(xml||sections)paragraphs.push(text);
  }
  const text=paragraphs.join('\n').slice(0,1024*1024);
  if(text.length<1200||(!xml&&sections<2))return;
  return {text,url:url.href,format:xml?'xml':'html',pages:0};
}

async function extract(link:URL):Promise<Document|undefined>{
  const signal=AbortSignal.timeout(12000);
  const file=await download(link,signal);
  if(!file)return;
  let {bytes,url}=file;
  const isPdf=()=>bytes.subarray(0,5).toString()==='%PDF-';
  if(!isPdf()){
    if(bytes.length>4*1024*1024)return;
    const source=bytes.toString();
    const body=article(source,url);
    if(body)return body;
    const meta=source.match(/<meta\b[^>]*\bname=["']citation_pdf_url["'][^>]*>/i)?.[0];
    const href=meta?.match(/\bcontent=["']([^"']+)["']/i)?.[1];
    if(!href)return;
    const pdf=await download(new URL(href.replace(/&amp;/g,'&'),url),signal);
    if(!pdf)return;
    ({bytes,url}=pdf);
    if(!isPdf())return;
  }
  return new Promise(resolve=>{
    const child=execFile('prlimit',['--as=268435456','--','pdftotext','-enc','UTF-8','-','-'],
      {timeout:4500,killSignal:'SIGKILL',maxBuffer:1024*1024},(error,out)=>{
        const text=out.endsWith('\f')?out.slice(0,-1):out;
        resolve(!error&&text.trim().length>=200?{format:'pdf',url:url.href,text,pages:text.split('\f').length}:undefined);
      });
    child.stdin!.on('error',()=>{}).end(bytes);
  });
}

const pending=new Map<string,Promise<Document|undefined>>();
const cache=new Map<string,{pdf:Document|undefined;expires:number}>();
const compress=promisify(deflate),decompress=promisify(inflate);
let disk:DatabaseSync|undefined;
export function configureDocumentCache(stateDir:string){
  disk?.close();
  cache.clear();
  disk=new DatabaseSync(join(stateDir,'document-cache.sqlite'));
  disk.exec('CREATE TABLE IF NOT EXISTS documents (url TEXT PRIMARY KEY, expires INTEGER, body BLOB)');
  return ()=>{disk?.close();disk=undefined;cache.clear();};
}

async function persistent(url:URL){
  const db=disk;
  if(!db)return {pdf:await extract(url),expires:Infinity};
  // Bump the key when extraction changes. Keep query strings and arXiv version suffixes.
  const key='1:'+url.href;
  try{
    const row=db.prepare('SELECT body,expires FROM documents WHERE url=? AND expires>?').get(key,Date.now());
    if(row){
      const data=await decompress(row.body as Uint8Array,{maxOutputLength:8*1024*1024});
      return {pdf:JSON.parse(data.toString()) as Document,expires:Number(row.expires)};
    }
  }catch{/* Unreadable cache entries are replaced from the original source. */}
  const pdf=await extract(url);
  if(!pdf)return;
  const expires=Date.now()+7*86400000;
  try{
    const body=await compress(JSON.stringify(pdf),{level:1});
    if(body.length<=256*1024){
      db.prepare('INSERT OR REPLACE INTO documents VALUES (?,?,?)').run(key,expires,body);
      db.prepare('DELETE FROM documents WHERE expires<=? OR rowid IN (SELECT rowid FROM documents ORDER BY rowid DESC LIMIT -1 OFFSET 512)').run(Date.now());
    }
  }catch{/* A full disk must not discard an already extracted article. */}
  return {pdf,expires};
}

async function load(url:URL,signal:AbortSignal):Promise<Document|undefined>{
  signal.throwIfAborted();
  const key=url.href;
  const hit=cache.get(key);
  if(hit&&hit.expires>Date.now())return hit.pdf;
  if(pending.has(key))return pending.get(key);
  if(pending.size>=2){
    await Promise.race(pending.values());
    return load(url,signal);
  }
  const job=persistent(url).catch(()=>undefined).then(result=>{
    const pdf=result?.pdf;
    pending.delete(key);
    if(cache.size>=24)cache.delete(cache.keys().next().value!);
    cache.set(key,{pdf,expires:Math.min(result?.expires??Infinity,Date.now()+(pdf?3600000:60000))});
    return pdf;
  });
  pending.set(key,job);
  return job;
}

export async function readDocument(link:string,signal?:AbortSignal):Promise<Document|undefined>{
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

export async function readPdf(link:string,signal?:AbortSignal):Promise<Pdf|undefined>{
  const doc=await readDocument(link,signal);
  return doc?.format==='pdf'?doc:undefined;
}
