import assert from 'node:assert/strict'
import test from 'node:test'
import {
  beginPerfRequest,
  cancelPerfRequest,
  currentPerfSession,
  failPerfRequest,
  finishPerfRequest,
  markPerfStage,
  perfEnabled,
  perfLog,
  perfSessionId,
  perfSummary,
  recordPerfCount,
  recordPerfCountFor,
  recordPerfGauge,
  recordPerfGaugeFor,
  resetPerf,
  startPerfObserver,
  startPerfSession,
  supersedePerfRequest,
} from '../src/perf.js'

function withPerf(t, enabled = true) {
  const previousDev = Object.getOwnPropertyDescriptor(globalThis, '__PMR_DEV__')
  const previousPerf = Object.getOwnPropertyDescriptor(globalThis, '__PMR_PERF__')
  globalThis.__PMR_DEV__ = enabled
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

test('performance tracing is inert outside a development build', (t) => {
  withPerf(t, false)
  assert.equal(perfEnabled(), false)
  assert.equal(beginPerfRequest('page', { page: 1 }), null)
  recordPerfCount('render:page', 1, 12)
  recordPerfGauge('cacheBytes', 42)
  assert.equal(perfLog().length, 0)
  const summary = perfSummary()
  assert.deepEqual(summary.counters, {})
  assert.deepEqual(summary.gauges, {})
})

test('requests record separate completed, superseded, cancelled and failed outcomes', (t) => {
  withPerf(t)
  const session = startPerfSession()
  assert.equal(currentPerfSession(), session)
  assert.match(session, /^session-\d+$/)

  const completed = beginPerfRequest('page', { page: 2 })
  markPerfStage(completed, 'visible', {
    page: 2,
    pixelWidth: 1224,
    pixelHeight: 1584,
    reason: 'exact-hit',
  })
  finishPerfRequest(completed, 'completed', { page: 2 })

  const superseded = beginPerfRequest('page', { page: 3 })
  supersedePerfRequest(superseded)

  const cancelled = beginPerfRequest('page', { page: 4 })
  cancelPerfRequest(cancelled)

  const failed = beginPerfRequest('page', { page: 5 })
  failPerfRequest(failed)

  const summary = perfSummary()
  assert.deepEqual(summary.requests.page, {
    completed: 1,
    superseded: 1,
    cancelled: 1,
    failed: 1,
  })
  assert.ok(summary.events > 0)
})

test('events whitelist fields and never include names or text', (t) => {
  withPerf(t)
  startPerfSession()
  const request = beginPerfRequest('open', {
    page: 14,
    filename: 'private-paper.pdf',
    text: 'secret paragraph',
  })
  markPerfStage(request, 'visible', {
    page: 14,
    pixelWidth: 1608,
    pixelHeight: 2080,
    reason: 'x'.repeat(200),
    dataUrl: 'data:image/png;base64,AAAA',
  })
  finishPerfRequest(request, 'completed', { path: 'C:/private/file.pdf' })
  const events = perfLog()
  const serialized = JSON.stringify(events)
  assert.doesNotMatch(serialized, /private-paper/)
  assert.doesNotMatch(serialized, /secret paragraph/)
  assert.doesNotMatch(serialized, /data:image/)
  const visible = events.find((event) => event.stage === 'visible')
  assert.equal(visible.page, 14)
  assert.equal(visible.pixelWidth, 1608)
  assert.equal(visible.pixelHeight, 2080)
  assert.ok(visible.reason.length <= 60)
  assert.ok(visible.durationMs >= 0)
  assert.equal(events[0].filename, undefined)
})

test('counters and gauges keep totals and peak values', (t) => {
  withPerf(t)
  recordPerfCount('render:page', 1, 10)
  recordPerfCount('render:page', 1, 20)
  recordPerfGauge('cacheBytes', 100)
  recordPerfGauge('cacheBytes', 50)
  recordPerfGauge('cacheBytes', 180)
  const summary = perfSummary()
  assert.equal(summary.counters['render:page'].count, 2)
  assert.equal(summary.counters['render:page'].totalMs, 30)
  assert.equal(summary.counters['render:page'].maxMs, 20)
  assert.equal(summary.gauges.cacheBytes.value, 180)
  assert.equal(summary.gauges.cacheBytes.peak, 180)
})

test('the event log is bounded', (t) => {
  withPerf(t)
  startPerfSession()
  for (let index = 0; index < 2200; index += 1) {
    const request = beginPerfRequest('page', { page: index })
    finishPerfRequest(request, 'completed')
  }
  const log = perfLog()
  assert.equal(log.length, 4000)
  assert.equal(log[0].type, 'request-start')
  assert.equal(log[0].requestId, 'request-201')
  assert.equal(log[log.length - 1].type, 'request-end')
  assert.equal(log[log.length - 1].requestId, 'request-2200')
  assert.equal(perfSummary().requests.page.completed, 2200)
})

test('stages are recorded once per request and late stages need a live request', (t) => {
  withPerf(t)
  startPerfSession()
  const request = beginPerfRequest('page', { page: 4 })
  request.renderVersion = 7
  assert.equal(markPerfStage(request, 'visible', { page: 4 }), true)
  assert.equal(markPerfStage(request, 'visible', { page: 4 }), false)
  assert.equal(markPerfStage(request, 'hd', { page: 4, reason: 'hit' }), true)
  finishPerfRequest(request, 'completed')
  // Legitimate late stages from the same bound request/render version remain
  // allowed once each; duplicates and unrelated repeats are rejected.
  assert.equal(markPerfStage(request, 'interactive', { page: 4 }), true)
  assert.equal(markPerfStage(request, 'interactive', { page: 4 }), false)
  const visibleEvents = perfLog().filter(
    (event) => event.type === 'stage' && event.stage === 'visible',
  )
  assert.equal(visibleEvents.length, 1)
  assert.equal(visibleEvents[0].version, 7)

  const superseded = beginPerfRequest('page', { page: 5 })
  supersedePerfRequest(superseded)
  assert.equal(markPerfStage(superseded, 'visible', { page: 5 }), false)
  const cancelled = beginPerfRequest('page', { page: 6 })
  cancelPerfRequest(cancelled)
  assert.equal(markPerfStage(cancelled, 'visible', { page: 6 }), false)
  const failed = beginPerfRequest('page', { page: 7 })
  finishPerfRequest(failed, 'failed')
  assert.equal(markPerfStage(failed, 'visible', { page: 7 }), false)
  const unchanged = beginPerfRequest('zoom', { page: 7 })
  finishPerfRequest(unchanged, 'unchanged')
  assert.equal(perfSummary().requests.zoom.unchanged, 1)
})

test('starting a new session isolates and releases previous counters and events', (t) => {
  withPerf(t)
  const firstSession = startPerfSession()
  recordPerfCount('render:page', 1, 12)
  recordPerfGauge('cacheBytes', 120)
  const firstRequest = beginPerfRequest('open', { page: 0 })
  markPerfStage(firstRequest, 'visible', { page: 0 })
  finishPerfRequest(firstRequest, 'completed')
  assert.equal(perfSummary().requests.open.completed, 1)

  const secondSession = startPerfSession()
  assert.notEqual(secondSession, firstSession)
  const summary = perfSummary()
  assert.equal(summary.session, secondSession)
  assert.equal(summary.events, 0)
  assert.deepEqual(summary.requests, {})
  assert.deepEqual(summary.counters, {})
  assert.deepEqual(summary.gauges, {})
  assert.equal(perfLog().length, 0)
  // Objects from the previous session can no longer mutate the new summary.
  assert.equal(markPerfStage(firstRequest, 'hd', { page: 0 }), false)
  assert.equal(finishPerfRequest(firstRequest, 'failed'), false)
  assert.deepEqual(perfSummary().requests, {})
})

test('a fast page turn supersedes the old request and ignores its late stages', (t) => {
  withPerf(t)
  startPerfSession()
  const first = beginPerfRequest('page', { page: 1 })
  const second = beginPerfRequest('page', { page: 2 })
  supersedePerfRequest(first)
  assert.equal(markPerfStage(first, 'visible', { page: 1 }), false)
  assert.equal(markPerfStage(second, 'visible', { page: 2 }), true)
  finishPerfRequest(second, 'completed', { page: 2 })
  assert.deepEqual(perfSummary().requests.page, {
    completed: 1,
    superseded: 1,
    cancelled: 0,
    failed: 0,
  })
  const stages = perfLog().filter((event) => event.type === 'stage')
  assert.equal(stages.length, 1)
  assert.equal(stages[0].page, 2)
})

test('a same-page zoom gets its own request without duplicating stage names', (t) => {
  withPerf(t)
  startPerfSession()
  const page = beginPerfRequest('page', { page: 4 })
  page.renderVersion = 1
  markPerfStage(page, 'visible', { page: 4, pixelWidth: 804, pixelHeight: 1040 })
  finishPerfRequest(page, 'completed')
  const zoom = beginPerfRequest('zoom', { page: 4 })
  zoom.renderVersion = 2
  markPerfStage(zoom, 'visible', { page: 4, pixelWidth: 1000, pixelHeight: 1294 })
  finishPerfRequest(zoom, 'completed')
  assert.equal(perfSummary().requests.page.completed, 1)
  assert.equal(perfSummary().requests.zoom.completed, 1)
  const stages = perfLog().filter((event) => event.type === 'stage')
  assert.deepEqual(
    stages.map((event) => [event.requestId, event.version]),
    [
      [page.id, 1],
      [zoom.id, 2],
    ],
  )
})

test('resetPerf gives the next session a fresh identity even when its label restarts', (t) => {
  withPerf(t)
  const firstSession = startPerfSession()
  const oldRequest = beginPerfRequest('page', { page: 1 })
  markPerfStage(oldRequest, 'visible', { page: 1 })
  finishPerfRequest(oldRequest, 'completed')
  resetPerf()
  // resetPerf clears the displayed sequence, while the internal epoch must
  // never be reused.
  const nextSession = startPerfSession()
  assert.equal(nextSession, firstSession)
  const newRequest = beginPerfRequest('page', { page: 2 })
  assert.equal(markPerfStage(oldRequest, 'hd', { page: 1 }), false)
  assert.equal(finishPerfRequest(oldRequest, 'failed'), false)
  markPerfStage(newRequest, 'visible', { page: 2 })
  finishPerfRequest(newRequest, 'completed')
  const stages = perfLog().filter((event) => event.type === 'stage')
  assert.equal(stages.length, 1)
  assert.equal(stages[0].page, 2)
  assert.equal(stages[0].requestId, newRequest.id)
})

test('delayed counters and gauges captured from an old session are ignored', (t) => {
  withPerf(t)
  startPerfSession()
  const oldEpoch = perfSessionId()
  recordPerfCountFor(oldEpoch, 'old:work', 1, 5)
  recordPerfGaugeFor(oldEpoch, 'old:gauge', 10)
  assert.equal(perfSummary().counters['old:work'].count, 1)
  startPerfSession()
  const newEpoch = perfSessionId()
  assert.notEqual(newEpoch, oldEpoch)
  recordPerfCountFor(oldEpoch, 'old:work', 1, 5)
  recordPerfGaugeFor(oldEpoch, 'old:gauge', 20)
  assert.equal(perfSummary().counters['old:work'], undefined)
  assert.equal(perfSummary().gauges['old:gauge'], undefined)
  recordPerfCountFor(newEpoch, 'new:work', 1, 3)
  recordPerfGaugeFor(newEpoch, 'new:gauge', 7)
  assert.equal(perfSummary().counters['new:work'].count, 1)
  assert.equal(perfSummary().gauges['new:gauge'].value, 7)
})

test('the long-task observer ignores samples that started before the session', async (t) => {
  withPerf(t)
  const previousObserver = Object.getOwnPropertyDescriptor(globalThis, 'PerformanceObserver')
  const observers = []
  globalThis.PerformanceObserver = class {
    constructor(callback) {
      this.callback = callback
      observers.push(this)
    }
    observe() {}
    disconnect() {}
  }
  t.after(() => {
    if (previousObserver === undefined) delete globalThis.PerformanceObserver
    else Object.defineProperty(globalThis, 'PerformanceObserver', previousObserver)
  })
  startPerfObserver()
  startPerfSession()
  const now = performance.now()
  observers[0].callback({
    getEntries: () => [
      { startTime: now - 1000, duration: 80 },
      { startTime: performance.now(), duration: 60 },
    ],
  })
  const summary = perfSummary()
  assert.equal(summary.counters.longTask.count, 1)
  assert.equal(summary.counters.longTask.totalMs, 60)
})

test('queued rail frame and late preview callbacks cannot count after reset', (t) => {
  withPerf(t)
  startPerfSession()
  const oldEpoch = perfSessionId()
  const oldRequest = beginPerfRequest('page', { page: 1 })
  oldRequest.renderVersion = 1
  // Simulate resetPerf() between scheduling the frame callback / preview task
  // and its completion, while the document and request binding stay alive.
  resetPerf()
  for (const name of [
    'rail:visible-cards',
    'rail:preload',
    'rail:preload-ready',
    'rail:hd-upgrade',
    'rail:errors',
    'rail:reentry',
    'rail:disabled',
    'rail:no-cards',
  ]) {
    recordPerfCountFor(oldEpoch, name, 1)
  }
  assert.equal(markPerfStage(oldRequest, 'rail', { page: 1 }), false)
  const afterReset = perfSummary()
  assert.deepEqual(afterReset.counters, {})
  assert.equal(afterReset.events, 0)
  assert.deepEqual(afterReset.requests, {})

  // A request created after the reset uses the new epoch and reports normally.
  const newEpoch = perfSessionId()
  const newRequest = beginPerfRequest('page', { page: 2 })
  newRequest.renderVersion = 1
  recordPerfCountFor(newEpoch, 'rail:visible-cards', 1)
  assert.equal(markPerfStage(newRequest, 'rail', { page: 2 }), true)
  assert.equal(perfSummary().counters['rail:visible-cards'].count, 1)
  assert.equal(perfSummary().events, 2)
})
