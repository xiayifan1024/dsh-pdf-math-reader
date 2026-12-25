import assert from 'node:assert/strict'
import test from 'node:test'
import {
  DEFAULT_TRANSLATION_KEY,
  normalizeTranslationKey,
  translationKeyFromEvent,
} from '../src/translation-key.js'
import { en, format, translate, zh } from '../src/locales.js'

test('translation keys round-trip and accept keys near the arrows', () => {
  assert.equal(translationKeyFromEvent({ key: 't' }), DEFAULT_TRANSLATION_KEY)
  assert.equal(translationKeyFromEvent({ key: '0', code: 'Numpad0' }), '0')
  for (const key of ['End', 'PageDown', '/', '.', 'K', '0']) {
    assert.equal(normalizeTranslationKey(key), key)
    assert.equal(translationKeyFromEvent({ key }), key)
  }
  assert.equal(translationKeyFromEvent({ key: 'k' }), 'K')
})

test('reserved keys and invalid stored values cannot trigger translation', () => {
  for (const key of ['a', 'A', 'd', 'D', 'ArrowLeft', 'ArrowRight', 'ArrowUp',
    'ArrowDown', 'Tab', 'Escape', 'Enter', ' ', null, undefined, 3, 'Ctrl+T']) {
    assert.equal(normalizeTranslationKey(key), null)
  }
})

test('modified, composing and repeated keys are ignored', () => {
  for (const flag of ['repeat', 'isComposing', 'metaKey', 'ctrlKey', 'altKey', 'shiftKey']) {
    assert.equal(translationKeyFromEvent({ key: 'End', [flag]: true }), null)
  }
})

test('both footer translations show the selected shortcut', () => {
  for (const locale of [en, zh]) {
    const translator = (key, values) => format(locale[key], values)
    assert.match(translate(translator, 'status.shortcuts', { key: 'End' }), /End/)
  }
})
