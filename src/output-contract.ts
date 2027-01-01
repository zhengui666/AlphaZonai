import {z} from 'zod';
const text=z.string(),strings=z.array(text),optionalText=text.nullable();
const decision=z.strictObject({
  action:z.enum(['keep','adjust','insufficient']),reason:text,refs:strings,uncertainty:optionalText,nextStep:optionalText,
}).nullable();

// Codex requires every property, including unused ones, in the wire format.
export const studyDiagnosis=z.strictObject({
  action:z.enum(['improve','keep','stop']),
  diagnosis:text,topic:z.enum(['bid ask spread','transaction costs','market impact','liquidity','price reversal',
    'price momentum','volatility regimes','market microstructure','portfolio diversification','signal decay',
    'factor attribution','market exposure','selection bias','matched controls','missing data','time alignment',
    'option skew','implied volatility','volatility surface','term structure','variance risk premium',
    'order flow','order book imbalance','liquidity shocks','intraday seasonality','event studies',
    'cross sectional dispersion','factor interactions','nonlinear signals','regime changes','carry','basis']),
});
export const parentDiagnosis=studyDiagnosis.omit({action:true});
const inspect=z.enum(['none','candidate','baseline','both']);
export const diagnosticChoice=studyDiagnosis.extend({inspect:inspect.optional()});
export const paperNotes=z.strictObject({formula:text,market:text,costs:text,section:text,mechanism:text});
export const studyPlan=z.strictObject({plan:text.trim().min(1)});
export const openPlan=studyPlan.extend({next:z.enum(['generate','conclude'])});
export const studyLiterature=z.strictObject({
  synthesis:text,
  notes:z.array(paperNotes.extend({paperId:text})),
});
const reference=z.strictObject({section:text,application:text});
export const nativeFactor=z.strictObject({
  title:text,source:text,hypothesis:text,
  references:z.array(reference.extend({paperId:text})),
});
export const verdict=z.strictObject({outcome:z.enum(['pass','fail','insufficient']),reason:text.trim().min(1)});
export const selection=z.strictObject({selected:z.int().min(-1),reason:text.trim().min(1)});
export const branches=z.strictObject({hypotheses:z.array(text.trim().min(1))});
const contracts={
  'study-verdict':verdict,
  'study-selection':selection,
  'study-branches':branches,
  factor:nativeFactor,
  translation:z.strictObject({texts:strings}),
  'study-plan':studyPlan,
  'study-literature':studyLiterature,
  'study-diagnosis':studyDiagnosis,
  'review-question':z.strictObject({answer:text,refs:strings,limitations:optionalText,actions:optionalText}),
  'review-diagnosis':z.strictObject({findings:z.array(z.strictObject({observation:text,refs:strings,uncertainty:optionalText}))}),
  'review-decision':z.strictObject({strategy:decision,portfolio:decision,parameters:decision}),
};

export type AgentPurpose=keyof typeof contracts;

// Native cash amounts and nanosecond timestamps are strings. Preserve their precision and keep identifiers out of prose.
function numericStringPath(key:string,path:string){
  if(key==='comparison')return /^\/(net|quoteSidePnl|spreadCost|commission)Delta$/.test(path)
    ||/^\/fillOverlap\/equityBuys\/(baseline|candidate)\/(totalUsd|sharedUsd)$/.test(path);
  return /^\/\d+\/costs\/pnl\/(net|beforeFees|quoteSidePnl|commission|spreadCost|fillVsQuoteCost|roundingCost)$/.test(path)
    ||/^\/\d+\/costs\/(openingBalance|closingBalance|commission|cashEffect|dailyEquityAssessmentsUsd|baseCommissionUsd)$/.test(path)
    ||/^\/\d+\/costs\/(bySelection\/(fullyPriced|missingMarks|unmatched)|missingMarkExamples\/\d+\/basket)\/(shares|net|beforeFees|commission|paidMarkUsd)$/.test(path)
    ||/^\/\d+\/costs\/(examples|missingMarkExamples)\/\d+\/([^/]+\/)*(price|quantity|commission|bought|bid|ask|eventNs|receiptNs|submitNs|fillNs|decisionNs|plannedExitNs)$/.test(path)
    ||/^\/\d+\/execution\/(feeUsd|dailyEquityAssessmentsUsd|maxEntrySideSpreadBp|maxEntrySpreadBp|minEntryDepthUsd|ticketCapUsd|unsettledUsd|reservedUsd|peakCollateralUsd|entryCashFraction|leverage|peakBuyingPowerUsd|retryNs|orderLatencyNs|maxAgeNs|closeSlotsNs\/\d+\/\d+)$/.test(path)
    ||/^\/\d+\/execution\/feeSchedule\/(rate|minimum|capFraction|commission|secSellNotionalRate|tafPerShare|catPerShare|catPerEquivalentShare|orfPerContract|occPerContract)$/.test(path)
    ||/^\/\d+\/factor\/.*(?:Usd|_usd|Shares|_shares|Contracts|_contracts)(?:Per[A-Z]\w*|_per_\w+)?$/.test(path)
    ||/^\/\d+\/factor\/(signal_inputs\/available_ns|examples\/\d+\/(atNs|exitNs|scores\/[^/]+))$/.test(path)
    ||/^\/\d+\/rank\/examples\/\d+\/(atNs|exitNs|marks\/\d+\/(score|entryAsk|exitBid|entryBid|exitAsk|exitReceiptNs))$/.test(path)
    ||/^\/\d+\/icSamples\/(askToBid|bidToAsk)\/(firstAtNs|lastAtNs|firstHorizonNs)$/.test(path)
    ||/^\/\d+\/sessions\/(openingBalance|latestBalance|maxFillExposure|netPnl|monthly\/\d+\/netPnl|stability\/(blocks\/\d+\/netPnl|worstBlockNet|netExBestDay))$/.test(path);
}

function quoteNumbers(text:string,data:Record<string,unknown>){
  return text.replace(/\{\{\/(feedback|comparison)(\/[^{}\r\n]+)\}\}/g,(_,key,path)=>{
    let value=data[key];
    for(const part of path.slice(1).split('/')){
      if(!value||typeof value!=='object'||!Object.hasOwn(value,part))return 'unavailable';
      value=(value as Record<string,unknown>)[part];
    }
    if(typeof value==='string'&&/^\d{4}-\d{2}-\d{2}$/.test(value))return value;
    // Custom Actor reports also serialize Decimals, with names chosen by the author.
    const decimal=key==='feedback'&&/^\/\d+\/factor\//.test(path)&&typeof value==='string'&&/[.eE]/.test(value);
    if(typeof value==='string'&&(decimal||numericStringPath(key,path))){
      if(/^-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?$/.test(value))return value;
      // EqualRanks preserves the exact Fraction in each selected mark.
      if((path.endsWith('/score')||path.includes('/scores/'))&&/^-?\d+\/[1-9]\d*$/.test(value))return value;
    }
    return typeof value==='number'?String(value):'unavailable';
  });
}

function studyResponse(purpose:AgentPurpose,prompt?:string){
  if(!prompt)return;
  if(purpose==='study-plan'&&JSON.parse(prompt).canConclude)return openPlan;
  if(purpose==='study-diagnosis'){
    const data=JSON.parse(prompt),{feedback}=data;
    const solo=feedback?.length===1&&feedback[0].role==='candidate';
    const base=solo?studyDiagnosis.extend({action:studyDiagnosis.shape.action.exclude(['keep'])}):studyDiagnosis;
    const schema=data.parents?.length?parentDiagnosis:data.canInspect?
      base.extend({inspect:solo?inspect.exclude(['baseline','both']):inspect}):base;
    return schema.transform(x=>({...x,diagnosis:quoteNumbers(x.diagnosis,data)}));
  }
  if(purpose!=='study-literature'&&purpose!=='factor')return;
  const {literature=[],repair}=JSON.parse(prompt) as {
    literature:{id:string;notes?:unknown}[];repair?:Partial<z.infer<typeof nativeFactor>>;
  };
  if(purpose==='study-literature'){
    const fresh=literature.filter(p=>!p.notes);
    return z.strictObject({
      synthesis:text.trim().min(1),relevance:z.array(text.trim().min(1)).length(literature.length),notes:z.array(paperNotes).length(fresh.length),
    }).transform(({synthesis,relevance,notes})=>({
      synthesis:[synthesis,...relevance.map((line,i)=>'['+literature[i].id+'] '+line)].join('\n'),
      notes:notes.map((note,i)=>({paperId:fresh[i].id,...note})),
    }));
  }
  if(repair?.title&&repair.hypothesis&&repair.references){
    const {title,hypothesis,references}=repair;
    return nativeFactor.pick({source:true}).transform(({source})=>({title,source,hypothesis,references}));
  }
  return nativeFactor.extend({references:z.array(reference.nullable()).length(literature.length)})
    .transform(({references,...factor})=>({...factor,
      references:references.flatMap((ref,i)=>ref?[{paperId:literature[i].id,...ref}]:[]),
    }));
}

export function outputContract(purpose:AgentPurpose,prompt?:string){
  const contract=studyResponse(purpose,prompt)??contracts[purpose];
  const {$schema,...schema}=z.toJSONSchema(contract,{io:'input'});
  return {schema,decode(answer:string){
    const reply=JSON.parse(answer);
    if(purpose==='study-diagnosis'&&reply&&typeof reply==='object'){
      // Saved manual refinements may still include an unused action.
      if(!schema.properties?.action)delete reply.action;
      else if(prompt===undefined&&!('action' in reply))reply.action='improve';
    }
    const value=contract.parse(reply);
    return JSON.stringify(value,(_,item)=>item===null?undefined:item);
  }};
}
