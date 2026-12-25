import assert from 'node:assert/strict'
import test from 'node:test'
import {
  renderEquationCropCanvas,
  renderPdfPage,
  renderThumbnail,
} from '../src/pdf.js'
import { perfSummary, resetPerf, startPerfSession } from '../src/perf.js'

function deferred() {
  let resolve
  let reject
  const promise = new Promise((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

const tick = () => new Promise((resolve) => setTimeout(resolve, 0))

function fakeCanvas() {
  const context = {
    setTransform() {},
    fillRect() {},
    drawImage() {},
  }
  return { width: 0, height: 0, style: {}, getContext: () => context }
}

function fakePage(gate, viewport = { width: 100, height: 200 }) {
  return {
    rotate: 0,
    getViewport: (options) => ({
      ...options,
      width: viewport.width * (options.scale ?? 1),
      height: viewport.height * (options.scale ?? 1),
    }),
    render() {
      return { promise: gate.promise, cancel() {} }
    },
  }
}

function enablePerf(t) {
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

function stubEnvironment(t, { withDocument = false } = {}) {
  const previousWindow = Object.getOwnPropertyDescriptor(globalThis, 'window')
  const previousDocument = Object.getOwnPropertyDescriptor(globalThis, 'document')
  globalThis.window = { devicePixelRatio: 1 }
  if (withDocument) {
    globalThis.document = { createElement: () => fakeCanvas() }
  }
  t.after(() => {
    if (previousWindow === undefined) delete globalThis.window
    else Object.defineProperty(globalThis, 'window', previousWindow)
    if (previousDocument === undefined) delete globalThis.document
    else Object.defineProperty(globalThis, 'document', previousDocument)
  })
}

test('a page render finishing after a document switch does not count in the new session', async (t) => {
  enablePerf(t)
  stubEnvironment(t)
  startPerfSession()
  const gate = deferred()
  const pending = renderPdfPage(fakePage(gate), fakeCanvas(), 1, undefined)
  await tick()
  assert.equal(perfSummary().counters['renderAttempt:page'].count, 1)
  startPerfSession()
  assert.equal(perfSummary().counters['renderAttempt:page'], undefined)
  gate.resolve()
  await pending
  assert.equal(perfSummary().counters['render:page'], undefined)
  assert.equal(perfSummary().counters['renderAttempt:page'], undefined)

  await renderPdfPage(fakePage({ promise: Promise.resolve() }), fakeCanvas(), 1, undefined)
  assert.equal(perfSummary().counters['renderAttempt:page'].count, 1)
  assert.equal(perfSummary().counters['render:page'].count, 1)
})

test('a thumbnail finishing after a document switch does not count in the new session', async (t) => {
  enablePerf(t)
  stubEnvironment(t)
  startPerfSession()
  const gate = deferred()
  const pending = renderThumbnail(fakePage(gate), fakeCanvas(), 50)
  await tick()
  assert.equal(perfSummary().counters['renderAttempt:thumbnail'].count, 1)
  startPerfSession()
  gate.resolve()
  await pending
  assert.equal(perfSummary().counters['renderAttempt:thumbnail'], undefined)
  assert.equal(perfSummary().counters['render:thumbnail'], undefined)

  await renderThumbnail(
    fakePage({ promise: Promise.resolve() }),
    fakeCanvas(),
    50,
  )
  assert.equal(perfSummary().counters['renderAttempt:thumbnail'].count, 1)
})

test('an equation crop finishing after a document switch does not count in the new session', async (t) => {
  enablePerf(t)
  stubEnvironment(t, { withDocument: true })
  startPerfSession()
  const gate = deferred()
  const pending = renderEquationCropCanvas(
    fakePage(gate, { width: 600, height: 300 }),
    [0, 0, 200, 100],
    { displayWidth: 200, devicePixelRatio: 1 },
  )
  await tick()
  assert.equal(perfSummary().counters['renderAttempt:crop'].count, 1)
  startPerfSession()
  gate.resolve()
  await pending
  assert.equal(perfSummary().counters['renderAttempt:crop'], undefined)
  assert.equal(perfSummary().counters['render:crop'], undefined)

  await renderEquationCropCanvas(
    fakePage({ promise: Promise.resolve() }, { width: 600, height: 300 }),
    [0, 0, 200, 100],
    { displayWidth: 200, devicePixelRatio: 1 },
  )
  assert.equal(perfSummary().counters['renderAttempt:crop'].count, 1)
  assert.equal(perfSummary().counters['render:crop'].count, 1)
})
