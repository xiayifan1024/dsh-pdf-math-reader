const BOLD_FONT =
  /bold|(?:black|heavy|demi|[a-z]bd)(?:italic|oblique|it|mt|\d)*$|^(?:cmbx|cmbsy|cmb\d|cmssbx|lmbx|nimbusrom.*-medi)/i
const BOLD_TAG = /<\/?b>/g

export function fontIsBold(style) {
  if (typeof style?.pdfFontName !== 'string') return undefined
  const name = style.pdfFontName.replace(/^[A-Z]{6}\+/, '')
  return style.pdfFontBold === true || BOLD_FONT.test(name)
}

// Normalization only removes characters or converts horizontal whitespace.
// Align the surviving characters before inserting tags into the plain text.
export function normalizeBoldRanges(rawText, text, ranges) {
  if (ranges.length === 0) return []
  const raw = rawText.replace(/[\t\u00a0]/g, ' ')
  const normalized = []
  let rawIndex = 0
  let rangeIndex = 0
  for (let index = 0; index < text.length; index += 1) {
    rawIndex = raw.indexOf(text[index], rawIndex)
    if (rawIndex < 0) return []
    while (ranges[rangeIndex]?.end <= rawIndex) rangeIndex += 1
    if (ranges[rangeIndex]?.start <= rawIndex && /\S/.test(text[index])) {
      const previous = normalized.at(-1)
      if (previous !== undefined && text.slice(previous.end, index).trim() === '') {
        previous.end = index + 1
      } else {
        normalized.push({ start: index, end: index + 1 })
      }
    }
    rawIndex += 1
  }
  return normalized
}

export function markBoldText(text, ranges) {
  let result = ''
  let start = 0
  for (const range of ranges) {
    if (range.end <= range.start) continue
    result += text.slice(start, range.start) + '<b>' + text.slice(range.start, range.end) + '</b>'
    start = range.end
  }
  return result + text.slice(start)
}

export function readBoldText(text) {
  const parts = []
  let start = 0
  let bold = false
  let valid = true
  for (const match of text.matchAll(BOLD_TAG)) {
    if (match.index > start) parts.push({ text: text.slice(start, match.index), bold })
    const opening = match[0] === '<b>'
    if (opening === bold) valid = false
    bold = opening
    start = match.index + match[0].length
  }
  if (start < text.length) parts.push({ text: text.slice(start), bold })
  if (valid && !bold) return parts
  return [{ text: text.replace(BOLD_TAG, ''), bold: false }]
}
