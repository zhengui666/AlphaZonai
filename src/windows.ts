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

export function developmentWindow(start:string,end:string,generations:number,dates?:string[]){
  const rounds=Array.from({length:generations},(_,i)=>{
    const w=researchWindow(start,end,generations,i,dates);
    return {...w,sessions:dates?.filter(d=>w.start<=d&&d<w.end).length};
  });
  return {start,end,rounds};
}

type PortfolioCalendar={validationStart?:string;holdoutStart?:string;stability?:{minActiveDaysPerBlock:number}};
export function portfolioDates(start:string,end:string,dates:string[],rounds:number,search:PortfolioCalendar){
  const days=dates.filter(d=>start<=d&&d<end);
  const validationStart=search.validationStart??days[Math.floor(days.length*.6)];
  const holdoutStart=search.holdoutStart??days[Math.floor(days.length*.8)];
  const validation=days.indexOf(validationStart),holdout=days.indexOf(holdoutStart);
  const required=search.stability?3*search.stability.minActiveDaysPerBlock:1;
  if(validation<rounds||holdout-validation<required||days.length-holdout<required)throw Error('STUDY_RESEARCH_DATES');
  return {validationStart,holdoutStart};
}

// Roles refer to 1-based positions within the selected portfolio.
export function holdoutGroups(factors:string[],rankWeights:number[]|undefined,controls:readonly string[]){
  const groups:{factors:string[];rankWeights?:number[];roles:string[]}[]=[];
  if(factors.length<2)return groups;
  const members=controls.includes('members');
  if(members)factors.forEach((id,i)=>groups.push({factors:[id],roles:['member:'+(i+1)]}));
  if(controls.includes('leaveOneOut'))factors.forEach((_,i)=>{
    const role='leaveOneOut:'+(i+1);
    if(members&&factors.length===2){
      groups[1-i].roles.push(role);
      return;
    }
    const keep=(_:unknown,j:number)=>i!==j;
    groups.push({factors:factors.filter(keep),roles:[role],
      ...(rankWeights&&factors.length>2?{rankWeights:rankWeights.filter(keep)}:{})});
  });
  if(controls.includes('equalWeight')&&rankWeights?.some(w=>w!==rankWeights[0]))
    groups.push({factors,roles:['equalWeight']});
  return groups;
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

export function scheduledWindows(start:string,end:string,rounds:number,days:string[],search?:PortfolioCalendar) {
  const split = search && portfolioDates(start,end,days,rounds,search)
  const stages = developmentWindow(start,split?.validationStart ?? end,rounds,days).rounds
  if (split) {
    const {validationStart,holdoutStart}=split
    stages.push({start:validationStart,end:holdoutStart,sessions:days.filter(d=>validationStart<=d && d<holdoutStart).length},
      {start:holdoutStart,end,sessions:days.filter(d=>holdoutStart<=d && d<end).length})
  }
  return stages
}
