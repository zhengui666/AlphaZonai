import {createHash} from 'node:crypto';

export type CacheArm = 'session' | 'family' | 'omit';
export type CacheFamily = 'research' | 'coder' | 'reviewer' | 'promotion';
type RenderedRequest = {model: {provider: string; api: string; id: string}; payload: unknown};

export function routePromptCache(arm: CacheArm, family: CacheFamily | 'lead' | undefined, {model, payload}: RenderedRequest) {
  if (arm === 'session' || model.provider !== 'openai-codex' || model.api !== 'openai-codex-responses') return;
  if (family !== 'research' && family !== 'coder' && family !== 'reviewer' && family !== 'promotion') return;
  if (!payload || typeof payload !== 'object' || !('prompt_cache_key' in payload) || typeof payload.prompt_cache_key !== 'string') return;
  if (arm === 'omit') {
    const {prompt_cache_key, ...rest} = payload;
    return {payload: rest};
  }
  if (arm !== 'family' || !('input' in payload) || !Array.isArray(payload.input)) return;
  // Research conversations start with the checked-in instructions and skill.
  // Stop before any user message, assistant history, or provider-specific continuation item.
  const prefix: string[][] = [];
  for (const item of payload.input) {
    if ((item?.role !== 'developer' && item?.role !== 'system') || typeof item.content !== 'string') break;
    prefix.push([item.role, item.content]);
  }
  if (!prefix.length) return;
  const key = createHash('sha256')
    .update(JSON.stringify(['alphazonai/research-cache/v1', model.id, family, prefix]))
    .digest('hex');
  return {payload: {...payload, prompt_cache_key: key}};
}
