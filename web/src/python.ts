import hljs from 'highlight.js/lib/core'
import python from 'highlight.js/lib/languages/python'

hljs.registerLanguage('python', python)

export function highlightPython(source: string) {
  return {
    html: hljs.highlight(source, {language: 'python'}).value,
    lines: source.split(/\r\n?|\n/).map((_, i) => i + 1).join('\n'),
  }
}
