import {quantile} from '../src/method.ts';

const turns = ['first', 'later'];
const isCount = value => Number.isSafeInteger(value) && value >= 0;
const total = values => values.length ? values.reduce((a, b) => a + b, 0) : null;

function timings(rows, key) {
  const values = rows.map(row => row[key]).filter(value => Number.isFinite(value) && value >= 0);
  return {observed:values.length, p50:quantile(values, 0.5), p90:quantile(values, 0.9)};
}

function tokens(values) {
  const measured = values.filter(isCount);
  return {observed:measured.length, total:total(measured)};
}

function summarize(rows) {
  const successes = rows.filter(row => row.status === 'succeeded');
  // A known cache count suffices to classify a hit. The weighted fraction also needs the raw total input.
  const cacheCounts = successes.map(row => row.usage).filter(usage => isCount(usage?.cachedInputTokens));
  const weighted = cacheCounts.filter(usage => isCount(usage.inputTokens));
  const input = total(weighted.map(usage => usage.inputTokens));
  const cached = total(weighted.map(usage => usage.cachedInputTokens));
  const hits = cacheCounts.filter(usage => usage.cachedInputTokens > 0).length;
  const outputs = rows.map(row => row.usage).filter(Boolean);
  const split = outputs.filter(usage => isCount(usage.outputTokens) && isCount(usage.reasoningTokens));

  return {
    requests:rows.filter(row => !row.retry).length,
    attempts:rows.length,
    succeeded:successes.length,
    failed:rows.filter(row => row.status === 'failed').length,
    interrupted:rows.filter(row => row.status === 'interrupted').length,
    retries:rows.filter(row => row.retry).length,
    cache:{weightedRequests:weighted.length, inputTokens:input, cachedInputTokens:cached,
      uncachedInputTokens:input === null ? null : input - cached, weightedFraction:input > 0 ? cached / input : null,
      observedRequests:cacheCounts.length, hits, requestHitRate:cacheCounts.length ? hits / cacheCounts.length : null},
    firstTokenMs:timings(successes, 'firstTokenMs'),
    attemptDurationMs:timings(rows, 'durationMs'),
    // The runner records these once per logical request, including the wait for any retries.
    requestFirstTokenMs:timings(rows, 'requestFirstTokenMs'),
    requestDurationMs:timings(rows, 'requestDurationMs'),
    // Raw Responses output_tokens includes reasoning_tokens. Include any usage reported on failed attempts, too.
    outputTokens:tokens(outputs.map(usage => usage.outputTokens)),
    reasoningTokens:tokens(outputs.map(usage => usage.reasoningTokens)),
    nonReasoningOutputTokens:tokens(split.map(usage => usage.outputTokens - usage.reasoningTokens)),
  };
}

// Use the planned pairs and arms so unfinished pairs and unused promotion follow-ups remain visible.
export function summarizePromptCache(samples, {pairs, arms}) {
  const families = ['research', 'coder', 'reviewer', 'promotion'];
  if (samples.some(row => row.family === 'lead')) families.push('lead');
  for (const row of samples) {
    if (!pairs.includes(row.pair) || !arms.includes(row.arm) || !families.includes(row.family) || !turns.includes(row.turn)) {
      throw new Error('Provider attempt has unexpected pair, arm, family or turn');
    }
    if (!['succeeded', 'failed', 'interrupted'].includes(row.status) || typeof row.retry !== 'boolean') {
      throw new Error('Provider attempt needs a terminal status and retry flag');
    }
    const usage = row.usage;
    if (usage && ((isCount(usage.inputTokens) && usage.cachedInputTokens > usage.inputTokens) ||
        (isCount(usage.outputTokens) && usage.reasoningTokens > usage.outputTokens))) {
      throw new Error('Inconsistent provider token counts');
    }
  }
  const byPair = [], pooled = [];
  for (const arm of arms) {
    for (const family of families) {
      for (const turn of turns) {
        const labels = {arm, family, turn};
        const rows = samples.filter(row => row.arm === arm && row.family === family && row.turn === turn);
        pooled.push({...labels, ...summarize(rows)});
        for (const pair of pairs) byPair.push({pair, ...labels, ...summarize(rows.filter(row => row.pair === pair))});
      }
    }
  }
  return {byPair, pooled};
}
