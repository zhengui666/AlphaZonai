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
