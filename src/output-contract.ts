import {z} from 'zod';
import {factorInputs} from './method.ts';

const text=z.string(),strings=z.array(text),optionalText=text.nullable();
const status=z.enum(['supported','unsupported']);
const {fields,minHistory,windowSeconds,maxAgeSeconds}=factorInputs.shape;
const inputs=z.strictObject({
  fields:fields.unwrap().nullable(),minHistory:minHistory.unwrap().nullable(),
  windowSeconds:windowSeconds.unwrap().nullable(),maxAgeSeconds:maxAgeSeconds.unwrap().nullable(),
});
const verdict=z.strictObject({pass:z.boolean(),reason:text});
const reviewer=z.strictObject({
  codeQuality:verdict.extend({counterexample:optionalText,inputCorrection:inputs.nullable()}),
  logic:verdict,missingUnit:optionalText,
});
const decision=z.strictObject({
  action:z.enum(['keep','adjust','insufficient']),reason:text,refs:strings,uncertainty:optionalText,nextStep:optionalText,
}).nullable();

// Codex requires every property, including unused ones, in the wire format.
export const nativeFactor=z.strictObject({title:text,source:text});
const contracts={
  lead:z.strictObject({briefs:z.array(z.strictObject({branchId:text,hypothesis:text,componentBranchIds:strings.prefault([])})),sourceIds:strings}),
  research:z.strictObject({
    status,name:optionalText,hypothesis:optionalText,formula:optionalText,rationale:optionalText,fields:strings,
    expectedDirection:z.enum(['positive','negative','exploratory']).nullable(),
    mode:z.enum(['time_series','cross_sectional']).nullable(),change:optionalText,sparse:z.boolean(),sourceIds:strings,reason:optionalText,
  }),
  coder:z.strictObject({status,code:optionalText,inputs:inputs.nullable(),inputsReason:optionalText,reason:optionalText}),
  reviewer,promotion:reviewer,
  factor:nativeFactor,
  strategy:z.strictObject({title:text,source:text,strategyClass:text,configClass:text,configJson:text}),
  'review-question':z.strictObject({answer:text,refs:strings,limitations:optionalText,actions:optionalText}),
  'review-diagnosis':z.strictObject({findings:z.array(z.strictObject({observation:text,refs:strings,uncertainty:optionalText}))}),
  'review-decision':z.strictObject({strategy:decision,portfolio:decision,parameters:decision}),
};

export type AgentPurpose=keyof typeof contracts;

export function outputContract(purpose:AgentPurpose){
  const contract=contracts[purpose];
  const {$schema,...schema}=z.toJSONSchema(contract);
  return {schema,decode(answer:string){
    const value=contract.parse(JSON.parse(answer));
    if('configJson' in value&&typeof value.configJson==='string'){
      const {configJson,...fields}=value;
      return JSON.stringify({...fields,config:z.json().parse(JSON.parse(configJson))});
    }
    return JSON.stringify(value,(_,item)=>item===null?undefined:item);
  }};
}
