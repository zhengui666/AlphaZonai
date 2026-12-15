// UTC dates, exclusive end. Round only the boundaries so no date is reused or lost.
export function researchWindow(start:string,end:string,generations:number,index=0){
  const first=Date.parse(start),days=(Date.parse(end)-first)/86400000;
  if(!Number.isSafeInteger(generations)||generations<1||!Number.isInteger(days)||days<generations)
    throw Error('STUDY_RESEARCH_DATES');
  const boundary=(i:number)=>new Date(first+Math.floor(days*i/generations)*86400000).toISOString().slice(0,10);
  return {start:boundary(index),end:boundary(index+1)};
}
