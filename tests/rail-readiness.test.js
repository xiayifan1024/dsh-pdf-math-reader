import assert from 'node:assert/strict'
import test from 'node:test'
import {
  classifyRailCards,
  createRailReadiness,
} from '../src/rail-readiness.js'

const meta = {
  requestId: 'request-1',
  renderVersion: 3,
  pageIndex: 2,
  sessionId: 1,
  revision: 0,
}

test('visible cards are separated from the preload margin and hidden cards', () => {
  const viewport = { left: 0, top: 0, right: 200, bottom: 300 }
  const cards = [
    { id: 'visible', rect: { left: 10, top: 10, right: 60, bottom: 60, width: 50, height: 50 } },
    { id: 'preload', rect: { left: 10, top: 480, right: 60, bottom: 520, width: 50, height: 40 } },
    { id: 'far', rect: { left: 10, top: 900, right: 60, bottom: 940, width: 50, height: 40 } },
    { id: 'hidden', rect: { left: 10, top: 10, right: 10, bottom: 60, width: 0, height: 50 } },
  ]
  const { visible, preload } = classifyRailCards(cards, viewport, 240)
  assert.deepEqual([...visible], ['visible'])
  assert.deepEqual([...preload], ['preload'])
})

test('rail readiness fixes the visible set once and needs every visible card', () => {
  const rail = createRailReadiness()
  rail.begin(meta)
  assert.equal(rail.matches(meta), true)
  assert.equal(rail.recordReady('a', 'cache').locked, false)
  const locked = rail.lock(['a', 'b'], ['preload'])
  assert.equal(locked.locked, true)
  assert.equal(locked.visibleCount, 2)
  assert.equal(locked.preloadCount, 1)
  assert.equal(locked.readyCount, 1)
  assert.equal(locked.complete, false)
  assert.equal(rail.lock(['a'], []).locked, false)

  assert.equal(rail.recordReady('a', 'reuse').duplicate, true)
  assert.equal(rail.recordReady('preload', 'reuse').preload, true)
  const complete = rail.recordReady('b', 'reuse')
  assert.equal(complete.visible, true)
  assert.equal(complete.completes, true)
  assert.equal(rail.isComplete(), true)
  assert.equal(rail.markRecorded(), true)
  assert.equal(rail.markRecorded(), false)
  assert.equal(rail.isRecorded(), true)
})

test('HD upgrades and later re-entry do not change first-preview readiness', () => {
  const rail = createRailReadiness()
  rail.begin(meta)
  rail.recordReady('a', 'reuse')
  rail.lock(['a'], ['p'])
  assert.equal(rail.isComplete(), true)
  assert.equal(rail.recordUpgrade('a').visible, true)
  assert.equal(rail.recordUpgrade('a').visible, true)
  assert.equal(rail.recordReentry('a'), false)
  assert.equal(rail.recordReentry('p'), true)
  assert.equal(rail.recordReentry('p'), false)
  assert.equal(rail.recordReady('p', 'hd').preload, true)
  assert.equal(rail.isComplete(), true)
})

test('a visible card error is counted separately and never completes the rail', () => {
  const rail = createRailReadiness()
  rail.begin(meta)
  rail.lock(['a', 'b'], [])
  assert.equal(rail.recordError('a').visible, true)
  rail.recordReady('b', 'fallback')
  assert.equal(rail.isComplete(), false)
  assert.equal(rail.markRecorded(), false)
  assert.equal(rail.snapshot().errors, 1)
})

test('a page with no visible cards is distinct from a preload-only page', () => {
  const rail = createRailReadiness()
  rail.begin(meta)
  const none = rail.lock([], [])
  assert.equal(none.noCards, true)
  assert.equal(none.complete, false)
  assert.equal(rail.isComplete(), false)
  assert.equal(rail.markRecorded(), false)

  rail.begin({ ...meta, pageIndex: 3 })
  const preloadOnly = rail.lock([], ['p'])
  assert.equal(preloadOnly.noCards, true)
  assert.equal(preloadOnly.preloadCount, 1)
  assert.equal(rail.isComplete(), false)
})

test('begin resets metrics for a new request or render version', () => {
  const rail = createRailReadiness()
  rail.begin(meta)
  rail.lock(['a'], [])
  rail.recordReady('a', 'reuse')
  assert.equal(rail.isComplete(), true)
  const next = { ...meta, requestId: 'request-2', renderVersion: 4 }
  rail.begin(next)
  assert.equal(rail.matches(meta), false)
  assert.equal(rail.matches(next), true)
  assert.equal(rail.isComplete(), false)
  assert.equal(rail.lock(['b'], []).visibleCount, 1)
})
