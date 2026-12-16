import {z} from 'zod';
const text=z.string(),strings=z.array(text),optionalText=text.nullable();
const decision=z.strictObject({
  action:z.enum(['keep','adjust','insufficient']),reason:text,refs:strings,uncertainty:optionalText,nextStep:optionalText,
}).nullable();

// Codex requires every property, including unused ones, in the wire format.
export const studyDiagnosis=z.strictObject({
  action:z.enum(['improve','keep','stop']),
  diagnosis:text,topic:z.enum(['bid ask spread','transaction costs','market impact','liquidity','price reversal',
    'price momentum','volatility regimes','market microstructure','portfolio diversification','signal decay']),
});
export const paperNotes=z.strictObject({formula:text,market:text,costs:text,section:text,mechanism:text});
export const studyPlan=z.strictObject({plan:text});
export const studyLiterature=z.strictObject({
  synthesis:text,
  notes:z.array(paperNotes.extend({paperId:text})),
});
export const nativeFactor=z.strictObject({
  title:text,source:text,hypothesis:text,
  references:z.array(z.strictObject({paperId:text,section:text,application:text})),
});
const contracts={
  factor:nativeFactor,
  'study-plan':studyPlan,
  'study-literature':studyLiterature,
  'study-diagnosis':studyDiagnosis,
  'review-question':z.strictObject({answer:text,refs:strings,limitations:optionalText,actions:optionalText}),
  'review-diagnosis':z.strictObject({findings:z.array(z.strictObject({observation:text,refs:strings,uncertainty:optionalText}))}),
  'review-decision':z.strictObject({strategy:decision,portfolio:decision,parameters:decision}),
};

export type AgentPurpose=keyof typeof contracts;

export function outputContract(purpose:AgentPurpose){
  const contract=contracts[purpose];
  const {$schema,...schema}=z.toJSONSchema(contract);
  return {schema,decode(answer:string){
    const reply=JSON.parse(answer);
    // Saved diagnoses predate the action field and always continued the candidate.
    if(purpose==='study-diagnosis'&&reply&&typeof reply==='object'&&!('action' in reply))reply.action='improve';
    const value=contract.parse(reply);
    return JSON.stringify(value,(_,item)=>item===null?undefined:item);
  }};
}
