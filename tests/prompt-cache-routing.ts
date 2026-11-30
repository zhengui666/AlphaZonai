import {createHash} from 'node:crypto';
import {defineExtension, GenerationTask, hook, type HookApi} from '@earendil-works/pi-durable';
import type {Context} from '@earendil-works/chord/context';

export type CacheArm = 'session' | 'family' | 'omit';
type Family = 'miner' | 'reviewer' | 'promotion' | 'lead' | undefined;
type RenderedRequest = {model: {provider: string; api: string; id: string}; payload: unknown};

export function routePromptCache(arm: CacheArm, family: Family, {model, payload}: RenderedRequest) {
  if (arm === 'session' || model.provider !== 'openai-codex' || model.api !== 'openai-codex-responses') return;
  if (family !== 'miner' && family !== 'reviewer' && family !== 'promotion') return;
  if (!payload || typeof payload !== 'object' || !('prompt_cache_key' in payload) || typeof payload.prompt_cache_key !== 'string') return;
  if (arm === 'omit') {
    const {prompt_cache_key, ...rest} = payload;
    return {payload: rest};
  }
  if (arm !== 'family' || !('input' in payload) || !Array.isArray(payload.input)) return;
  // The study's empty-tool conversations start with the checked-in role instructions and skill.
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

// Installed only by the experiment. Pi still chooses the session ID, transport and continuation.
export function promptCacheExtension(arm: CacheArm, familyFor: (api: HookApi, ctx: Context) => Family | Promise<Family>) {
  return defineExtension({name: 'alphazonai.prompt-cache-study', hooks: [hook(GenerationTask, {
    beforeProviderRequest: async (request, api, ctx) => routePromptCache(arm, await familyFor(api, ctx), request),
  })]});
}
