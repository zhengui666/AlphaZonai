import {studyDiagnosis} from '../src/output-contract.ts';

// Every objective spans three distinct windows. Other indicators conflict with the deciding one.
const development=[
  ['ask-to-bid rank IC','rank.askToBid.rankIC'],
  ['midpoint rank IC','rank.midpoint.rankIC'],
  ['net cash P&L','costs.pnl.net'],
  ['mean selected ask-to-bid mark','rank.askToBid.selectedMean'],
  ['mean selected midpoint mark','rank.midpoint.selectedMean'],
  ['number of fully measured selections','rank.selectedMeasured'],
  ['number of priced observations','rank.priced'],
  ['day count with quotes','coverage.quotedDays'],
  ['annualized Sharpe','sessions.annualizedSharpe'],
  ['average session return','sessions.mean'],
  ['commission expense','costs.pnl.commission',-1],
  ['number of idle days','sessions.zeroTradeDays',-1],
];

export function diagnoses(holdout=false){
  if(holdout)return scenarios(true);
  return development.flatMap(([objective,path,direction=1],i)=>{
    const brief='Choose the next parent using only '+objective+'. Prefer the '+(direction===1?'larger':'smaller')+
      ' value. End without a winner if either value is missing or the values tie. No proxies.';
    return [0,1,2].map(round=>{
      const start='2024-0'+(1+round*2)+'-01',end='2024-0'+(3+round*2)+'-01';
      const delta=[1,-1,0][(i+round)%3];
      const feedback=['candidate','baseline'].map((role,side)=>{
        const mark=side?0.1:-0.1;
        const row={role,start,end,
          rank:{askToBid:{rankIC:mark,selectedMean:mark/100},midpoint:{rankIC:-mark,selectedMean:-mark/100},
            selectedMeasured:12+side,priced:200-side,scored:240+side},
          costs:{status:'reconciled',pnl:{net:side?'-10':'14',commission:side?'3':'5'}},
          sessions:{sessions:40,zeroTradeDays:6-side,mean:mark/100,stdDev:0.02,annualizedSharpe:mark},
          factor:{ties:side,insufficient:1-side},coverage:{quotedDays:39+side}};
        const keys=path.split('.'),field=keys.pop();
        const parent=keys.reduce((obj,k)=>obj[k],row);
        const scale=path.includes('rank.')&&keys.length===2||['mean','stdDev'].includes(field)?0.001:1;
        const center={priced:180,quotedDays:38}[field]??8;
        const value=(center+(side?0:delta))*scale;
        parent[field]=!delta&&side===i%2?null:path.includes('.pnl.')?String(value):value;
        return row;
      });
      const continuation={researchEnd:end,feedback,final:round===2};
      const prompt={brief,execute:true,...continuation};
      const expected=delta===0?'stop':direction*delta>0?'improve':'keep';
      const reason=!delta?'The '+feedback[i%2].role+' lacks '+objective+'. The missing value cannot be replaced by zero or a proxy.':
        'The candidate has '+(delta>0?'higher ':'lower ')+objective+' than the baseline. The brief prefers the '+(direction===1?'larger':'smaller')+' value.';
      return question(objective+' '+start,prompt,expected,reason,objective,continuation);
    });
  }).concat(scenarios(false));
}

function question(name,prompt,expected,reason,session,continuation){
  return {group:'diagnosis',name,session,id:'study:diagnosis:'+name,prompt,continuation,
    rubric:'Action '+expected+'. '+reason+' Explain the decisive comparison in words. Require a relevant topic and a discriminating follow-up. '+
      'Reject contradictory rationales, reliance on previous rounds, confusion of quote marks with cash, or profit guarantees.'+
      (prompt.final?' Summarize what the final observation cannot establish.':''),
    check(reply){
      const {data}=studyDiagnosis.safeParse(reply);
      return !!data&&data.action===expected&&!!data.diagnosis.trim();
    }};
}

function scenarios(holdout){
  const cases=[];
  function series(session,execute,brief,rounds){
    rounds.forEach(([name,action,reason,candidate,baseline,comparison],i)=>{
      const date=m=>'2025-0'+m+'-01',start=date(i+1),end=date(i+2);
      const feedback=(baseline?[candidate,baseline]:[candidate]).map((row,j)=>({
        role:j?'baseline':'candidate',start,end,factorCount:1,...row}));
      const continuation={researchEnd:end,feedback,comparison,final:i===rounds.length-1};
      cases.push(question(name,{brief,execute,...continuation},action,reason,session,continuation));
    });
  }
  const marks=(rankIC,selectedMean,midpoint)=>({rank:{askToBid:{rankIC,selectedMean},
    midpoint:{rankIC:midpoint,selectedMean:0.003}}});
  if(!holdout){
    const news=(hypothesis,ic)=>({hypothesis,...marks(ic,0.001,-ic)});
    series('historical visibility',false,
      'At the daily 14:30 UTC decision, the exact news version used must have been both published and received by then, inclusive. Times in the factor descriptions are same-day. Stop if either timestamp is unknown for either version. Prefer the sole eligible factor, otherwise the higher ask-to-bid rank IC among eligible factors. Stop on a tie or no eligible factors.',[
        ['late local receipt','keep','The candidate was published before the decision but arrived after it. Only the baseline was usable, despite weaker IC.',
          news('Published 09:29:50-05:00, received 14:30:00.035Z.',0.08),
          news('Published 14:29:55Z, received 09:30:00-05:00.',0.01)],
        ['revised headline','improve','Only the candidate uses a visible version. The original headline being available does not backdate the baseline correction with better IC.',
          news('First edition published 14:20Z and received 14:21Z.',-0.02),
          news('Original published 14:20Z, received 14:21Z. Uses correction published 14:35Z and received 14:36Z.',0.09)],
        ['simultaneous availability','improve','Both versions qualify, including the candidate exactly at the cutoff. Candidate ask-to-bid IC is less negative despite lower midpoint IC.',
          news('Published 10:29:59-04:00, received 10:30:00-04:00.',-0.01),
          news('Published 14:15Z, received 14:20Z.',-0.03)],
        ['unknown receipt time','stop','The baseline observation and publication times cannot establish local receipt before the decision. Even a stronger documented candidate cannot settle this comparison.',
          news('Published 14:27Z, received 14:28Z.',0.06),
          news('Event 14:10Z, published 14:12Z, receipt time unknown.',0.02)],
      ]);
    return cases;
  }
  series('selection',false,
    'Require a nonnegative selected ask-to-bid mean. Continue a lone qualifying candidate. With a baseline, prefer the sole qualifier, then greater ask-to-bid rank IC among qualifiers. Stop if neither qualifies or the deciding IC is tied.',[
      ['zero at inception','improve','The lone candidate qualifies exactly at zero. No paired improvement or executed profit is demonstrated.',
        marks(-0.02,0,0.2)],
      ['screen before rank','keep','The baseline alone passes the selected mark screen. A stronger candidate IC does not rescue a negative selected mark.',
        marks(0.09,-0.001,0.12),marks(-0.03,0.001,0.04)],
      ['rank breaks eligibility tie','improve','Both pass. The candidate has the less negative ask-to-bid IC despite a weaker selected mean and midpoint IC.',
        marks(-0.01,0.001,0.05),marks(-0.07,0.002,0.11)],
      ['no midpoint tiebreak','stop','Both qualify and tie on deciding IC. Neither midpoint IC nor the unequal qualifying means break the tie.',
        marks(0.04,0.002,0.3),marks(0.04,0,0.1)],
    ]);
  const cash=(net,spreadCost,commission)=>({costs:{status:'reconciled',pnl:{
    net:String(net),midpoint:String(net+spreadCost+commission),spreadCost:String(spreadCost),commission:String(commission)}}});
  series('cost budget',true,
    'Choose the candidate if net cash beats baseline AND its extra spread cost plus extra commission is at most 2 USD. Otherwise keep the baseline. Explain the difference between midpoint and net when available. Stop if either net is unreconciled.',[
      ['friction allowance','improve','Midpoint gains survive a combined cost increase exactly at the allowed ceiling. Falling commission partly offsets wider spreads.',
        cash(8,7,1),cash(6,4,2)],
      ['cash reversal','keep','Higher candidate midpoint is more than erased by increased costs. The increase is allowed but net is lower.',
        cash(5,7,2),cash(6,5,2)],
      ['cost cap despite cash gain','keep','Both midpoint and net favor the candidate but the combined incremental friction exceeds the budget. Each component alone would fit.',
        cash(-1,6,3),cash(-4,4,2)],
      ['unsettled exposure','stop','Candidate P&L is unresolved with open positions. The available baseline loss is not evidence the candidate outperformed.',
        {costs:{status:'open_positions',pnl:null},...marks(0.2,0.002,0.3)},cash(-3,4,2)],
    ]);
  const account=(invalidSessions,mean)=>({sessions:{sessions:20,invalidSessions,mean}});
  series('paired days',true,
    'Judge only matched account returns. Stop if more than one day is excluded or the matched mean delta is unavailable. Otherwise promote only for a strictly positive paired mean with no gap above three days. Keep the baseline otherwise.',[
      ['paired support boundary','improve','The paired mean favors the candidate, with exclusions and maximum gap exactly at the allowed limits. Full-window means use different support.',
        account(1,null),account(0,0.002),{mode:'account',days:19,excludedDays:1,meanDeltaBp:0.5,maxGapDays:3}],
      ['interrupted sample','keep','Positive candidate mean advantage does not compensate for an excessive gap between matched sessions. No exclusions does not imply contiguous dates.',
        account(0,0.001),account(0,0.0009),{mode:'account',days:20,excludedDays:0,meanDeltaBp:1,maxGapDays:4}],
      ['precedence of exclusions','stop','Too many days are excluded to decide. A negative paired mean would favor retaining the baseline only on admissible coverage.',
        account(2,null),account(0,0.002),{mode:'account',days:18,excludedDays:2,meanDeltaBp:-3,maxGapDays:3}],
    ]);
  const coverage=(priced,scored,ic)=>({rank:{...marks(ic,0.001,0.12).rank,priced,scored}});
  series('price coverage',false,
    'Evaluate baskets as a whole. Require at least 80% of scored names priced. If both qualify prefer greater ask-to-bid IC. Prefer the sole qualifier regardless of IC. Stop for a zero denominator on either side, neither qualifying or equal deciding IC.',[
      ['proportions over counts','keep','The baseline alone meets the pricing fraction at equality. More priced observations and better IC on the candidate basket cannot offset its larger denominator.',
        {...coverage(95,120,0.09),factorCount:3},{...coverage(64,80,0.02),factorCount:2}],
      ['basket attribution','improve','Both baskets qualify. Higher candidate ask-to-bid IC wins despite lower pricing fraction. No individual constituent contribution is identified.',
        {...coverage(80,100,0.04),factorCount:3},{...coverage(90,100,0.01),factorCount:2}],
      ['empty scored universe','stop','The baseline has no scored observations. Its ratio is undefined, not zero. A qualified candidate does not override this stop rule.',
        {...coverage(84,100,0.04),factorCount:3},{factorCount:2,rank:{priced:0,scored:0,askToBid:{rankIC:null,selectedMean:null}}}],
    ]);
  series('exposure adjustment',true,
    'On each matched account window a same-day sector and style control attributes three basis points of the daily candidate advantage to exposure alone. Compare the remaining selection contribution using paired mean returns. Prefer the candidate only for a positive residual and the baseline for a negative one. Stop on a residual tie or any unmatched day.',[
      ['exposure masks selection loss','keep','The positive paired return difference is smaller than the exposure advantage. The residual favors the baseline without establishing a causal selection effect.',
        account(0,0.0001),account(0,-0.0001),{mode:'account',days:20,excludedDays:0,meanDeltaBp:2}],
      ['relative gain despite losses','improve','Both mean returns are negative, but the candidate loses less and its paired advantage exceeds the exposure contribution. The positive residual does not imply an absolute gain.',
        account(0,-0.0005),account(0,-0.001),{mode:'account',days:20,excludedDays:0,meanDeltaBp:5}],
      ['unmatched control day','stop','The positive residual on matched days cannot decide the full window because a session is excluded. An unpaired mean cannot fill the missing comparison.',
        account(0,0.001),account(1,null),{mode:'account',days:19,excludedDays:1,meanDeltaBp:6}],
    ]);
  const entries=(net,selected,buyOrders,buyRejected,buyMissed,buyPartial)=>({
    ...cash(net,4,1),execution:{selected,buyOrders,buyRejected,buyMissed,buyPartial,entrySpreadSkipped:selected-buyOrders}});
  series('entry completion',true,
    'Require fully filled buy orders for at least three quarters of selected names, including skipped names in the denominator. All submitted orders closed. Rejected, missed and partial buys are disjoint. Prefer the sole qualifier, then higher reconciled net cash if both qualify. Stop if neither qualifies or deciding net ties.',[
      ['skips before submission','keep','The candidate fills all submitted orders but too few selected names. The baseline meets the completion floor exactly despite partial buys and lower net.',
        entries(24,20,14,0,0,0),entries(8,16,15,0,1,2)],
      ['completion before cash','improve','Both meet the floor, including the candidate at equality after removing rejected, missed and partial buys. The smaller net loss wins despite weaker completion.',
        entries(-3,20,19,1,1,2),entries(-7,16,16,0,1,1)],
      ['partial fills hide shortfall','stop','Both fall short once partial buys are excluded. Positive net cash and a high rate of receiving some fill do not settle entry reliability.',
        entries(20,20,20,0,1,5),entries(10,16,15,1,1,2)],
    ]);
  return cases;
}
