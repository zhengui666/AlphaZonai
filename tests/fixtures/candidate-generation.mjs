import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';

// Scripted hypotheses and reviewer decisions, for the current role protocol.
const expressions = ['size', 'price', 'size + price', 'size', 'price', 'size - price'];
const codes = ["df['size']", "df['price']", "df['size'] + df['price']", "df['size']", "df['price']", "df['size'] - df['price']"];
export function draft(branch, repairNumber) {
  const index = Number(branch.split('.')[1]);
  // The six-branch latency fixture is also the start of the full minute generation.
  const formula = expressions[index] ?? `size plus ${index - 6} times the previous price change`;
  let expression = codes[index] ?? `df['size'] + ${index - 6} * df['price'].diff().fillna(0)`;
  if ((index === 4 && repairNumber < 3) || (index === 2 && repairNumber === 0)) expression = '(' + expression + ').reset_index(drop=True)';
  if (index === 3 || (index === 5 && repairNumber === 0)) expression = '-(' + expression + ')';
  return {name:'Signal ' + branch, hypothesis:'A higher ' + formula + ' predicts a higher next-minute return.',
    formula, code:'def factor(df):\n    return ' + expression,
    inputs:{fields:['price','size'].filter(f=>expression.includes(f))}};
}


// Observe the actual role and stable request ID at submission. The mock transport
// receives the same user text and never needs to infer a stage from instructions.
export function script(ask) {
  const requests=new Map();
  const submit=(api,ctx,id,prompt,role,target)=>{
    const family=id.includes(':promotion')?'promotion':role;
    requests.set(prompt,{family,candidate:target.candidateId,id});
    return ask(api,ctx,id,prompt,role,target);
  };
  function reply(prompt){
    const request=requests.get(prompt);
    assert.ok(request,'Provider prompt must have an originating task submission');
    const {family,candidate,id}=request;
    let value;
    if(family==='lead'){
      const {branches}=JSON.parse(prompt.split('\n').find(line=>line.startsWith('{"branches":')));
      value={briefs:branches.map(({branchId})=>({branchId,hypothesis:'Test whether observed size and price predict the next minute.'})),sourceIds:[]};
    }else if(family==='research'||family==='coder'){
      const retry=id.match(/:(?:logic_improvement|runtime_repair|code_repair):(\d+)/);
      const {name,hypothesis,formula,code,inputs}=draft(candidate,retry?Number(retry[1])+1:0);
      value=family==='research'?{name,hypothesis,formula,expectedDirection:'exploratory',fields:inputs.fields,rationale:'Trade pressure could persist.'}:{code,inputs};
    }else{
      const codeQuality=prompt.includes('.reset_index(drop=True)')?{pass:false,reason:'The index is lost.'}:{pass:true};
      const logic=prompt.includes('return -(')?{pass:false,reason:'The sign contradicts the prediction.'}:{pass:true};
      value={codeQuality,logic};
    }
    return {...request,value};
  }
  return {submit,reply};
}
// Real Nautilus catalog ingestion and isolated Python factor scoring on fixed observations.
export function makeCatalog(path, python) {
  execFileSync(python, ['-c', `
import sys
from nautilus_trader.model.data import TradeTick
from nautilus_trader.model.enums import AggressorSide
from nautilus_trader.model.identifiers import InstrumentId, TradeId
from nautilus_trader.model.objects import Price, Quantity
from nautilus_trader.persistence.catalog import ParquetDataCatalog
ticks, price = [], 10000
for i in range(120):
    ts = 1767225600000000000 + i * 60_000_000_000
    size = 1 + i * 11 % 13
    ticks.append(TradeTick(InstrumentId.from_str("FIXTURE.TEST"), Price.from_str(f"{price/100:.2f}"),
                           Quantity.from_int(size), AggressorSide.BUYER, TradeId(str(i)), ts, ts))
    price += (size - 7) * 4 + (i * 17 % 7) - 3
ParquetDataCatalog(sys.argv[1]).write_data(ticks)
`, path]);
}

export const observations = {start:'2026-01-01T00:00:00Z', end:'2026-01-01T02:00:00Z', horizon:1,
  decisionIntervalSeconds:60, evaluationMode:'time_series', data:{data_cls:'TradeTick'}};
