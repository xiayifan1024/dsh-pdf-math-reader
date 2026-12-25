import assert from 'node:assert/strict'
import test from 'node:test'
import { createPageCaches, readRaster, releaseRaster } from '../src/cache.js'
import { storeRasterSnapshot } from '../src/raster-snapshot.js'
import {
  perfSessionId,
  perfSummary,
  resetPerf,
  startPerfSession,
} from '../src/perf.js'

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

function bitmap(width = 100, height = 100) {
  return {
    width,
    height,
    closed: false,
    close() {
      this.closed = true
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

test('a current-page snapshot after reset keeps its bitmap but not its old cache peak', async (t) => {
  enablePerf(t)
  startPerfSession()
  const meta = createPageCaches()
  const docRef = { current: meta }
  const oldEpoch = perfSessionId()
  const gate = deferred()
  storeRasterSnapshot({
    snapshot: gate.promise,
    meta,
    pageIndex: 0,
    docRef,
    perfEpoch: oldEpoch,
    scale: 1,
    ratio: 1,
    version: 1,
  })
  resetPerf()
  const newEpoch = perfSessionId()
  gate.resolve(bitmap(100, 100))
  await tick()
  assert.ok(readRaster(meta, 0), 'the valid bitmap is still cached after reset')
  assert.equal(perfSummary().gauges.cacheBytes, undefined)
  assert.equal(perfSummary().events, 0)

  const next = deferred()
  storeRasterSnapshot({
    snapshot: next.promise,
    meta,
    pageIndex: 1,
    docRef,
    perfEpoch: newEpoch,
    scale: 1,
    ratio: 1,
    version: 2,
  })
  next.resolve(bitmap(100, 100))
  await tick()
  assert.ok(readRaster(meta, 1))
  assert.equal(perfSummary().gauges.cacheBytes.value, 80000)
  assert.equal(perfSummary().gauges.cacheBytes.peak, 80000)
})

test('a prefetch snapshot after reset keeps cache behavior and reports only new-session bytes', async (t) => {
  enablePerf(t)
  startPerfSession()
  const meta = createPageCaches()
  const docRef = { current: meta }
  const oldEpoch = perfSessionId()
  const gate = deferred()
  storeRasterSnapshot({
    snapshot: gate.promise,
    meta,
    pageIndex: 0,
    docRef,
    perfEpoch: oldEpoch,
    scale: 1,
    ratio: 1,
    version: 1,
    shouldKeep: () => true,
  })
  resetPerf()
  const newEpoch = perfSessionId()
  gate.resolve(bitmap(100, 100))
  await tick()
  assert.ok(readRaster(meta, 0))
  assert.equal(perfSummary().gauges.cacheBytes, undefined)

  const next = deferred()
  storeRasterSnapshot({
    snapshot: next.promise,
    meta,
    pageIndex: 1,
    docRef,
    perfEpoch: newEpoch,
    scale: 1,
    ratio: 1,
    version: 2,
    shouldKeep: () => true,
  })
  next.resolve(bitmap(100, 100))
  await tick()
  assert.ok(readRaster(meta, 1))
  assert.equal(perfSummary().gauges.cacheBytes.value, 80000)
  assert.equal(perfSummary().gauges.cacheBytes.peak, 80000)

  const dropped = deferred()
  const discarded = bitmap(100, 100)
  storeRasterSnapshot({
    snapshot: dropped.promise,
    meta,
    pageIndex: 2,
    docRef,
    perfEpoch: newEpoch,
    scale: 1,
    ratio: 1,
    version: 3,
    shouldKeep: () => false,
  })
  dropped.resolve(discarded)
  await tick()
  assert.equal(readRaster(meta, 2), undefined)
  assert.equal(discarded.closed, true)
  assert.equal(perfSummary().gauges.cacheBytes.value, 80000)
})

test('a snapshot from a replaced document is still released without reporting', async (t) => {
  enablePerf(t)
  startPerfSession()
  const meta = createPageCaches()
  const docRef = { current: {} }
  const epoch = perfSessionId()
  const gate = deferred()
  storeRasterSnapshot({
    snapshot: gate.promise,
    meta,
    pageIndex: 0,
    docRef,
    perfEpoch: epoch,
    scale: 1,
    ratio: 1,
    version: 1,
  })
  const discarded = bitmap(100, 100)
  gate.resolve(discarded)
  await tick()
  assert.equal(readRaster(meta, 0), undefined)
  assert.equal(discarded.closed, true)
  assert.equal(perfSummary().gauges.cacheBytes, undefined)
})

test('releaseRaster is safe for an already released bitmap', () => {
  const item = bitmap(1, 1)
  releaseRaster({ bitmap: item })
  assert.equal(item.closed, true)
})
