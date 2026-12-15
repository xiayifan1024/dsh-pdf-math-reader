import katex from 'katex'
import MarkdownIt from 'markdown-it'

// Keep the HTML trust boundary here. Never pass model output through as HTML
// or let a generated image trigger an external request.
const markdown = new MarkdownIt({ html: false, breaks: true })
markdown.disable('image')
const escapeHtml = markdown.utils.escapeHtml

/** Tokenize math before Markdown consumes backslashes and emphasis markers. */
function readMath(state, silent) {
  const { src, pos, posMax } = state
  const pair = src.slice(pos, pos + 2)
  let close
  if (pair === '\\(') close = '\\)'
  else if (pair === '\\[') close = '\\]'
  else if (pair === '$$') close = '$$'
  else if (src[pos] === '$') close = '$'
  else return false

  const display = close === '$$' || close === '\\]'
  const start = pos + close.length
  if (close === '$' && /\s/.test(src[start])) return false
  for (let i = start; i < posMax; i++) {
    if (!display && src[i] === '\n') return false
    if (!src.startsWith(close, i)) {
      if (src[i] === '\\') i++
      continue
    }
    const end = i + close.length
    if (end > posMax || i === start) return false
    if (close === '$' && (/\s/.test(src[i - 1]) || /\d/.test(src[end]))) {
      return false
    }
    // Avoid pairing a price with a later dollar sign in prose.
    if (close === '$' && /^\d+(?:[.,]\d+)*\s+[a-z]{2,}\b/i.test(src.slice(start, i))) {
      return false
    }
    if (!silent) {
      const token = state.push('math', '', 0)
      token.content = src.slice(start, i)
      token.markup = src.slice(pos, end)
      token.meta = { display }
    }
    state.pos = end
    return true
  }
  return false
}

markdown.inline.ruler.before('escape', 'math', readMath)
markdown.renderer.rules.math = (tokens, index) => {
  const { content, markup, meta } = tokens[index]
  try {
    return katex.renderToString(content, {
      displayMode: meta.display,
      trust: false,
      throwOnError: true,
      maxExpand: 500,
      maxSize: 12,
      strict: 'ignore',
    })
  } catch {
    return escapeHtml(markup)
  }
}

/** Render one answer without changing the text used for copying or history. */
export function renderChatMarkdown(source) {
  try {
    return markdown.render(source)
  } catch {
    return escapeHtml(source).replace(/\n/g, '<br>')
  }
}
