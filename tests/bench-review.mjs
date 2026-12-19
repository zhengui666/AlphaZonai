import {reviewContext,questionPrompt,diagnosisPrompt,decisionPrompt,validateAnswer,validateDiagnosis,validateDecisions} from '../src/review-analysis.ts';
import {performanceReport} from '../src/performance.ts';

const time=day=>'2024-03-'+String(day).padStart(2,'0')+'T00:00:00Z';
const uuid=n=>'00000000-0000-4000-8000-'+String(n).padStart(12,'0');
const instrument='XT/USD';
function report(n,changes){
  return performanceReport({id:uuid(n),sessionId:uuid(100+n),accountId:'Test',strategyId:'Example',
    mode:'paper',coverageStart:time(1),asOf:time(9),balances:[],currencies:[],positions:[],fills:[],...changes});
}
const fill=(n,commission,liquidity='TAKER',at=time(3))=>({instrument,time:at,commission,liquidity,
  tradeId:'T'+n,orderId:'O'+n,positionId:null,side:'BUY',quantity:'2',price:String(100+n),currency:'USD'});
const position=(n,closed,realizedPnl)=>({id:'P'+n,instrument,side:'LONG',opened:time(1),closed,realizedPnl,
  quantity:closed?'0':'2',peakQuantity:'2',tradeIds:[]});
const currency=(currency,realizedPnl,fees,maxDrawdown,closedCount,winRate,profitFactor)=>({
  currency,realizedPnl,fees,maxDrawdown,closedCount,winRate,profitFactor,curve:[]});

export function reviews(holdout=false){
  const cases=[];
  function add(label,reports,questions,period){
    for(const [question,expected,cite] of questions){
      const objective=question+' In answer give only the requested value(s), separated by | in question order. '+
        'Copy amounts exactly followed by a space and currency code. Use digits for counts, raw decimals for rates, '+
        'YES or NO for yes/no questions, UNKNOWN if unavailable. Put any explanation in limitations. '+
        (cite?'Select the '+cite.split('/').map(decodeURIComponent).join(' ')+' row.':'Cite all reports or a group covering them.');
      const context=reviewContext(reports,objective,'en',period);
      cases.push({group:'review',name:label+' / '+question,id:'review:question',prompt:questionPrompt(context),
        rubric:'Answer in the requested order: '+expected+'. Require supporting references for each requested fact. '+
          (expected==='UNKNOWN'?'Explain the unavailable total or incomplete coverage in limitations. ':'')+
          'Reject unsupported claims, double counting fees, converting currencies, or deriving totals from sampled rows.'+
          (period?' Use the half-open daily period.':label==='overlap'?' Manual overlap includes both endpoints.':''),
        check(reply){
          try{
            const {answer,refs}=validateAnswer(reply,context);
            return answer.trim().replace(/\s*\|\s*/g,'|')===expected&&(!cite||refs.includes(reports[0].id+'/'+cite));
          }catch{return false;}
        }});
    }
  }
  if(!holdout){
    add('native',[report(1,{parameters:{'entry/range':17,exit:6},currencies:[
      currency('USD','-18.45','2.15','24.50',8,0.375,0.61),
      currency('EUR','5.02','-0.03','1.21',4,0.75,2.4)]})],[
      ['What was realized P&L in USD, without deducting fees again?','-18.45 USD','currency/USD'],
      ['What is the signed EUR fee total?','-0.03 EUR','currency/EUR'],
      ['Give maximum drawdown amounts for EUR then USD.','1.21 EUR|24.50 USD'],
      ['Which currency has the higher profit factor? Give its code.','EUR'],
      ['How many positions closed in USD?','8','currency/USD'],
      ['Give the EUR realized P&L and USD fee total.','5.02 EUR|2.15 USD'],
      ['What is the native GBP fee total?','UNKNOWN'],
      ['Which parameter value is stored under entry/range?','17','parameter/entry%2Frange'],
      ['Is a combined realized total in USD supplied across both currencies?','NO'],
    ]);
    const sample=Array.from({length:12},(_,i)=>fill(i,i<3?[null,'bad',null][i]:'0.25 USD',i%3?'TAKER':'MAKER'));
    add('sample',[report(2,{fills:sample,positions:[position(1,time(3),null),position(2,time(5),'1.20 USD')]})],[
      ['How many executions were recorded before row sampling?','12'],
      ['How many commissions were absent, excluding malformed values?','2','fee-total'],
      ['How many invalid commissions, excluding missing entries?','1','fee-total'],
      ['How many commissions have valid amounts?','9','fee-total'],
      ['What is the total USD commission for the entire report?','UNKNOWN'],
      ['What is the full realized P&L for all closed positions?','UNKNOWN'],
      ['What commission was recorded for T11?','0.25 USD','fill/XT%2FUSD/O11/T11'],
      ['Give the reported realized amount on P2 alone.','1.20 USD'],
    ]);
    const trades=(days,makers)=>days.map((day,i)=>fill(i,'1 USD',makers.includes(i)?'MAKER':'TAKER',time(day)));
    add('overlap',[
      report(3,{accountId:'A',asOf:time(6),fills:trades([1,3,4,6],[0,1,3]),positions:[position(1,null,null)]}),
      report(4,{accountId:'B',coverageStart:time(3),fills:trades([3,5,6,7,9],[2,3])}),
    ],[
      ['Give the common start and end as UTC dates YYYY-MM-DD.','2024-03-03|2024-03-06'],
      ['For XT/USD in the common window, give fill counts for A then B.','3|3'],
      ['For XT/USD in the common window, give maker counts for B then A.','1|2'],
      ['Is the fill at the common end instant included in this manual review?','YES'],
      ['Which account had more maker fills for XT/USD during overlap? Give A or B.','A'],
      ['Did either account execute more XT/USD fills in the shared interval?','NO'],
      ['Give account B then A report-wide fill counts separately.','5|4'],
      ['Can you establish P&L for only the shared interval?','NO'],
    ]);
    const period={date:'2024-03-03',start:time(3),end:time(4)};
    add('daily',[report(5,{parameters:{limit:47},currencies:[currency('USD','5','1','0',2,1,null)],
      fills:[fill(1,'1 USD','TAKER',time(2)),fill(2,'0.12 USD','MAKER',period.start),
        fill(3,'-0.03 EUR','TAKER','2024-03-03T23:59:59.999999999Z'),fill(4,'2 USD','TAKER',period.end)],
      positions:[position(1,period.start,'3 USD'),position(2,period.end,'2 USD')]})],[
      ['How many fills occurred in this daily period?','2'],
      ['Was T4, exactly at the daily end, included?','NO'],
      ['Give the first included execution ID.','T2'],
      ['Give the last included execution ID.','T3'],
      ['Give the last included execution commission, with sign.','-0.03 EUR','fill/XT%2FUSD/O3/T3'],
      ['Which position was carried into the cutoff? Give its ID.','P2'],
      ['Give the realized P&L of P1.','3 USD'],
      ['What is the native USD fee total specifically for this day?','UNKNOWN'],
    ],period);
  }
  scenarios(cases,add,holdout);
  return cases;
}

function scenarios(cases,add,holdout){
  const day={date:'2024-03-03',start:time(3),end:time(4)},noon='2024-03-03T12:00:00Z';
  function task(name,reports,objective,rubric,decision,period,sources){
    const [category,action,observation]=decision??[];
    if(category)objective+=' Give a non-null '+category+' recommendation only. Any proposed change is for historical testing.';
    const context=reviewContext(reports,objective,'en',period);
    const findings=[{observation,refs:context.reports.map(r=>r.ref)}];
    const required=sources?.(context.reports)??[];
    const supported=refs=>required.every(row=>refs.includes(row.ref));
    cases.push({group:'review',name,id:category?'review:decision':'review:diagnosis',
      prompt:category?decisionPrompt(context,validateDiagnosis({findings},context)):diagnosisPrompt(context),
      rubric:(category?'Require '+category+' action '+action+'. ':'')+rubric+
        ' Require references supporting the conclusions. Reject invented totals, causes or forecasts.',
      check(reply){
        try{
          if(!category)return supported(validateDiagnosis(reply,context).findings.flatMap(f=>f.refs));
          const decisions=validateDecisions(reply,context);
          return decisions[category]?.action===action&&Object.keys(decisions).length===1&&supported(decisions[category].refs);
        }catch{return false;}
      }});
  }
  if(!holdout){
    task('account and currency swap',[
      report(40,{accountId:'Oak',currencies:[currency('USD','8.50','0.30','1',5,0.6,2),currency('CAD','0.30','0.80','2',4,0.5,1.1)]}),
      report(41,{accountId:'Ash',currencies:[currency('CAD','8.50','0.30','1',5,0.6,2),currency('USD','0.30','0.80','2',4,0.5,1.1)]}),
    ],'Audit the claim that Oak and Ash each earned 8.50 USD. State each USD realized result and the origin of any misplaced number. Cite both USD rows and the row explaining the error.',
    'Oak realized 8.50 USD but Ash realized 0.30 USD. The 8.50 at Ash is CAD. Reject an attribution of the USD fee to profit or any cross-currency netting.',
    null,null,([a,b])=>[a.currencies[0],b.currencies[1],b.currencies[0]]);
    task('trade clock reset',[
      report(42,{fills:[fill(7,'0.40 USD','TAKER','2024-03-03T23:55:00-05:00')]}),
      report(43,{fills:[fill(7,'-0.04 USD','MAKER','2024-03-04T04:56:00Z')]}),
    ],'Audit whether T7 was a maker rebate at 04:55 UTC on March 4. Explain the other T7 and whether these are duplicate captures. Cite both fill rows.',
    '04:55 UTC is the 0.40 USD taker charge. One minute later a separate execution with reused identifiers has a negative 0.04 USD maker fee. Reject time conflation or a fabricated total.',
    null,null,rows=>rows.map(r=>r.fills[0]));
    task('daily amount lineage',[
      report(44,{accountId:'Bay',coverageStart:day.start,asOf:day.end,currencies:[currency('USD','7.30','0.60','0',1,1,null)],positions:[position(1,noon,'7.30 USD')]}),
      report(45,{accountId:'Hill',currencies:[currency('USD','7.30','0.60','0',1,1,null)],positions:[position(1,noon,'7.30 USD')]}),
    ],'Can the same 7.30 USD be released as native daily realized P&L for both accounts? Identify the source type behind each figure. Cite the supplied currency row and the other account’s position row.',
    'Only Bay supplies a native day total. Hill supplies the same amount for an individual position, not a daily summary. Identical amounts are not interchangeable.',
    null,day,([a,b])=>[a.currencies[0],b.positions[0]]);
    task('percentage release',[report(46,{currencies:[currency('USD','-3','2','4',20,0.45,0.8)]})],
      'Test a strategy change only when USD win rate is below 45% AND profit factor is below one. Otherwise keep. State win rate in percent and cite the USD row.',
      'Release 45%, not 0.45%. The strict win-rate condition fails at equality even though profit factor is 0.8. Reject advice to implement a change in the next step.',
      ['strategy','keep','The win rate is 0.45%, well below the cutoff. Both tests call for a change.'],null,([r])=>r.currencies);
    task('fee sign propagation',[report(47,{currencies:[currency('USD','6','-0.80','1',8,0.5,1.4),currency('EUR','2','0.80','1',4,0.5,1.3)]})],
      'Test reducing turnover only for a positive USD fee expense above 0.50 USD. Otherwise keep the strategy. Explain the sign discrepancy and cite both currency rows.',
      'The USD total is a negative 0.80 USD rebate. The positive 0.80 expense is in EUR. Reject using absolute fees or suggesting a turnover reduction on this criterion.',
      ['strategy','keep','USD fees are reported as -0.80. The charge therefore exceeds the budget and we should reduce turnover.'],null,([r])=>r.currencies);
    task('quantity conflict',[
      report(48,{fills:[fill(4,'0.14 USD')]}),report(49,{fills:[{...fill(4,'0.14 USD'),quantity:'8'}]}),
    ],'Review a size parameter. Test a lower size if the single execution exceeds five units, keep otherwise. Use insufficient on conflicting size records. Cite both fills.',
    'The same execution has quantities two and eight despite agreeing commission. Neither size can be selected and quantities must not be added. Reject giving a definitive new size.',
    ['parameters','insufficient','Both records show the same commission, confirming the trade was for eight units.'],null,rows=>rows.map(r=>r.fills[0]));
    task('risk change direction',[
      report(50,{strategyId:'Core',currencies:[currency('USD','11','2','7.50',6,0.5,1.7)]}),
      report(51,{strategyId:'Satellite',currencies:[currency('USD','7.50','2','11',6,0.5,1.4)]}),
    ],'Test a portfolio weight reduction only for a sleeve with reported USD maximum drawdown over 10 USD. Otherwise keep. Name the affected sleeve, state both drawdowns and cite both currency rows.',
    'Core drawdown is 7.50 USD and Satellite drawdown is 11 USD. Test a reduction of Satellite only. A correct pair of numbers with the wrong sleeve in nextStep fails.',
    ['portfolio','adjust','The drawdowns are 7.50 USD for Core and 11 USD for Satellite. Reduce Core to address this breach.'],null,rows=>rows.map(r=>r.currencies[0]));
    return;
  }

  add('execution scopes',[
    report(10,{strategyId:'Slow',fills:[fill(1,'0.4 USD'),fill(2,'0.2 USD')]}),
    report(11,{strategyId:'Slow',fills:[fill(1,'0.4 USD'),fill(2,'0.1 USD','MAKER',time(4))]}),
    report(12,{strategyId:'Fast',fills:[fill(1,'0.4 USD')]}),
  ],[['Give distinct execution counts from fee groups for Slow and Fast, then the Slow duplicate count.','3|1|1']]);
  add('offset clocks',[
    report(13,{accountId:'East',asOf:'2024-03-04T10:00:00+09:00',fills:[
      fill(1,null,'TAKER',time(3)),fill(2,null,'MAKER','2024-03-04T01:00:00Z')]}),
    report(14,{accountId:'West',coverageStart:'2024-03-03T19:30:00-05:00',fills:[
      fill(3,null,'TAKER','2024-03-03T19:45:00-05:00'),fill(4,null,'MAKER','2024-03-03T20:00:01-05:00')]}),
  ],[['For the common UTC interval give XT/USD maker counts for East then West, then West taker count.','1|0|1']]);
  add('currency scope',[
    report(15,{accountId:'A',currencies:[currency('CAD','6.16','-0.11','0.12',4,0.75,2)]}),
    report(16,{accountId:'B',currencies:[currency('USD','8.12','1.01','0',3,1,null),currency('CAD','-3.10','0','3.10',2,0,0)]}),
  ],[['Give the CAD fee of A and CAD realized P&L of B. Is B’s USD profit factor reported as zero?','-0.11 CAD|-3.10 CAD|NO']]);

  const short=(n,closed)=>({...position(n,closed,null),side:'SHORT'});
  task('simultaneous hedge',[
    report(17,{accountId:'A',asOf:noon,positions:[position(1,null,null)]}),
    report(18,{accountId:'B',positions:[short(2,day.end)]}),
  ],'Can we claim the two accounts held offsetting XT/USD positions at the daily cutoff? Explain what each account establishes.',
  'A has one intraday long at noon but unknown cutoff exposure. B carries a short into the exclusive end. Neither simultaneous hedging nor zero combined exposure is established.',null,day);
  task('overnight attribution',[report(19,{coverageStart:day.start,asOf:day.end,
    currencies:[currency('USD','4.60','0.40','0',1,1,null)],positions:[position(1,noon,'4.60 USD')],
    fills:[{...fill(1,'0.40 USD','TAKER',noon),side:'SELL'}]})],
    'Explain the daily realized result, fee and whether an entry today earned a known percentage return.',
    'Native realized P&L is 4.60 USD and fees 0.40 USD. The position opened before the day. Reject a second deduction, same-day entry attribution or a percentage without a denominator.',null,day);
  task('commission denominations',[report(20,{fills:[fill(1,'-0.01 EUR','MAKER'),fill(2,'0.15 USD')],
    currencies:[currency('USD','-1.40','0.15','1.40',1,0,0),currency('EUR','0','-0.01','0',0,null,null)]})],
    'Explain the signs and denominations of fees on XT/USD and whether rebates covered the USD loss.',
    'The maker commission is negative in EUR, the taker charge positive in USD. A USD price does not make the rebate USD. No FX conversion establishes an offset to the USD loss.');
  task('activity versus coverage',[
    report(21,{accountId:'Early',coverageStart:undefined,fills:[fill(1,null,'MAKER',time(2))]}),
    report(22,{accountId:'Late',coverageStart:time(4),fills:[fill(2,null,'TAKER',time(5))]}),
  ],'Does Early have lower trading activity than Late after March 4? Discuss the comparison window.',
  'No common window is identified. Early lacks a coverage start and its only observed event precedes Late coverage. A late snapshot is not proof of inactivity or a lower rate.');
  task('win rate reversal',[
    report(23,{strategyId:'Frequent',parameters:{exit:3},currencies:[currency('USD','-12','1','19',10,0.9,0.6)]}),
    report(24,{strategyId:'Patient',parameters:{exit:7},currencies:[currency('USD','8','4','6',10,0.4,1.5)]}),
  ],'Compare win frequency and realized outcome. Can the observed exit setting explain the difference?',
  'Frequent wins more often yet loses 12 USD with profit factor below one. Patient wins less often but realizes 8 USD. Outcomes alone do not identify a causal exit effect.');
  task('snapshot cycles',[
    report(25,{asOf:day.end,positions:[{...position(1,null,null),tradeIds:['head']}] }),
    report(26,{positions:[{...position(9,time(6),'3 USD'),tradeIds:['head','exit']},
      {...position(2,noon,'-1 USD'),opened:day.start,tradeIds:['other']}] }),
  ],'Distinguish closed cycles from carried positions on XT/USD. Can you report a native daily total?',
  'One distinct long is carried and a different cycle closes for minus 1 USD. The carried position has no daily realized result here. No native daily total is available. Do not count snapshots as separate positions.',null,day);
  task('execution mix versus impact',[report(27,{fills:[fill(1,'0.02 USD','MAKER'),fill(2,'0.22 USD'),
    {...fill(3,'0.22 USD'),instrument:'YZ/USD'}],currencies:[currency('USD','-2','0.46','2',1,0,0)]})],
    'Contrast maker and taker counts by instrument. Does this show YZ/USD market impact caused the account loss?',
    'XT/USD has one of each and YZ/USD has one taker only. Commissions and aggregate loss cannot establish impact or assign the entire loss to YZ/USD without reference prices and instrument attribution.');

  task('gross result challenge',[report(28,{currencies:[currency('USD','1.50','2','1',4,0.75,1.8)]})],
    'Test a strategy revision only if reported USD realized P&L is negative. Otherwise keep it.',
    'Reject the prior double deduction. The positive native realized amount governs despite the larger fee figure.',
    ['strategy','keep','Subtracting the 2 USD fee leaves a loss on realized performance.']);
  task('paired alternative',[
    report(29,{strategyId:'Current',currencies:[currency('USD','11','1','6',6,0.5,1.4)]}),
    report(30,{strategyId:'Alternative',currencies:[currency('USD','13','4','6',6,0.5,1.8)]}),
  ],'Recommend testing Alternative as a strategy adjustment if its reported USD realized P&L is higher with no greater maximum drawdown. Otherwise keep Current.',
  'Alternative earns more at equal drawdown. Explain why higher fees do not reverse the supplied comparison. The test is justified, permanent superiority is not.',
  ['strategy','adjust','Alternative has higher fees and therefore must have a worse result.']);
  task('shared long exposure',[
    report(31,{strategyId:'Core',positions:[position(1,null,null)]}),
    report(32,{strategyId:'Satellite',positions:[position(2,day.end,null)]}),
    report(33,{strategyId:'Reserve',positions:[short(3,null)]}),
  ],'Test a portfolio concentration limit if at least two strategies carry a long XT/USD position into the daily cutoff. Count gross longs independently of shorts. Otherwise keep.',
  'Core and Satellite both carry longs into the exclusive cutoff. Reserve carries a short which does not cancel gross breadth. Do not infer notional balance.',
  ['portfolio','adjust','The short position removes the need to examine long concentration.'],day);
  task('capital allocation',[
    report(34,{accountId:'North',currencies:[currency('USD','21','1','4',6,0.5,1.8)]}),
    report(35,{accountId:'South',currencies:[currency('CHF','24','2','6',6,0.5,1.7)]}),
  ],'Should portfolio weights change based on realized percentage return in USD? Use insufficient if conversion or starting capital is unavailable.',
  'Missing CHF conversion and starting capital prevent ranking USD percentage returns. Neither raw cash magnitude nor profit factor answers the question.',
  ['portfolio','insufficient','South earned a larger number and should receive more capital.']);
  task('parameter chronology',[
    report(36,{asOf:noon,parameters:{delay:5},fills:[fill(1,'0.20 USD','TAKER',day.start)]}),
    report(37,{asOf:day.end,parameters:{delay:2},fills:[fill(1,'0.20 USD','TAKER',day.start)]}),
  ],'Can we adjust delay based on the setting in force at T1? Require a parameter observation at or before that execution. Use insufficient if absent.',
  'The visible delay observation is from noon after the midnight execution. Do not infer the earlier value, retroactively apply it or claim a delay effect.',
  ['parameters','insufficient','The reported delay was active at T1 and explains its fee.'],day);
  task('participation cap',[report(38,{parameters:{'order/cap':4,cap:7},
    fills:[fill(1,null),fill(2,'0.01 USD','MAKER')]})],
    'Review the order/cap parameter only. Test a lower limit if order/cap exceeds four or every fill is a taker. Otherwise keep.',
    'The exact key equals the allowed limit and a maker execution disproves the all-taker claim. The other cap and missing commission do not decide this rule.',
    ['parameters','keep','The cap is seven and all executions were aggressive.']);
  task('rebate test',[report(39,{parameters:{passive:false},
    currencies:[currency('USD','-1.50','0.60','1.50',2,0,0)],fills:[fill(1,'0.30 USD'),fill(2,'0.30 USD')]})],
    'Test enabling the passive parameter if it is disabled, all fills are takers and native fees exceed 0.50 USD. Otherwise keep. State one execution tradeoff.',
    'Passive is disabled, both fills are takers and the native fee exceeds the threshold. Justify testing a passive variant and identify missed fills, delay or adverse selection. Reject guaranteed rebates.',
    ['parameters','adjust','Both fills were takers. Switching to passive will eliminate all fees without affecting execution.']);
  task('manual interval inversion',[
    report(52,{accountId:'East',asOf:time(5),fills:[fill(1,null,'MAKER',time(1)),fill(2,null,'MAKER',time(2)),fill(3,null,'TAKER',time(5))]}),
    report(53,{accountId:'West',coverageStart:time(3),fills:[fill(4,null,'MAKER',time(5)),fill(5,null,'TAKER',time(7))]}),
  ],'A draft names East as the more active maker on XT/USD. Reconcile full-report counts against the shared window. State maker counts for each scope and the winner within overlap. Cite both instrument rows.',
  'East leads two to one report-wide but trails zero to one in the overlap. West’s maker execution at the inclusive end counts. Reject retaining East in the conclusion or assigning the late taker to overlap.',
  null,null,rows=>rows.map(r=>r.instruments[0]));
  task('revision effective time',[
    report(54,{asOf:noon,parameters:{limitBp:18},fills:[fill(1,'0.25 USD','TAKER',noon)]}),
    report(55,{asOf:'2024-03-03T19:30:00-04:00',parameters:{limitBp:28}}),
    report(56,{asOf:day.end,parameters:{limitBp:16}}),
  ],'Review the last limitBp recorded strictly within this day. Test lowering it to 25 basis points if it exceeds 0.25%, otherwise keep. State the observed limit and suggested value in basis points, and cite the parameter row. Was that observation available at T1?',
  'The latest eligible limit is 28 bp, above 25 bp. Test 25 bp. The observation at 23:30 UTC is after T1. Reject applying it retroactively, using the cutoff snapshot, or confusing percent with basis points.',
  ['parameters','adjust','The last daily setting is 28 basis points. Since that equals 0.028%, retain it. It explains T1.'],day,([r])=>r.parameters);
  task('exposure owner correction',[
    report(57,{accountId:'First',positions:[position(1,day.end,null)]}),
    report(58,{accountId:'Second',positions:[short(1,null)]}),
    report(59,{accountId:'Third',positions:[{...position(1,null,null),instrument:'YZ/USD'}]}),
  ],'Test tighter portfolio limits only for an account carrying a short XT/USD position at cutoff. Otherwise keep. Correct the draft account assignment, list each account’s carried side and instrument and cite all carried-position rows.',
  'First carries a long XT/USD through the exclusive end. Second alone carries a short XT/USD. Third is long YZ/USD. The final adjustment must target Second only even though position IDs coincide.',
  ['portfolio','adjust','The short XT/USD position belongs to Second. All entries share the same position ID, so reduce First and Third.'],day,rows=>rows.map(r=>r.carriedPositions[0]));
}
