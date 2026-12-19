import {maxTranslationChars, maxTranslationTexts, needsTranslation} from '../../src/language.ts'
import type {Language} from './client.ts'

export type TranslationRender<T> = (text: (source?: string) => string, cache?: ReadonlyMap<string,string>) => T

export function translationView<T>(lang: Language, render: TranslationRender<T>, cache?: Map<string,string>, shown = false) {
  const sources = new Set<string>()
  function text(source = ''): string {
    if (source.length > maxTranslationChars) {
      const parts = source.match(new RegExp(`.{1,${maxTranslationChars / 2}}`, 'gsu'))!
      return parts.map(text).join('')
    }
    if (source && needsTranslation(source, lang)) sources.add(source)
    return shown ? cache?.get(source) ?? source : source
  }
  const view = render(text, cache)
  const batches: string[][] = []
  let batch: string[] = []
  let size = 0
  let showOriginal = false
  for (const source of sources) {
    if (cache?.has(source)) {
      showOriginal = shown
      continue
    }
    if (batch.length === maxTranslationTexts || size + source.length > maxTranslationChars) {
      batches.push(batch)
      batch = []
      size = 0
    }
    batch.push(source)
    size += source.length
  }
  if (batch.length) batches.push(batch)
  const canTranslate = batches.length > 0 || (!shown && sources.size > 0)
  return {view, batches, canTranslate, showOriginal}
}
