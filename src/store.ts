import {randomUUID} from 'node:crypto';
import {once} from 'node:events';
import {DatabaseSync} from 'node:sqlite';
import {initializeModelLog} from './model-log.ts';

export type Context={abortSignal:AbortSignal};
export const ctx:Context={abortSignal:new AbortController().signal};
export const withAbortSignal=(abortSignal:AbortSignal,_context=ctx)=>({abortSignal});
export type JobId<T=unknown>=string & {readonly resultType?:T};
export type JobOutcome<T>={status:'completed';result:T}|{status:'aborted'|'faulted'}|
  {status:'failed';error:{message:string}}|{status:'orphaned';reason:string};
type Waiting<S>={status:'waiting';checkpoint:S;on:string[];policy:'any'|'allSettled'};
type Sleeping<S>={status:'sleeping';checkpoint:S;waitingFor?:string;until?:number};
type Terminal<T>={status:'terminal';outcome:JobOutcome<T>};
type Advance<S>={status:'running';checkpoint:S};
type Transition<S,T>=Advance<S>|Waiting<S>|Sleeping<S>|Terminal<T>;
type Job<I,S,T>={id:JobId<T>;input:I;abortRequested:boolean;endedAt?:number;
  state:(Transition<S,T>|{status:'blocked';checkpoint:S}) & {outcome?:JobOutcome<T>}};
type Work<T>=(tx:Tx)=>Promise<T>|T;
type Transaction=<T>(work:Work<T>,context?:Context)=>Promise<T>;
type RecordType<T,A>={table:Table;initial:(arg:A)=>T};
export const tableRecord=<T,A=void>(record:RecordType<T,A>)=>record;
export type RecordWatch<T>={value:T;start:(listener:(change:{kind:'value';value:T})=>void)=>void;stop:()=>void};
export type JobRuntime<S,O>={
  taskId:JobId<O>;signal:AbortSignal;now:()=>number;report:(error:unknown)=>void;
  snapshot:Store['snapshot'];transaction:Transaction;
  commit:(work:Work<Transition<S,O>|void>,context?:Context)=>Promise<void>;
  suspend:(work:Work<void>,until?:number)=>Promise<never>;
  sleepUntil:(until:number,checkpoint:S,context?:Context)=>Promise<void>;
  outcomes:<T>(ids:JobId<T>[],context?:Context)=>Promise<JobOutcome<T>[]>;
};
export type PhaseHandler<I,S,P,O>=(job:Job<I,S,O>&{state:Advance<P>},api:JobRuntime<S,O>,context:Context)=>Promise<void>;
type Workflow<I,S extends {phase:string},O>={
  name:string;initial:(input:I)=>S;
  phases:{[P in S['phase']]:PhaseHandler<I,S,S & {phase:P},O>};
  onStop?:(tx:Tx,input:I)=>Promise<void>;
  abort:PhaseHandler<I,S,S,O>;
};
export const workflowJob=<I,S extends {phase:string},O>(definition:Workflow<I,S,O>)=>definition;
type Definition=Workflow<any,any,any>;

const tables=[
  'runs','run_index','exposures','factor_index','revisions','visible_factors','measurements','latest_measurements',
  'evaluations','strategy_builds','studies','paired_diagnostics','performance_index','performance_reports','performance_reviews',
  'review_inputs','daily_slots','candidate_designs','role_sessions','search_sessions','search_results',
] as const;
type Table=typeof tables[number];
const indexes:Partial<Record<Table,string>>={run_index:'runs',exposures:'windows',factor_index:'entries',
  evaluations:'entries',performance_index:'reports',performance_reviews:'reviews'};

function readIndex(db:DatabaseSync,table:Table){
  const rows=db.prepare('SELECT id,data FROM '+table+' ORDER BY rowid').all();
  const entries=Object.fromEntries(rows.map(({id,data})=>[String(id),JSON.parse(String(data))]));
  const previous=new Map(rows.map(({id,data})=>[id,data]));
  const save=()=>{
    const write=db.prepare('INSERT INTO '+table+'(id,data) VALUES (?,?) ON CONFLICT(id) DO UPDATE SET data=excluded.data,revision=revision+1');
    let changed=false;
    for(const [id,item] of Object.entries(entries)){
      const data=JSON.stringify(item);
      if(previous.get(id)===data)continue;
      write.run(id,data);
      changed=true;
    }
    return changed;
  };
  return {value:{[indexes[table]!]:entries},save};
}
// A null array in the progress row points to the corresponding detail row.
// Edits only materialize accessed arrays, so updating counters never decodes them.
const detailFields=['webSearches','researchSearches','skipped'];
function readDetails(db:DatabaseSync,id:string,run:any,mode:'edit'|'lazy'|'full'){
  for(const field of detailFields){
    const target=field==='skipped'?run.factorLibrary:run;
    if(target?.[field]!==null)continue;
    const read=()=>JSON.parse(String(db.prepare('SELECT data FROM run_details WHERE run_id=? AND field=?').get(id,field)!.data));
    if(mode==='full'){target[field]=read();continue;}
    const set=(value:unknown)=>Object.defineProperty(target,field,{value,enumerable:true,writable:true,configurable:true});
    Object.defineProperty(target,field,{enumerable:mode==='lazy',configurable:true,set,get(){
      const value=read();
      set(value);
      return value;
    }});
  }
}
function saveDetails(db:DatabaseSync,id:string,run:any){
  const compact={...run};
  if(run.factorLibrary)compact.factorLibrary={...run.factorLibrary};
  let changed=false;
  for(const field of detailFields){
    const skipped=field==='skipped',target=skipped?compact.factorLibrary:compact;
    if(!target||!Object.hasOwn(skipped?run.factorLibrary:run,field))continue;
    if(Object.hasOwn(target,field)){
      if(target[field]===undefined)continue;
      const result=db.prepare(`INSERT INTO run_details VALUES (?,?,?)
        ON CONFLICT(run_id,field) DO UPDATE SET data=excluded.data WHERE data<>excluded.data`)
        .run(id,field,JSON.stringify(target[field]));
      if(result.changes)changed=true;
    }
    target[field]=null;
  }
  return {data:JSON.stringify(compact),changed};
}

function generations(db:DatabaseSync,id:string){
  const history=db.prepare('SELECT data FROM generations WHERE run_id=? ORDER BY generation').all(id)
    .map(row=>({...JSON.parse(String(row.data)),rows:[]}));
  for(const row of db.prepare('SELECT generation,data FROM candidates WHERE run_id=? ORDER BY generation,position').iterate(id))
    history[Number(row.generation)].rows.push(JSON.parse(String(row.data)));
  return history;
}
function readJob<T>(db:DatabaseSync,id:JobId<T>):Job<unknown,unknown,T>|undefined{
  const row=db.prepare('SELECT input,state,cancel,finished_at FROM jobs WHERE id=?').get(id);
  if(!row)return;
  return {id,input:JSON.parse(String(row.input)),state:JSON.parse(String(row.state)),abortRequested:!!row.cancel,
    ...(row.finished_at!=null&&{endedAt:Number(row.finished_at)})};
}

export class Tx{
  readonly db:DatabaseSync;
  readonly records=new Map<string,{value:any;save:()=>boolean}>();
  readonly finished:string[]=[];
  created=false;
  constructor(db:DatabaseSync){this.db=db;}

  async edit<T,A>(record:RecordType<T,A>,id='',...args:void extends A?[]:[A]):Promise<T>{
    const table=record.table,key=table+':'+id;
    const cached=this.records.get(key);
    if(cached)return cached.value;
    if(indexes[table]){
      const index=readIndex(this.db,table);
      this.records.set(key,index);
      return index.value as T;
    }
    const previous=this.db.prepare('SELECT data FROM '+table+' WHERE id=?').get(id)?.data;
    const value=previous===undefined?record.initial(args[0] as A):JSON.parse(String(previous));
    // Generation reports are append-only. Progress writes never load or encode their rows.
    let history:any[]|undefined;
    if(table==='runs'){
      readDetails(this.db,id,value,'edit');
      history=value.generations;
      Object.defineProperty(value,'generations',{enumerable:false,configurable:true,get:()=>history??=generations(this.db,id)});
    }
    this.records.set(key,{value,save:()=>{
      const {data,changed}=table==='runs'?saveDetails(this.db,id,value):{data:JSON.stringify(value),changed:false};
      if(history){
        const count=Number(this.db.prepare('SELECT count(*) n FROM generations WHERE run_id=?').get(id)!.n);
        if(count===history.length&&data===previous)return changed;
        for(let n=count;n<history.length;n++){
          const {rows=[],...generation}=history[n];
          this.db.prepare('INSERT INTO generations VALUES (?,?,?)').run(id,n,JSON.stringify(generation));
          const insert=this.db.prepare('INSERT INTO candidates VALUES (?,?,?,?,?)');
          for(const [position,item] of rows.entries())insert.run(id,n,position,item.id,JSON.stringify(item));
        }
      }else if(data===previous)return changed;
      this.db.prepare('INSERT INTO '+table+'(id,data) VALUES (?,?) ON CONFLICT(id) DO UPDATE SET data=excluded.data, revision=revision+1').run(id,data);
      return true;
    }});
    return value;
  }

  async enqueue<I,S extends {phase:string},T>(definition:Workflow<I,S,T>,input:I,
    parent:string|null=null):Promise<JobId<T>>{
    this.created=true;
    const id=randomUUID();
    const checkpoint=definition.initial(input);
    this.db.prepare(`INSERT INTO jobs(id,kind,parent_id,root_id,input,state,phase,status,created_at)
      VALUES (?,?,?,coalesce((SELECT root_id FROM jobs WHERE id=?),?),?,?,?,'ready',?)`)
      .run(id,definition.name,parent,parent,id,JSON.stringify(input),JSON.stringify({status:'running',checkpoint}),checkpoint.phase,Date.now());
    return id;
  }
  async job<T>(id:JobId<T>){return readJob(this.db,id);}
  resumePause(id:string,key:string){
    return !!this.db.prepare("UPDATE jobs SET status='ready' WHERE id=? AND status='sleeping' AND cancel=0 AND json_extract(state,'$.waitingFor')=?").run(id,key).changes;
  }
  wake(id:string){
    return !!this.db.prepare("UPDATE jobs SET status='ready',available_at=NULL WHERE id=? AND status='blocked' AND cancel=0").run(id).changes;
  }
  transition(id:string,state:Transition<any,unknown>){
    const terminal=state.status==='terminal',status=terminal?state.outcome.status:state.status==='running'?'ready':state.status;
    this.db.prepare(`UPDATE jobs SET status=?,phase=?,state=?,revision=revision+1,available_at=?,finished_at=? WHERE id=?`)
      .run(status,terminal?'done':state.checkpoint.phase,JSON.stringify(state),state.status==='sleeping'?state.until??null:null,terminal?Date.now():null,id);
    if(terminal){
      this.finished.push(id);
      this.db.prepare(`UPDATE jobs SET status='ready' WHERE id=(SELECT parent_id FROM jobs WHERE id=?) AND status='waiting'
        AND ((cancel=0 AND json_extract(state,'$.policy')='any') OR NOT EXISTS
          (SELECT 1 FROM jobs child WHERE child.parent_id=jobs.id AND child.finished_at IS NULL))`).run(id);
    }
  }
}

export class Store{
  readonly id='root';
  readonly db:DatabaseSync;
  readonly #lock:DatabaseSync;
  readonly #definitions=new Map<string,Definition>();
  readonly #events=new EventTarget();
  readonly #active=new Map<string,AbortController>();
  readonly #now:()=>number;
  readonly #report:(error:unknown)=>void;
  #pending=Promise.resolve();
  #closed=false;
  #timer?:NodeJS.Timeout;
  #queued=false;
  constructor(file:string,definitions:Definition[]=[],report:(error:unknown)=>void=console.error,now:()=>number=Date.now){
    this.#now=now;
    this.#report=report;
    this.#lock=new DatabaseSync(file===':memory:'?file:file+'.lock');
    try{this.#lock.exec('BEGIN EXCLUSIVE');}
    catch{this.#lock.close();throw Error('STATE_IN_USE');}
    this.db=new DatabaseSync(file);
    try{
      this.db.exec(`PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA foreign_keys=ON; PRAGMA busy_timeout=5000;
        CREATE TABLE IF NOT EXISTS jobs(
          id TEXT PRIMARY KEY,kind TEXT NOT NULL,parent_id TEXT REFERENCES jobs(id),root_id TEXT NOT NULL,
          input TEXT NOT NULL,state TEXT NOT NULL,phase TEXT NOT NULL,status TEXT NOT NULL,
          revision INTEGER NOT NULL DEFAULT 0,execution_epoch INTEGER NOT NULL DEFAULT 0,cancel INTEGER NOT NULL DEFAULT 0,
          created_at INTEGER NOT NULL,available_at INTEGER,finished_at INTEGER);
        CREATE INDEX IF NOT EXISTS jobs_ready ON jobs(status,available_at);
        CREATE INDEX IF NOT EXISTS jobs_children ON jobs(parent_id,finished_at);
        CREATE INDEX IF NOT EXISTS jobs_root ON jobs(root_id,status);
        CREATE TABLE IF NOT EXISTS run_details(run_id TEXT,field TEXT,data TEXT NOT NULL,PRIMARY KEY(run_id,field));
        CREATE TABLE IF NOT EXISTS generations(run_id TEXT,generation INTEGER,data TEXT NOT NULL,PRIMARY KEY(run_id,generation));
        CREATE TABLE IF NOT EXISTS candidates(run_id TEXT,generation INTEGER,position INTEGER,candidate_id TEXT,data TEXT NOT NULL,
          PRIMARY KEY(run_id,candidate_id),UNIQUE(run_id,generation,position),
          FOREIGN KEY(run_id,generation) REFERENCES generations(run_id,generation));
        UPDATE jobs SET status='ready' WHERE status='running';`);
      for(const table of tables)
        this.db.exec('CREATE TABLE IF NOT EXISTS '+table+'(id TEXT PRIMARY KEY,data TEXT NOT NULL,revision INTEGER NOT NULL DEFAULT 0)');
      this.db.exec("CREATE INDEX IF NOT EXISTS factor_family ON factor_index(json_extract(data,'$.runId'),json_extract(data,'$.candidateId'))");
      initializeModelLog(this.db);
      for(const definition of definitions)this.register(definition);
    }catch(error){this.db.close();this.#lock.close();throw error;}
  }
  register(definition:Definition){this.#definitions.set(definition.name,definition);}

  // Serialize transaction callbacks. Async phase handlers do all external I/O outside this queue.
  commit:Transaction=<T>(work:Work<T>,context=ctx)=>{
    const result=this.#pending.then(async()=>{
      if(this.#closed)throw Error('STORE_CLOSED');
      context.abortSignal.throwIfAborted();
      const tx=new Tx(this.db),changed:string[]=[];
      this.db.exec('BEGIN IMMEDIATE');
      try{
        const value=await work(tx);
        context.abortSignal.throwIfAborted();
        for(const [key,record] of tx.records)if(record.save())changed.push(key);
        this.db.exec('COMMIT');
        for(const key of changed)this.#events.dispatchEvent(new Event(key));
        if(tx.created&&this.#timer)this.resume();
        for(const id of tx.finished)this.#events.dispatchEvent(new Event(id));
        return value;
      }catch(error){if(this.db.isTransaction)this.db.exec('ROLLBACK');throw error;}
    });
    this.#pending=result.then(()=>{},()=>{});
    return result;
  };
  async snapshot<T,A>(record:RecordType<T,A>,idOrContext:string|Context=ctx,_context?:Context,lazyHistory=false):Promise<T|undefined>{
    await this.#pending;
    const table=record.table,id=typeof idOrContext==='string'?idOrContext:'';
    if(indexes[table])return readIndex(this.db,table).value as T;
    const row=this.db.prepare('SELECT data FROM '+table+' WHERE id=?').get(id);
    if(!row)return;
    const value=JSON.parse(String(row.data));
    if(table==='runs'){
      readDetails(this.db,id,value,lazyHistory?'lazy':'full');
      if(lazyHistory){
        let history:unknown[];
        Object.defineProperty(value,'generations',{enumerable:true,get:()=>history??=generations(this.db,id)});
      }else value.generations=generations(this.db,id);
    }
    return value;
  }
  async watch<T,A>(record:RecordType<T,A>,idOrContext:string|Context=ctx,context?:Context):Promise<RecordWatch<T>|undefined>{
    const key=record.table+':'+(typeof idOrContext==='string'?idOrContext:'');
    const value=await this.snapshot(record,idOrContext,context,true);
    if(value===undefined)return;
    let listener:Parameters<RecordWatch<T>['start']>[0]|undefined;
    const refresh=async()=>{
      const value=await this.snapshot(record,idOrContext,context,true);
      if(value!==undefined)listener?.({kind:'value',value});
    };
    const update=()=>refresh().catch(this.#report);
    return {value,start:fn=>{listener=fn;this.#events.addEventListener(key,update);},stop:()=>{listener=undefined;this.#events.removeEventListener(key,update);}};
  }
  async getJob<T>(id:JobId<T>,_context=ctx){await this.#pending;return readJob(this.db,id);}
  async waitForJob<T>(id:JobId<T>,context=ctx){
    await this.#pending;
    const job=readJob(this.db,id);
    if(!job)throw Error('TASK_ORPHANED');
    if(job.state.status!=='terminal')await once(this.#events,id,{signal:context.abortSignal});
    return readJob(this.db,id)!;
  }
  async abortJob(id:string,context=ctx){
    const ids=await this.commit(async tx=>{
      const row=tx.db.prepare('SELECT kind,input FROM jobs WHERE id=? AND cancel=0 AND finished_at IS NULL').get(id);
      if(row)await this.#definitions.get(String(row.kind))?.onStop?.(tx,JSON.parse(String(row.input)));
      const cancelled=tx.db.prepare(`WITH RECURSIVE tree(id) AS (
      SELECT id FROM jobs WHERE id=? AND finished_at IS NULL UNION ALL SELECT j.id FROM jobs j JOIN tree t ON j.parent_id=t.id)
      UPDATE jobs SET cancel=1,execution_epoch=execution_epoch+1,available_at=NULL,
        status=CASE WHEN EXISTS (SELECT 1 FROM jobs child WHERE child.parent_id=jobs.id AND child.finished_at IS NULL)
          THEN 'waiting' ELSE 'ready' END WHERE id IN tree AND finished_at IS NULL RETURNING id`).all(id);
      for(const job of cancelled){
        tx.db.prepare(`UPDATE model_attempts SET status='interrupted',timing_json=json_set(timing_json,'$.status','interrupted')
          WHERE status='running' AND call_id IN (SELECT id FROM model_calls WHERE task_id=?)`).run(job.id);
        tx.db.prepare(`UPDATE model_calls SET status='cancelled',completed_at=?
          WHERE task_id=? AND status IN ('blocked','running','ready','retry','waiting')`).run(this.#now(),job.id);
      }
      return cancelled;
    },context);
    if(!ids.length)return 'terminal';
    for(const row of ids)this.#active.get(String(row.id))?.abort();
    this.resume();
    return 'requested';
  }
  resume(){
    if(this.#closed)return;
    this.#timer??=setInterval(()=>this.resume(),1000).unref();
    if(this.#queued)return;
    this.#queued=true;
    setImmediate(()=>{
      this.#queued=false;
      if(!this.#closed)this.#dispatch().catch(this.#report);
    });
  }
  async #dispatch(){
    const jobs=await this.commit(({db})=>{
      const ready=db.prepare(`SELECT id FROM jobs j WHERE (status='ready' OR (status='sleeping' AND available_at<=?))
        AND (cancel=1 OR NOT EXISTS (SELECT 1 FROM jobs b WHERE b.root_id=j.root_id AND b.status='blocked'))`).all(this.#now());
      const claim=db.prepare("UPDATE jobs SET status='running',execution_epoch=execution_epoch+1 WHERE id=? RETURNING kind,execution_epoch,revision");
      return ready.flatMap(row=>{
        const id=String(row.id);
        if(this.#active.has(id))return [];
        const {kind,execution_epoch,revision}=claim.get(id)!;
        return [{id,kind:String(kind),epoch:Number(execution_epoch),revision:Number(revision),job:readJob(this.db,id)!}];
      });
    });
    if(this.#closed)return;
    for(const {id,kind,epoch,revision,job} of jobs){
      const controller=new AbortController();
      this.#active.set(id,controller);
      this.#execute(id,kind,epoch,revision,job,controller).catch(this.#report).finally(()=>{
        this.#active.delete(id);
        this.resume();
      });
    }
  }
  async #execute(id:string,kind:string,epoch:number,revision:number,job:Job<any,any,any>,controller:AbortController){
    const {signal}=controller,context={abortSignal:signal};
    const transaction:Transaction=work=>this.commit(tx=>{
      if(!tx.db.prepare("SELECT 1 FROM jobs WHERE id=? AND execution_epoch=? AND revision=? AND status='running'").get(id,epoch,revision))
        throw Error('STALE_EXECUTION');
      return work(tx);
    },context);
    const api:JobRuntime<any,any>={
      taskId:id,signal,now:this.#now,report:this.#report,snapshot:this.snapshot.bind(this),transaction,
      commit:work=>transaction(async tx=>{const next=await work(tx);if(next)tx.transition(id,next);}),
      sleepUntil:(until,checkpoint)=>transaction(tx=>tx.transition(id,{status:'sleeping',until,checkpoint})),
      suspend:async(work,until)=>{
        await transaction(async tx=>{
          await work(tx);
          tx.db.prepare('UPDATE jobs SET status=?,available_at=?,revision=revision+1 WHERE id=?').run(until==null?'blocked':'sleeping',until??null,id);
        });
        controller.abort();
        throw signal.reason;
      },
      outcomes:ids=>transaction(tx=>ids.map(key=>{
        const child=readJob(tx.db,key);
        if(child?.state.status!=='terminal')throw Error('CHILD_NOT_READY');
        return child.state.outcome;
      })),
    };
    try{
      const workflow=this.#definitions.get(kind);
      if(!workflow)return await api.commit(()=>({status:'terminal',outcome:{status:'orphaned',reason:kind}}));
      if(job.state.status==='terminal')return;
      const handler=job.abortRequested?workflow.abort:workflow.phases[job.state.checkpoint.phase];
      await handler({...job,state:{status:'running',checkpoint:job.state.checkpoint}},api,context);
    }catch(error){
      if(signal.aborted||this.#closed)return;
      this.#report(error);
      await api.commit(()=>({status:'terminal',outcome:{status:'faulted'}}));
    }
  }
  async close(_context=ctx){
    if(this.#closed)return;
    this.#closed=true;
    clearInterval(this.#timer);
    for(const controller of this.#active.values())controller.abort();
    await this.#pending;
    this.db.close();this.#lock.close();
  }
}
