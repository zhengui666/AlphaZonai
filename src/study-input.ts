import {z} from 'zod';
import {strategyId} from './strategy.ts';

const id=z.string().regex(strategyId),date=z.iso.date();
const ids=z.array(id).min(1).refine(values=>new Set(values).size===values.length);
const refs=z.array(id).transform(values=>[...new Set(values)]).optional();
const selectionBasis=z.strictObject({selectedBy:refs,externalEnd:date.optional(),incomplete:z.boolean().optional()});
const basis=selectionBasis.extend({contextReplays:refs});
export type Basis=z.infer<typeof basis>;
const generationInput={id,basis:basis.optional(),literatureLimit:z.int().min(1).max(12).optional(),brief:z.string().max(8000).trim().min(1),query:z.string().max(300).trim().min(1),
  config:z.record(z.string(),z.json())};
export const validSource=(source:string)=>source.trim().length>0&&source.isWellFormed()&&Buffer.byteLength(source)<=256000;
export const validTitle=(title:string)=>title.trim().length>0&&title.isWellFormed()&&[...title.trim()].length<=96;
const weights=z.array(z.int().min(1).max(10000)).min(1);
export const portfolioSearch=z.strictObject({
  objective:z.string().trim().min(1).max(1000),
  constraints:z.array(z.string().trim().min(1).max(500)).max(20).default([]),
  stability:z.strictObject({
    minActiveDaysPerBlock:z.int().positive().default(1),
    holdoutProfit:z.enum(['positiveNet','positiveExBestDay']).optional(),
    beatSinglesBy:z.enum(['netPnl','worstBlockNet','netExBestDay']).optional(),
    minPositiveBlocks:z.int().min(0).max(3).default(0),
  }).optional(),
  additionalGroups:z.array(z.array(z.int().positive()).min(2).max(8)
    .refine(group=>new Set(group).size===group.length)
    .transform(group=>group.sort((a,b)=>a-b))).optional(),
  rankWeights:weights.optional(),
  holdoutControls:z.array(z.enum(['members','leaveOneOut','equalWeight'])).transform(items=>[...new Set(items)]).optional(),
  branches:z.int().min(2).max(8).default(4),
  validationStart:date.optional(),holdoutStart:date.optional(),
}).refine(s=>!s.additionalGroups?.some(group=>group.some(n=>n>s.branches)),{path:["additionalGroups"]});
export type Search=z.infer<typeof portfolioSearch>;
export const request=z.discriminatedUnion('action',[
  z.strictObject({action:z.literal('import'),id,title:z.string().refine(validTitle).transform(value=>value.trim()),
    source:z.string().refine(validSource),config:generationInput.config,researchEnd:date}),
  z.strictObject({action:z.literal('generate'),...generationInput,
    target:z.string().min(1).optional(),execute:z.boolean().optional(),parents:ids.optional(),feedback:ids.optional(),researchEnd:date}),
  z.strictObject({action:z.literal('research'),search:portfolioSearch.optional(),...generationInput,target:z.string().min(1),
    start:date,end:date,fixedGenerations:z.boolean().optional(),generations:z.int().positive().default(3),execute:z.boolean()}),
  z.strictObject({action:z.literal('replay'),id,factors:ids,rankWeights:weights.optional(),fromReplay:id.optional(),
    basis:selectionBasis.optional(),pairedObservation:z.boolean().optional(),
    target:z.string().min(1),start:date,end:date,execute:z.boolean(),retrospective:z.boolean().optional()}),
]);

export function invalidInput(error:z.ZodError){
  const issue=error.issues[0];
  const field=issue.path[0];
  return {code:'BAD_REQUEST',field:typeof field==='string'?field:undefined,
    reason:issue.code.toUpperCase()};
}
