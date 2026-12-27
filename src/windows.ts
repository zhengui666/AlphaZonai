// UTC dates, exclusive end. Round only the boundaries so no date is reused or lost.
export function researchWindow(start:string,end:string,generations:number,index=0,dates?:string[]){
  const sessions=dates?.filter(day=>day>=start&&day<end);
  const first=Date.parse(start),days=sessions?.length??(Date.parse(end)-first)/86400000;
  if(!Number.isSafeInteger(generations)||generations<1||!Number.isInteger(days)||days<generations)
    throw Error('STUDY_RESEARCH_DATES');
  const boundary=(i:number)=>{
    if(i===0)return start;
    if(i===generations)return end;
    const offset=Math.floor(days*i/generations);
    return sessions?sessions[offset]:new Date(first+offset*86400000).toISOString().slice(0,10);
  };
  return {start:boundary(index),end:boundary(index+1)};
}

export function portfolioDates(start:string,end:string,dates:string[],rounds:number,
  search:{validationStart?:string;holdoutStart?:string}){
  const days=dates.filter(d=>start<=d&&d<end);
  const validationStart=search.validationStart??days[Math.floor(days.length*.6)];
  const holdoutStart=search.holdoutStart??days[Math.floor(days.length*.8)];
  if(!days.includes(validationStart)||!days.includes(holdoutStart)||validationStart>=holdoutStart||
    days.indexOf(validationStart)<rounds)throw Error('STUDY_RESEARCH_DATES');
  return {validationStart,holdoutStart};
}

type Schedule = {dates:string[]; inputs?:string[]; observationOnly?:boolean}
export function signalsOnly(target:Omit<Schedule,'dates'>){
  return !!target.observationOnly || (target.inputs?.length===1 && target.inputs[0]==='TradeTick');
}

export function windowError(target:Schedule,start:string,end:string,execute:boolean,rounds?:number){
  if(execute && signalsOnly(target))return 'STRATEGY_PLAN_INVALID';
  const days=target.dates.filter(d=>start<=d && d<end);
  if(target.observationOnly){
    const count=(Date.parse(end)-Date.parse(start))/86400000;
    if(count<=0 || new Set(days).size!==count)return 'STRATEGY_BACKTEST_DATES';
  }
  if(rounds!==undefined){
    try{researchWindow(start,end,rounds,0,days);}catch{return 'STUDY_RESEARCH_DATES';}
  }else if(!days.length)return 'STRATEGY_BACKTEST_DATES';
}
