import {tableRecord,type Tx} from './store.ts';
import {z} from 'zod';
import {isDeepStrictEqual} from 'node:util';
import {utc} from './review-money.ts';
import {strategyId} from './strategy.ts';

const uuid=z.string().regex(strategyId);
const label=z.string().min(1);
const time=z.iso.datetime({offset:true});
const decimal=z.string().regex(/^[+-]?(?:[0-9]+(?:\.[0-9]*)?|\.[0-9]+)(?:[eE][+-]?[0-9]+)?$/);
const identity={id:uuid,sessionId:uuid,mode:z.enum(['paper','live']),accountId:label,strategyId:label,asOf:time,coverageStart:time.optional()};
const summary=z.strictObject(identity);
const reportSchema=z.strictObject({
  ...identity,
  parameters:z.record(z.string(),z.union([z.boolean(),z.number(),z.string()])).optional(),
  currencies:z.array(z.strictObject({
    currency:label,realizedPnl:decimal,maxDrawdown:decimal,closedCount:z.int().nonnegative(),
    winRate:z.number().min(0).max(1).nullable(),profitFactor:z.number().nonnegative().nullable(),fees:decimal,
    curve:z.array(z.strictObject({time,pnl:decimal})),
  })),
  balances:z.array(z.strictObject({currency:label,total:decimal,free:decimal,locked:decimal})),
  fills:z.array(z.strictObject({
    time,tradeId:label,orderId:label,positionId:label.nullable(),instrument:label,side:label,
    quantity:decimal,price:decimal,currency:label,commission:label.nullable(),liquidity:label,
  })),
  positions:z.array(z.strictObject({
    id:label,instrument:label,side:label,opened:time,closed:time.nullable(),quantity:decimal,peakQuantity:decimal,
    realizedPnl:label.nullable(),tradeIds:z.array(label),openingTradeId:label.optional(),
  })),
});
export type Report=z.infer<typeof reportSchema>;
type Summary=z.infer<typeof summary>;

export const PerformanceIndex=tableRecord<{reports:Record<string,Summary>}>({
  table:'performance_index',initial:()=>({reports:{}}),
});
export const PerformanceReport=tableRecord<Report,Report>({
  table:'performance_reports',initial:report=>report,
});

export function performanceReport(value:unknown){
  const {data:raw}=reportSchema.safeParse(value);
  if(!raw||(raw.coverageStart&&utc(raw.coverageStart)>utc(raw.asOf)))throw Error('INVALID_PERFORMANCE_REPORT');
  return raw;
}

export async function importPerformance(tx:Tx,report:Report){
  const {id,sessionId,mode,accountId,strategyId,asOf,coverageStart}=report;
  const index=await tx.edit(PerformanceIndex);
  const stored=await tx.edit(PerformanceReport,id,report);
  if(Object.hasOwn(index.reports,id))return isDeepStrictEqual(stored,report)?200:409;
  index.reports[id]={id,sessionId,mode,accountId,strategyId,asOf,...(coverageStart?{coverageStart}:{})};
  return 201;
}
