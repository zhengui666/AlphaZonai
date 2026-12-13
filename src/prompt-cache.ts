import {createHash} from 'node:crypto';

export type CacheArm = 'session' | 'family' | 'omit';
const cacheFamilies = ['miner', 'reviewer', 'promotion', 'lead', 'strategy', 'performance-review'] as const;
export type CacheFamily = typeof cacheFamilies[number];
type RenderedRequest = {model: {provider: string; api: string; id: string}; payload: unknown};

export function routePromptCache(arm: CacheArm, family: CacheFamily | undefined, {model, payload}: RenderedRequest) {
  if (arm === 'session' || !family || !cacheFamilies.includes(family)) return;
  const responses = (model.provider === 'openai' && model.api === 'openai-responses') ||
    (model.provider === 'openai-codex' && model.api === 'openai-codex-responses');
  if (!responses || !payload || typeof payload !== 'object' || !('prompt_cache_key' in payload) ||
      typeof payload.prompt_cache_key !== 'string' || !payload.prompt_cache_key) return;
  if (arm === 'omit') {
    const {prompt_cache_key, ...rest} = payload;
    return {payload: rest};
  }
  if (arm !== 'family' || !('input' in payload) || !Array.isArray(payload.input)) return;
  // Stop before any user message, assistant history, or provider-specific continuation item.
  const prefix: string[][] = [];
  for (const item of payload.input) {
    if ((item?.role !== 'developer' && item?.role !== 'system') || typeof item.content !== 'string') break;
    prefix.push([item.role, item.content]);
  }
  if (!prefix.length) return;
  const key = createHash('sha256')
    .update(JSON.stringify(['alphazonai/research-cache/v1', model.id, family === 'promotion' ? 'reviewer' : family, prefix]))
    .digest('hex');
  return {payload: {...payload, prompt_cache_key: key}};
}
