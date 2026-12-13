import {useEffect, useState} from 'react';
import type {FactorEntry, FactorSummary, FactorEvaluation, searchFactorLibrary} from '../../src/factor-library.ts';
import {evaluationsPage, pending, type Summary} from './FactorsIndex.ts';
import type {EvaluationRecord} from '../../src/evaluations.ts';
import type {EventReport} from '../../src/driver.ts';
import {
  Back, Details, Empty, External, Fields, Icon, Metrics, Notice, Scores, Source, Status,
  errorText, fmt, link, pct, short, stamp, useApi, useLang, useMobile, type PageProps,
} from './shared.tsx';
import './factors.css';

type Evaluation = ReturnType<typeof EvaluationRecord.initial>;
type Factor = FactorEntry & {revisions: FactorSummary[], measurements: Summary[]};
type ScoreSet = Pick<FactorEvaluation,'rawScores'|'scores'|'selectionScores'|'rawSelectionScores'|'direction'|'coverage'>;

export function Mode({mode}: {mode: FactorSummary['evaluationMode']}) {
  const {t} = useLang();
  const series = mode === 'time_series';
  return <span className="fl-mode">
    <svg viewBox="0 0 18 16" width="17" height="16" aria-hidden="true" fill="currentColor">
      {series ? <path d="M1 12l5-6 4 3 6-7" stroke="currentColor" strokeWidth="1.65" fill="none"/>
        : <><circle cx="3" cy="11" r="1.7"/><circle cx="7" cy="6" r="1.7"/><circle cx="12" cy="10" r="1.7"/><circle cx="15" cy="3" r="1.7"/></>}
    </svg>
    {series ? t('时间序列','Time series') : t('横截面','Cross-sectional')}
  </span>;
}

function Filter({label, value, options, change}: {
  label:string, value:string, options:Record<string,string>, change:(value:string)=>void
}) {
  return <select aria-label={label} value={value} onChange={e => change(e.target.value)}>
    <option value="">{label}</option>
    {Object.entries(options).map(([id,text]) => <option key={id} value={id}>{text}</option>)}
  </select>;
}

function Address({id}: {id:string}) {
  const {t} = useLang();
  const [copied,setCopied] = useState(false);
  return <div className="fl-id">
    <code>{id}</code>
    {navigator.clipboard && <button type="button" className="ghost" onClick={async event=>{
      const text=event.currentTarget.previousElementSibling;
      try { await navigator.clipboard.writeText(id); setCopied(true); window.setTimeout(()=>setCopied(false),1600); }
      catch { if(text)window.getSelection()?.selectAllChildren(text); }
    }}><Icon name={copied?'check':'copy'} size={14}/>{copied?t('已复制','Copied'):t('复制','Copy')}</button>}
  </div>;
}

function Results({value}: {value:ScoreSet}) {
  const {t} = useLang();
  return <>
    {value.direction && <span className="muted small">{t('方向','Direction')} {value.direction>0?'+1':'−1'}</span>}
    {value.scores && <><h3>{t('定向分数','Oriented scores')}</h3><Scores scores={value.scores}/></>}
    {value.rawScores && <><h3>{t('原始分数','Raw scores')}</h3><Scores scores={value.rawScores}/></>}
    {value.selectionScores && <><h3>{t('筛选分数','Selection scores')}</h3><Scores scores={value.selectionScores}/></>}
    {value.rawSelectionScores && <Details title={t('原始筛选分数','Raw selection scores')}><Scores scores={value.rawSelectionScores}/></Details>}
    {value.coverage != null && <Details title={t('数据覆盖','Coverage')}><Fields value={value.coverage}/></Details>}
  </>;
}

function Definition({entry}: {entry:Factor}) {
  const {t} = useLang();
  const {inputs, source, evaluation, confirmation, benchmark, measurements} = entry;
  return <article className="fl-detail">
    <header>
      <div className="row"><h2>{entry.name}</h2><Status value={entry.validation}/></div>
      <div className="row muted"><Mode mode={entry.evaluationMode}/>· {entry.origin==='public'?t('公开因子','Public factor'):t('本地因子','Local factor')}
        {entry.runId && <a href={link('research',entry.runId,...(entry.candidateId?[entry.candidateId]:[]))}>
          {t('来源研究','Source research')} <Icon name="arrow" size={14}/></a>}
      </div>
    </header>
    {entry.validationDetail && <p>{entry.validationDetail}</p>}
    <div className="fl-formula"><span aria-hidden="true">ƒ</span><code>{entry.formula}</code></div>
    {entry.hypothesis && <section><h3>{t('研究假设','Hypothesis')}</h3><p>{entry.hypothesis}</p></section>}
    <section>
      <h3>{t('输入字段','Input fields')}</h3>
      <div className="row fl-fields">{inputs.fields?.length ? inputs.fields.map(f=><code key={f}>{f}</code>) : '—'}</div>
      <div className="row muted small">
        {inputs.minHistory != null && <span>{t('最少观测数','Min. observations')} {inputs.minHistory}</span>}
        {inputs.windowSeconds != null && <span>{t('回看窗口','Lookback')} {inputs.windowSeconds}s</span>}
        {inputs.maxAgeSeconds != null && <span>{t('最长期限','Max. age')} {inputs.maxAgeSeconds}s</span>}
      </div>
    </section>
    {(entry.change || entry.rationale || entry.adaptation) && <section>
      <h3>{t('修订说明','Revision notes')}</h3>
      {[entry.change,entry.rationale,entry.adaptation].map((note,i)=>note && <p key={i}>{note}</p>)}
    </section>}
    {entry.evaluationPlan && <Details title={t('评估方案','Evaluation plan')}><Fields value={entry.evaluationPlan}/></Details>}
    {evaluation && <section>
      <h2>{t('发现期','Discovery')}</h2>
      {(evaluation.failure || evaluation.detail) && <p>{[evaluation.failure,evaluation.detail].filter(Boolean).join(' · ')}</p>}
      <Results value={evaluation}/>
      <Details title={t('研究范围','Research scope')}><Fields value={evaluation.scope}/></Details>
    </section>}
    {confirmation && <section>
      <div className="row"><h2>{t('独立确认','Confirmation')}</h2><Status value={confirmation.status}/></div>
      {confirmation.detail && <p>{confirmation.detail}</p>}
      <Results value={confirmation}/>
    </section>}
    {benchmark && <section>
      <div className="row"><h2>{t('基准比较','Benchmark comparison')}</h2><Status value={benchmark.status}/></div>
      <p>{benchmark.detail}</p>
      {benchmark.evidence != null && <Details title={t('比较明细','Comparison details')}><Fields value={benchmark.evidence}/></Details>}
    </section>}
    {measurements.length>0 && <section>
      <h2>{t('评估记录','Evaluations')} · {measurements.length}</h2>
      {measurements.map(e=><a className="fl-relation" key={e.id} href={link('evaluations',e.id)}>
        <span>{stamp(e.created)} · {short(e.id)}</span><Status value={e.status}/><Icon name="chevron" size={15}/>
      </a>)}
    </section>}
    {(source || entry.sources?.length || entry.sourceProvenance) ? <section>
      <h3>{t('来源','Sources')}</h3>
      {source && <div><External href={source.url}>{source.name}</External> <span className="muted small">{source.version}</span></div>}
      {entry.sources?.map(s=><External key={s.id} href={s.url}>{s.title}</External>)}
      {entry.sourceProvenance && <Details title={t('来源信息','Source details')}><Fields value={entry.sourceProvenance}/></Details>}
    </section> : null}
    <Source code={entry.code}/>
    <section>
      <h3>{t('版本 ID','Revision ID')}</h3>
      <Address id={entry.id}/>
      {entry.parentRevisionIds.length>0 && <>
        <h3>{t('父因子','Parent revisions')}</h3>
        {entry.parentRevisionIds.map(id=><a key={id} href={link('factors',id)} className="num small">{id}</a>)}
      </>}
      {entry.revisions.length>1 && <Details title={t('版本记录','Revision history')+' · '+entry.revisions.length}>
        {entry.revisions.map(rev=><a key={rev.id} className="fl-relation" aria-current={rev.id===entry.id?'page':undefined} href={link('factors',rev.id)}>
          <span>{rev.name} · {rev.source?.version??rev.revisionId}</span>
          <Status value={rev.validation}/><Icon name={rev.id===entry.id?'check':'chevron'} size={15}/>
        </a>)}
      </Details>}
    </section>
  </article>;
}

function EventResults({result:r}:{result:EventReport}) {
  const {t} = useLang();
  return <section>
    <h2>{t('事件统计','Event statistics')}</h2>
    <Metrics items={[
      [t('上涨率','Up rate'),pct(r.upRate,2)], [t('平均收益','Mean return'),pct(r.meanReturn,4)],
      [t('命中','Hits'),fmt(r.hits)], [t('已到期','Matured'),fmt(r.matured)],
      [t('可用观测','Eligible rows'),fmt(r.eligibleRows)], [t('缺失','Missing'),fmt(r.missing)],
      [t('上涨','Up'),fmt(r.up)], [t('持平','Flat'),fmt(r.flat)],
      [t('重叠','Overlapping'),fmt(r.overlapping)], [t('已抑制','Suppressed'),fmt(r.suppressed)],
    ]}/>
  </section>;
}

function Measurement({record:e}:{record:Evaluation}) {
  const {t,lang} = useLang();
  const r = e.result;
  const overlap = {earlier:t('更早','Earlier'),later:t('更晚','Later'),overlap:t('有重叠','Overlapping'),unknown:'—'};
  const scope = {same:t('相同','Same'),changed:t('已改变','Changed'),unknown:'—'};
  return <article className="fl-detail">
    <header>
      <div className="row"><h2>{e.kind==='factor'?t('因子评估','Factor evaluation'):t('事件评估','Event evaluation')}</h2>
        <Status value={e.status}/></div>
      <span className="muted">{stamp(e.created,true)}{e.completedAt && ' → '+stamp(e.completedAt,true)} (UTC+8)</span>
      <Address id={e.id}/>
    </header>
    {e.error && <p className="error">{errorText(Error(e.error),lang)}</p>}
    {e.kind==='factor' && <section>
      <h3>{t('因子版本','Factor revision')}</h3>
      <a href={link('factors',e.revisionId)} className="num small">{e.revisionId}</a>
      {e.directionFrom && <a href={link('evaluations',e.directionFrom)}>{t('方向来自评估','Direction from evaluation')} {short(e.directionFrom)}</a>}
    </section>}
    <section>
      <div className="row"><h3>{t('评估区间','Evaluation window')}</h3><Mode mode={e.scope.evaluationMode}/></div>
      <p className="num">{e.scope.start} → {e.scope.end}</p>
      <div className="row">
        <span>{t('预测期','Horizon')} {e.scope.horizon} {t('分钟','min')}</span>
        {e.kind==='event' && <>
          <span>{t('跌幅阈值','Drop threshold')} {pct(e.dropThreshold,4)}</span>
          <span>{t('冷却','Cooldown')} {e.cooldown?t('是','On'):t('否','Off')}</span>
          {r && 'condition' in r && <span>{t('目标字段','Target field')} {r.condition.targetField}</span>}
        </>}
      </div>
    </section>
    {r && ('condition' in r ? <EventResults result={r}/> : <>
      <section>
        <div className="row">
          <span>{t('相对原时段','Relative to source')} · {overlap[r.overlap]}</span>
          <span>{t('评估范围','Scope')} · {scope[r.scopeMatch]}</span>
        </div>
        {r.controlDirectionSource && <p>{t('对照方向沿用原标的集','Control directions use the original universe')}</p>}
        <Results value={r}/>
      </section>
      <section>
        <h2>{t('对照结果','Comparisons')}</h2>
        {r.comparison.comparisons.map((c,i)=><div key={i} className="fl-benchmark">
          <div className="row">
            {c.referenceKind==='baseline' && /^(local|public):/.test(c.referenceId)
              ? <a href={link('factors',c.referenceId)}>{c.referenceId}</a>:<strong>{c.referenceId}</strong>}
            <Status value={c.status}/>
          </div>
          <p className="num">Δ IC {fmt(c.delta?.ic,6)} · Δ Rank IC {fmt(c.delta?.rank_ic,6)}</p>
          {c.reason && <p>{c.reason}</p>}
          <Details title={t('配对明细','Matched samples')}><Fields value={c}/></Details>
        </div>)}
        <Details title={t('各项独立评分','Standalone scores')}><Fields value={r.comparison.standalone}/></Details>
      </section>
    </>)}
    {e.previousMeasurement && <a href={link('evaluations',e.previousMeasurement.id)}>
      {t('上次评估','Previous evaluation')} · {e.previousMeasurement.content==='same'?t('数据相同','Same data'):t('数据有变化','Data changed')}</a>}
    <Details title={t('评估范围','Evaluation scope')}><Fields value={e.scope}/></Details>
    {e.snapshot && <Details title={t('数据快照','Snapshot')}><Fields value={e.snapshot}/></Details>}
    {e.exposure && <Details title={t('与历史区间的重叠','Historical overlap')}><Fields value={e.exposure}/></Details>}
  </article>;
}

function Search({query,update,placeholder}:{query:string,update:(q:string)=>void,placeholder:string}) {
  const [value,setValue] = useState(query);
  useEffect(()=>setValue(query),[query]);
  useEffect(()=>{
    if(value.trim()===query)return;
    const timer=setTimeout(()=>update(value.trim()),250);
    return ()=>clearTimeout(timer);
  },[query,value,update]);
  return <label className="fl-search">
    <Icon name="search" size={17}/>
    <input type="search" value={value} onChange={e=>setValue(e.target.value)} aria-label={placeholder} placeholder={placeholder}/>
  </label>;
}

function ListItem({item}: {item:FactorSummary|Summary}) {
  const {t} = useLang();
  if ('kind' in item) return <>
    <div className="fl-title">
      <strong>{item.kind==='factor'?t('因子评估','Factor evaluation'):t('事件评估','Event evaluation')}</strong>
      <Status value={item.status}/>
    </div>
    <span className="muted small">{stamp(item.created)} · {short(item.id)}</span>
    {item.revisionId && <span className="num small fl-preview">{item.revisionId}</span>}
  </>;
  return <>
    <div className="fl-title"><strong>{item.name}</strong><Status value={item.validation}/></div>
    <div className="row small muted"><Mode mode={item.evaluationMode}/> · {item.origin==='public'?t('公开','Public'):t('本地','Local')}
      {item.runId && <span className="num">{short(item.runId)} · {item.revisionId}</span>}
    </div>
    <code className="fl-preview">{item.formula}</code>
  </>;
}

export default function Factors({parts:[page,id],query}:PageProps) {
  const {t} = useLang();
  const mobile=useMobile(), evaluations=page==='evaluations';
  const q=query.get('q')??'', status=query.get('status')??'', kind=query.get('kind')??'';
  const suffix=query.size?'?'+query.toString():'';
  const list=useApi<ReturnType<typeof searchFactorLibrary>>(evaluations?null:'/api/factor-library'+suffix);
  const records=useApi<Summary[]>(evaluations?'/api/evaluations':null,rows=>rows.some(pending)?4000:0);
  const result=evaluations ? records.data && evaluationsPage(records.data,query) : list.data;
  const {entries,offset=0,total,limit=50}=result??{};
  const selected=id || (!mobile?entries?.[0]?.id:undefined);
  const factor=useApi<Factor>(!evaluations && selected?'/api/factor-library/'+encodeURIComponent(selected):null,
    data=>data.measurements.some(pending)?4000:0);
  const record=useApi<Evaluation>(evaluations && selected?'/api/evaluations/'+encodeURIComponent(selected):null,
    data=>pending(data)?4000:0);
  const index=evaluations?records:list;
  const detail=evaluations?record:factor;
  const tab=evaluations?t('评估记录','Evaluations'):t('因子版本','Revisions');
  const change=(key:string,value:string)=>{
    const next=new URLSearchParams(query);
    next.delete('offset');
    if(value)next.set(key,value);else next.delete(key);
    location.replace(link(page)+(next.size?'?'+next.toString():''));
  };
  const filtered=Boolean(query.size);
  const noRows=!entries?.length && !index.error && !index.loading && !selected;
  const refreshButton=<button className="ghost" onClick={()=>{index.reload();detail.reload()}} aria-label={t('刷新','Refresh')} title={t('刷新','Refresh')}>
    <Icon name="refresh" size={16}/>
  </button>;
  return <div className="page fl-page">
    {mobile && id ?
      <div className="page-head"><Back href={link(page)+suffix}>{tab}</Back>{refreshButton}</div> :
      <div className="page-head">
        <div className="fl-heading">
          <h1>{t('因子库','Factor library')}</h1>
          <nav className="tabs" aria-label={t('因子库视图','Factor library views')}>
            <a href={link('factors')} aria-current={!evaluations?'page':undefined}>{t('因子版本','Revisions')}</a>
            <a href={link('evaluations')} aria-current={evaluations?'page':undefined}>{t('评估记录','Evaluations')}</a>
          </nav>
        </div>
        {refreshButton}
      </div>}
    <div className="fl-workspace">
      {(!mobile || !id) && <aside className="fl-index" aria-label={tab}>
        <Search key={page} query={q} update={value=>change('q',value)}
          placeholder={evaluations?t('搜索评估或版本 ID','Evaluation or revision ID'):t('搜索名称、公式、字段或 ID','Name, formula, field or ID')}/>
        <div className="fl-controls">
          {evaluations ? <>
            <Filter label={t('全部类型','All types')} value={kind} change={v=>change('kind',v)}
              options={{factor:t('因子','Factor'),event:t('事件','Event')}}/>
            <Filter label={t('全部状态','All statuses')} value={status} change={v=>change('status',v)}
              options={{queued:t('排队中','Queued'),running:t('运行中','Running'),completed:t('已完成','Completed'),failed:t('失败','Failed')}}/>
          </> : <>
            <Filter label={t('全部来源','All sources')} value={query.get('origin')??''} change={v=>change('origin',v)}
              options={{public:t('公开','Public'),local:t('本地','Local')}}/>
            <Filter label={t('全部状态','All statuses')} value={query.get('validation')??''} change={v=>change('validation',v)}
              options={{draft:t('草稿','Draft'),evaluated:t('已评估','Evaluated'),eligible:t('符合条件','Eligible'),failed:t('失败','Failed')}}/>
          </>}
        </div>
        <div className="fl-summary row small muted">
          {total!=null && <span aria-live="polite">{fmt(total)} {evaluations?t('条评估',total===1?'evaluation':'evaluations'):t('个版本',total===1?'revision':'revisions')}</span>}
          {filtered && <a href={link(page)}>{t('清除筛选','Clear filters')}</a>}
          {(offset>0 || (total??0)>limit) && <div className="row">
            <button className="ghost" disabled={!offset} aria-label={t('上一页','Previous page')} onClick={()=>change('offset',offset>limit?String(offset-limit):'')}><Icon name="left" size={15}/></button>
            {Math.floor(offset/limit)+1} / {Math.ceil((total??0)/limit)}
            <button className="ghost" disabled={offset+limit>=(total??0)} aria-label={t('下一页','Next page')} onClick={()=>change('offset',String(offset+limit))}><Icon name="chevron" size={15}/></button>
          </div>}
        </div>
        {index.error ? <Notice error={index.error} retry={index.reload}/> : !entries && <Notice loading/>}
        <div className="fl-list">
          {entries?.map(row=><a key={row.id} href={link(page,row.id)+suffix} aria-current={row.id===selected?'page':undefined}>
            <ListItem item={row}/>
          </a>)}
        </div>
      </aside>}
      {noRows ? (filtered ? <Empty icon="search" title={t('没有匹配结果','No matches')}>{t('换个关键词或清除筛选。','Try a different search or clear the filters.')}</Empty> :
        evaluations ? <Empty icon="chart" title={t('暂无评估记录','No evaluations yet')}>{t('通过代理提交因子或事件评估后，可在此查看进度与结果。','Submit a factor or event evaluation through the agent to see its progress and results here.')}</Empty> :
        <Empty icon="factors" title={t('暂无因子','No revisions yet')}>{t('新的因子版本将在研究过程中加入。','New revisions will appear as research progresses.')}</Empty>) :
        selected && <div className="fl-reading" key={selected}>
          {detail.error ? <Notice error={detail.error} retry={detail.reload}/> :
            record.data ? <Measurement record={record.data}/> :
            factor.data ? <Definition entry={factor.data}/> : <Notice loading/>}
        </div>}
    </div>
  </div>;
}
