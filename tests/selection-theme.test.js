import assert from 'node:assert/strict'
import test from 'node:test'
import { CSS } from '../src/styles.js'

function ruleBody(selector) {
  const start = CSS.indexOf(`${selector} {`)
  assert.ok(start >= 0, `missing rule ${selector}`)
  const open = CSS.indexOf('{', start)
  let depth = 0
  for (let index = open; index < CSS.length; index += 1) {
    if (CSS[index] === '{') depth += 1
    else if (CSS[index] === '}') {
      depth -= 1
      if (depth === 0) return CSS.slice(open + 1, index)
    }
  }
  throw new Error(`unterminated rule ${selector}`)
}

test('PDF selection marks use a fixed dark stroke independent of host theme', () => {
  const page = ruleBody('.pmr-page')
  assert.match(page, /--pmr-pdf-selection-stroke:\s*#111827/)
  assert.match(page, /--pmr-pdf-selection-fill:/)
  for (const selector of [
    '.pmr-eq-box',
    '.pmr-fig-editor-box',
    '.pmr-fig-editor-handle',
  ]) {
    const body = ruleBody(selector)
    assert.match(body, /--pmr-pdf-selection-stroke/)
    assert.doesNotMatch(body, /--dsw-alias-/)
  }
  const selectorLayer = ruleBody('.pmr-eq-selector')
  assert.doesNotMatch(selectorLayer, /--dsw-alias-/)
  assert.match(selectorLayer, /rgba\(15,\s*23,\s*42/)
})

test('other interface chrome keeps its theme-colored accents', () => {
  assert.match(ruleBody('.pmr-btn-primary'), /--dsw-alias-brand-primary/)
  assert.match(ruleBody('.pmr-eq-card.is-active'), /--dsw-alias-brand-primary/)
  assert.match(ruleBody('.pmr-viewswitch button.is-active'), /--dsw-alias-brand-primary/)
})
