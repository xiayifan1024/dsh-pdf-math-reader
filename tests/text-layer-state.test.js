import assert from 'node:assert/strict'
import test from 'node:test'
import { createTextLayerTracker } from '../src/text-layer-state.js'
import {
  beginPerfRequest,
  finishPerfRequest,
  markPerfStage,
  perfLog,
  resetPerf,
  startPerfSession,
} from '../src/perf.js'

function withPerf(t) {
  const previousDev = Object.getOwnPropertyDescriptor(globalThis, '__PMR_DEV__')
  const previousPerf = Object.getOwnPropertyDescriptor(globalThis, '__PMR_PERF__')
  globalThis.__PMR_DEV__ = true
  globalThis.__PMR_PERF__ = true
  resetPerf()
  t.after(() => {
    resetPerf()
    if (previousDev === undefined) delete globalThis.__PMR_DEV__
    else Object.defineProperty(globalThis, '__PMR_DEV__', previousDev)
    if (previousPerf === undefined) delete globalThis.__PMR_PERF__
    else Object.defineProperty(globalThis, '__PMR_PERF__', previousPerf)
  })
}

function bindingFor(request, renderVersion) {
  request.renderVersion = renderVersion
  return { request, renderVersion }
}

function maybeMarkInteractive(tracker, binding, pageIndex) {
  const marker = tracker.read(binding, { pageIndex, sessionId: 1, revision: 0 })
  if (marker === null || !tracker.isCurrentMarker(marker)) return false
  return markPerfStage(binding.request, 'interactive', {
    page: pageIndex,
    reason: marker.mode,
  })
}

test('1 -> 2 -> 1 delayed text layer cannot make the new request interactive', (t) => {
  withPerf(t)
  startPerfSession()
  const tracker = createTextLayerTracker()
  const firstRequest = beginPerfRequest('open', { page: 0 })
  const firstBinding = bindingFor(firstRequest, 1)
  const firstTicket = tracker.beginPaint(firstBinding, 1)
  assert.equal(
    firstTicket.complete({ pageIndex: 0, sessionId: 1, revision: 0, mode: 'text' }),
    true,
  )
  assert.equal(maybeMarkInteractive(tracker, firstBinding, 0), true)
  finishPerfRequest(firstRequest, 'completed')

  const secondRequest = beginPerfRequest('page', { page: 1 })
  const secondBinding = bindingFor(secondRequest, 2)
  const secondTicket = tracker.beginPaint(secondBinding, 2)
  assert.equal(secondTicket.complete({ pageIndex: 1, sessionId: 1, revision: 0, mode: 'text' }), true)

  const thirdRequest = beginPerfRequest('page', { page: 0 })
  const thirdBinding = bindingFor(thirdRequest, 3)
  const thirdTicket = tracker.beginPaint(thirdBinding, 3)
  // Two paint opportunities pass while the new text layer is still pending.
  assert.equal(maybeMarkInteractive(tracker, thirdBinding, 0), false)
  // A late old text-layer completion is rejected, not relabeled as version 3.
  assert.equal(
    firstTicket.complete({ pageIndex: 0, sessionId: 1, revision: 0, mode: 'text' }),
    false,
  )
  assert.equal(tracker.read(thirdBinding, { pageIndex: 0, sessionId: 1, revision: 0 }), null)
  assert.equal(maybeMarkInteractive(tracker, thirdBinding, 0), false)
  // Only the text layer created by version 3 can complete this request.
  assert.equal(
    thirdTicket.complete({ pageIndex: 0, sessionId: 1, revision: 0, mode: 'text' }),
    true,
  )
  assert.equal(maybeMarkInteractive(tracker, thirdBinding, 0), true)
  assert.equal(maybeMarkInteractive(tracker, thirdBinding, 0), false)
  const interactive = perfLog().filter(
    (event) => event.requestId === thirdRequest.id && event.stage === 'interactive',
  )
  assert.equal(interactive.length, 1)
})

test('same-page zoom clears the old marker and binds a new render version', (t) => {
  withPerf(t)
  startPerfSession()
  const tracker = createTextLayerTracker()
  const pageRequest = beginPerfRequest('page', { page: 4 })
  const pageBinding = bindingFor(pageRequest, 1)
  const pageTicket = tracker.beginPaint(pageBinding, 1)
  pageTicket.complete({ pageIndex: 4, sessionId: 1, revision: 0, mode: 'text' })
  assert.equal(maybeMarkInteractive(tracker, pageBinding, 4), true)
  finishPerfRequest(pageRequest, 'completed')

  const zoomRequest = beginPerfRequest('zoom', { page: 4 })
  const zoomBinding = bindingFor(zoomRequest, 2)
  const zoomTicket = tracker.beginPaint(zoomBinding, 2)
  assert.equal(maybeMarkInteractive(tracker, zoomBinding, 4), false)
  assert.equal(
    pageTicket.complete({ pageIndex: 4, sessionId: 1, revision: 0, mode: 'text' }),
    false,
  )
  assert.equal(
    zoomTicket.complete({ pageIndex: 4, sessionId: 1, revision: 0, mode: 'text' }),
    true,
  )
  assert.equal(maybeMarkInteractive(tracker, zoomBinding, 4), true)
  const interactive = perfLog().filter(
    (event) => event.requestId === zoomRequest.id && event.stage === 'interactive',
  )
  assert.equal(interactive.length, 1)
})

test('a failed retry records only failure, and empty text keeps its own mode', (t) => {
  withPerf(t)
  startPerfSession()
  const tracker = createTextLayerTracker()
  const failedRequest = beginPerfRequest('page', { page: 2 })
  const failedBinding = bindingFor(failedRequest, 1)
  const failedTicket = tracker.beginPaint(failedBinding, 1)
  assert.equal(failedTicket.fail(), true)
  assert.equal(failedTicket.complete({ pageIndex: 2, sessionId: 1, revision: 0, mode: 'text' }), false)
  assert.equal(maybeMarkInteractive(tracker, failedBinding, 2), false)
  assert.equal(tracker.read(failedBinding, { pageIndex: 2, sessionId: 1, revision: 0 }), null)

  const retryRequest = beginPerfRequest('page', { page: 2 })
  const retryBinding = bindingFor(retryRequest, 2)
  const retryTicket = tracker.beginPaint(retryBinding, 2)
  assert.equal(failedTicket.fail(), false)
  assert.equal(
    retryTicket.complete({ pageIndex: 2, sessionId: 1, revision: 0, mode: 'empty' }),
    true,
  )
  assert.equal(maybeMarkInteractive(tracker, retryBinding, 2), true)
  const stage = perfLog().find(
    (event) => event.requestId === retryRequest.id && event.stage === 'interactive',
  )
  assert.equal(stage.reason, 'empty')
})

test('a page or revision mismatch cannot read a marker from another binding', (t) => {
  withPerf(t)
  startPerfSession()
  const tracker = createTextLayerTracker()
  const request = beginPerfRequest('page', { page: 0 })
  const binding = bindingFor(request, 1)
  const ticket = tracker.beginPaint(binding, 1)
  ticket.complete({ pageIndex: 0, sessionId: 1, revision: 0, mode: 'text' })
  assert.ok(tracker.read(binding, { pageIndex: 0, sessionId: 1, revision: 0 }))
  assert.equal(tracker.read(binding, { pageIndex: 1, sessionId: 1, revision: 0 }), null)
  assert.equal(tracker.read(binding, { pageIndex: 0, sessionId: 1, revision: 1 }), null)
  assert.equal(tracker.read({ ...binding, renderVersion: 2 }, { pageIndex: 0, sessionId: 1, revision: 0 }), null)
})
