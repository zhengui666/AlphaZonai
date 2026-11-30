import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';

// Scripted hypotheses and reviewer decisions, shared across both prompt protocols.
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
    inputs:{fields:['price', 'size']}, evaluationMode:'time_series'};
}

export function reply(prompt, repairs) {
  const line = prompt.split('\n').find(s => s.startsWith('{"lenses":'));
  if (line) return ['lead', {briefs:Object.fromEntries(JSON.parse(line).lenses.map(l => [l.name, 'Test whether the observed size and price predict the next minute.']))}];
  if (prompt.includes('{"summary":"..."}')) return ['feedback', {summary:'Recorded factor scores and both review gates.'}];
  if (prompt.includes('{"guidance":"..."}')) return ['guidance', {guidance:'Test observed size and price.'}];
  const promotion = prompt.includes('Independently confirm this revision for promotion.');
  const combined = prompt.includes('codeQuality') && prompt.includes('logic');
  const quality = prompt.includes('Check syntax, column access');
  const logic = prompt.includes('Trace the prediction through');
  if (promotion || combined || quality || logic) {
    const codeQuality = prompt.includes('.reset_index(drop=True)')
      ? {pass:false, reason:'reset_index discards the required timestamp/instrument index.'}
      : {pass:true, reason:'The aligned series preserves the input index.'};
    const reasoning = prompt.includes('return -(')
      ? {pass:false, reason:'The implementation negates the positive relationship claimed by the hypothesis.'}
      : {pass:true, reason:'The sign of the implementation matches the formula.'};
    if (combined || promotion) return [promotion ? 'confirmation' : 'review', {codeQuality, logic:reasoning}];
    return quality ? ['quality', codeQuality] : ['logic', reasoning];
  }
  const branch = prompt.match(/\nBranch (\d+\.\d+) · /)?.[1];
  assert.ok(branch, 'Unknown prompt: ' + prompt.slice(-160));
  const repair = prompt.includes('\n{"candidate":');
  const repairNumber = repair ? (repairs.get(branch) ?? 0) + 1 : 0;
  if (repair) repairs.set(branch, repairNumber);
  return [repair ? 'repair' : 'draft', draft(branch, repairNumber)];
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
