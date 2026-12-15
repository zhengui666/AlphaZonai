import {z} from 'zod';
const text=z.string(),strings=z.array(text),optionalText=text.nullable();
const decision=z.strictObject({
  action:z.enum(['keep','adjust','insufficient']),reason:text,refs:strings,uncertainty:optionalText,nextStep:optionalText,
}).nullable();

// Codex requires every property, including unused ones, in the wire format.
export const nativeFactor=z.strictObject({title:text,source:text});
const contracts={
  factor:nativeFactor,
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
    return JSON.stringify(value,(_,item)=>item===null?undefined:item);
  }};
}
