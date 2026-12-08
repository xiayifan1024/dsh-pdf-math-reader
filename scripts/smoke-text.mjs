import assert from 'node:assert/strict'
import { PDFDocument, StandardFonts } from 'pdf-lib'
import * as pdfjs from '../assets/pdf.min.mjs'
import { composeReading } from '../src/article.js'
import { readBoldText } from '../src/emphasis.js'
import { buildPageModel, findParagraphByAnchor } from '../src/pdf.js'
const viewport = { transform: [1, 0, 0, -1, 0, 800], width: 600, height: 800, scale: 1 }
const model = buildPageModel(pdfjs, {
  items: [
    { str: 'Hel', transform: [10, 0, 0, 10, 100, 700], width: 20, height: 10, hasEOL: false },
    { str: 'lo', transform: [10, 0, 0, 10, 120, 700], width: 10, height: 10, hasEOL: false },
  ],
}, viewport)
assert.equal(model.lines[0].text, 'Hello')

const twoColumn = buildPageModel(
  pdfjs,
  {
    items: [
      { str: 'Left column first line', transform: [10, 0, 0, 10, 50, 700], width: 180, height: 10, hasEOL: true },
      { str: 'Left column second line', transform: [10, 0, 0, 10, 50, 680], width: 180, height: 10, hasEOL: true },
      { str: 'Right column starts higher', transform: [10, 0, 0, 10, 320, 400], width: 200, height: 10, hasEOL: true },
    ],
  },
  viewport,
)
assert.ok(twoColumn.paragraphs.length >= 2)
assert.match(twoColumn.paragraphs[twoColumn.paragraphs.length - 1].text, /^Right column/)
console.log('two-column reset test passed')

const wrappedHeading = buildPageModel(pdfjs, {
  items: [
    { str: '3.1', transform: [10, 0, 0, 10, 50, 700], width: 13, height: 10, fontName: 'bold' },
    { str: 'Comparison Between Direct Answer and', transform: [10, 0, 0, 10, 74, 700], width: 180, height: 10, fontName: 'bold' },
    { str: 'Chain-of-Thought', transform: [10, 0, 0, 10, 74, 687], width: 80, height: 10, fontName: 'bold' },
    { str: 'To understand the strengths and limitations', transform: [10, 0, 0, 10, 50, 674], width: 190, height: 10, fontName: 'regular' },
  ],
}, viewport)
assert.equal(wrappedHeading.paragraphs.length, 2)
const [heading, body] = wrappedHeading.paragraphs
assert.equal(heading.translateText, '3.1 Comparison Between Direct Answer and Chain-of-Thought')
assert.equal(heading.lines.length, 2)
assert.ok(heading.lines.every((line) => line.paragraphId === heading.id))
assert.match(body.text, /^To understand/)

const fixture = await PDFDocument.create()
const page = fixture.addPage([600, 800])
const regular = await fixture.embedFont(StandardFonts.TimesRoman)
const bold = await fixture.embedFont(StandardFonts.TimesRomanBoldItalic)
const options = { x: 50, size: 10, font: regular }
page.drawText('3.1 Streaming results', { ...options, y: 710, font: bold })
const prefix = 'We propose '
const phrase = 'streaming thinking'
page.drawText(prefix, { ...options, y: 680 })
const phraseX = options.x + regular.widthOfTextAtSize(prefix, options.size)
page.drawText(phrase, { ...options, x: phraseX, y: 680, font: bold })
page.drawText(' for language models.', {
  ...options,
  x: phraseX + bold.widthOfTextAtSize(phrase, options.size),
  y: 680,
})
page.drawText('The contributions of this work are fourfold.', { ...options, y: 650 })
page.drawText('1 Appendix A discusses the practical applications.', { ...options, y: 620 })

pdfjs.GlobalWorkerOptions.workerSrc = new URL('../assets/pdf.worker.min.mjs', import.meta.url).href
const pdf = await pdfjs.getDocument({ data: await fixture.save() }).promise
try {
  const pdfPage = await pdf.getPage(1)
  const content = await pdfPage.getTextContent()
  const pageModel = buildPageModel(pdfjs, content, pdfPage.getViewport({ scale: 1 }), {
    pageIndex: 1,
  })
  const { blocks, units } = composeReading(pageModel)
  assert.deepEqual(blocks.map((block) => block.role), [
    'heading', 'paragraph', 'paragraph', 'paragraph',
  ])
  assert.equal(units[1].translateText, 'We propose <b>streaming thinking</b> for language models.')
  assert.equal(units[1].text, 'We propose streaming thinking for language models.')
  assert.deepEqual(readBoldText('Use <b>this term</b> in the translation.'), [
    { text: 'Use ', bold: false },
    { text: 'this term', bold: true },
    { text: ' in the translation.', bold: false },
  ])
} finally {
  await pdf.destroy()
}

const shifted = [
  { id: 'p1', text: 'Completely unrelated paragraph.' },
  { id: 'p2', text: 'The saved sentence appears in this paragraph.' },
]
assert.equal(
  findParagraphByAnchor(shifted, 'p1', 'saved sentence appears').id,
  'p2',
)
assert.equal(findParagraphByAnchor(shifted, 'p1', 'not present at all'), undefined)
console.log('note anchor re-resolution test passed')
console.log('adjacent fragment test passed')
