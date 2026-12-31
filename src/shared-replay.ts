// Scope one registry to a study worker. Only pinned, fingerprinted inputs qualify.
export function sharedReplay<T>(){
  type Flight={owner:string;result:Promise<T>;controller:AbortController;users:number};
  const pending=new Map<string,Flight>();
  return async(key:string,id:string,signal:AbortSignal,run:(signal:AbortSignal)=>Promise<T>)=>{
    signal.throwIfAborted();
    let flight=pending.get(key);
    if(!flight){
      const controller=new AbortController();
      const result=run(controller.signal).finally(()=>{
        if(pending.get(key)?.controller===controller)pending.delete(key);
      });
      flight={owner:id,result,controller,users:0};
      pending.set(key,flight);
    }
    flight.users++;
    const cancelled=Promise.withResolvers<never>();
    const abort=()=>cancelled.reject(signal.reason);
    signal.addEventListener('abort',abort,{once:true});
    try{
      return {value:await Promise.race([flight.result,cancelled.promise]),owner:flight.owner};
    }finally{
      signal.removeEventListener('abort',abort);
      if(!--flight.users&&pending.get(key)===flight){
        pending.delete(key);
        flight.controller.abort();
      }
    }
  };
}
