import type {ChildProcessWithoutNullStreams} from 'node:child_process';
import {EventEmitter,once} from 'node:events';

const maxMessage=16*1024*1024;
type Reply={resolve:(value:any)=>void,reject:(error:Error)=>void};
export class RpcError extends Error {}

export class Rpc {
  private child:ChildProcessWithoutNullStreams;
  private pending=new Map<number,Reply>();
  private events=new EventEmitter();
  private sequence=0;
  private writes=Promise.resolve();
  closed=false;

  constructor(child:ChildProcessWithoutNullStreams){
    this.child=child;
    child.stderr.resume(); // Native logs can contain account data and prompts.
    child.once('error',error=>this.stop(error));
    child.once('close',code=>this.stop(new Error('Codex exited ('+code+')')));
    child.stdin.on('error',error=>this.stop(error));
    let line='';
    child.stdout.setEncoding('utf8').on('data',(data:string)=>{
      for(const chunk of data.split(/(?<=\n)/)){
        line+=chunk;
        if(line.length>maxMessage)return this.stop(new Error('Codex message too large'));
        if(!line.endsWith('\n'))continue;
        try{this.receive(JSON.parse(line));}
        catch{return this.stop(new Error('Invalid Codex message'));}
        line='';
      }
    });
  }
  async initialize(){
    await this.request('initialize',{clientInfo:{name:'alphazonai',version:'3'},capabilities:{experimentalApi:true}});
    this.send({method:'initialized'});
    return this;
  }
  on(method:string,listener:(params:any)=>void){
    this.events.on(method,listener);
    return ()=>this.events.off(method,listener);
  }
  protected dispatch(_method:string,_params:any):Promise<unknown>{
    return Promise.reject(new Error('Method not allowed'));
  }
  protected notify(_method:string,_params:any){}
  private receive({id,method,params,result,error}:any){
    if(!method){
      const reply=this.pending.get(id);
      if(error)reply?.reject(new RpcError(error.message));
      else reply?.resolve(result);
    }else if(id!=null){
      this.dispatch(method,params).then(result=>this.send({id,result}),
        ()=>this.send({id,error:{code:-32601,message:'Method not allowed'}}));
    }else{
      this.notify(method,params);
      if(this.events.listenerCount(method))this.events.emit(method,params);
    }
  }
  private send(message:object){
    this.writes=this.writes.then(async()=>{
      if(this.closed)return;
      const line=JSON.stringify(message)+'\n';
      if(line.length>maxMessage)throw new Error('Codex request too large');
      if(!this.child.stdin.write(line))await once(this.child.stdin,'drain');
    }).catch(error=>this.stop(error));
  }
  async request<T=unknown>(method:string,params:object={}):Promise<T>{
    if(this.closed)throw new Error('Codex connection closed');
    const id=++this.sequence;
    const {promise,resolve,reject}=Promise.withResolvers<T>();
    this.pending.set(id,{resolve,reject});
    const timer=setTimeout(()=>reject(new Error('Codex '+method+' timeout')),30000);
    this.send({id,method,params});
    try{return await promise;}
    finally{clearTimeout(timer);this.pending.delete(id);}
  }
  protected stop(error:Error){
    if(this.closed)return;
    this.closed=true;
    this.child.kill();
    for(const reply of this.pending.values())reply.reject(error);
    this.events.emit('closed',error);
  }
  async close(){
    if(this.closed)return;
    const exited=once(this.child,'close');
    this.stop(new Error('Codex connection closed'));
    await exited;
  }
}
