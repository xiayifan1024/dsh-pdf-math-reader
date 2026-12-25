import assert from 'node:assert/strict'
import test from 'node:test'
import { createPreviewCache } from '../src/preview-cache.js'
import { drawPreparedImage } from '../src/preview.js'
import { createSharedTasks } from '../src/shared-tasks.js'

function fakeCanvas(width = 100, height = 100) {
  return { width, height }
}

function entry(bytes, pageIndex = 0, sessionId = 1) {
  return {
    canvas: fakeCanvas(),
    bytes,
    sessionId,
    documentId: 'doc',
    pageIndex,
    revision: 0,
    pixelWidth: 100,
    pixelHeight: 100,
    width: 50,
    height: 50,
  }
}

test('the preview cache evicts least-recently-used canvases and releases pixels', () => {
  const cache = createPreviewCache({ maxBytes: 100, maxEntries: 10 })
  cache.set('a', entry(40))
  cache.set('b', entry(40))
  assert.ok(cache.get('a'))
  cache.set('c', entry(40))
  const stats = cache.stats()
  assert.equal(stats.entries, 2)
  assert.ok(stats.bytes <= 100)
  assert.equal(cache.get('b'), undefined)
  assert.ok(cache.get('a'))
  assert.ok(cache.get('c'))
  assert.equal(stats.peakBytes, 120)
})

test('oversized entries are not cached and remain owned by the caller', () => {
  const cache = createPreviewCache({ maxBytes: 100 })
  const canvas = fakeCanvas()
  const result = cache.set('huge', { ...entry(101), canvas })
  assert.equal(result, undefined)
  assert.equal(canvas.width, 100)
  assert.equal(cache.stats().entries, 0)
  assert.equal(cache.stats().bytes, 0)
})

test('clear, delete and dropWhere release only the selected canvases', () => {
  const cache = createPreviewCache({ maxBytes: 1000 })
  const a = fakeCanvas()
  const b = fakeCanvas()
  const c = fakeCanvas()
  cache.set('a', { ...entry(10, 0, 1), canvas: a })
  cache.set('b', { ...entry(10, 1, 1), canvas: b })
  cache.set('c', { ...entry(10, 0, 2), canvas: c })
  assert.equal(cache.dropWhere((item) => item.sessionId === 1 && item.pageIndex === 0), 1)
  assert.equal(a.width, 0)
  assert.equal(b.width, 100)
  assert.equal(c.width, 100)
  cache.delete('b')
  assert.equal(b.width, 0)
  cache.clear()
  assert.equal(c.width, 0)
  assert.equal(cache.stats().entries, 0)
  assert.equal(cache.stats().bytes, 0)
})

test('two subscribers writing one shared canvas keep it drawable and counted once', async () => {
  const cache = createPreviewCache({ maxBytes: 1000 })
  const sharedCanvas = {
    width: 20,
    height: 10,
    getContext: () => ({ setTransform() {}, fillRect() {}, drawImage() {} }),
  }
  const tasks = createSharedTasks()
  let runs = 0
  const run = async () => {
    runs += 1
    return { canvas: sharedCanvas, pixelWidth: 20, pixelHeight: 10, width: 20, height: 10 }
  }
  const targets = [
    {
      width: 0,
      height: 0,
      draws: 0,
      getContext() {
        const target = this
        return {
          setTransform() {},
          fillRect() {},
          drawImage() {
            target.draws += 1
          },
        }
      },
    },
    {
      width: 0,
      height: 0,
      draws: 0,
      getContext() {
        const target = this
        return {
          setTransform() {},
          fillRect() {},
          drawImage() {
            target.draws += 1
          },
        }
      },
    },
  ]
  const write = (result, target) => {
    cache.set('shared', {
      canvas: result.canvas,
      bytes: result.pixelWidth * result.pixelHeight * 4,
      sessionId: 1,
      documentId: 'doc',
      pageIndex: 0,
      revision: 0,
      pixelWidth: result.pixelWidth,
      pixelHeight: result.pixelHeight,
      width: result.width,
      height: result.height,
    })
    assert.equal(
      drawPreparedImage(target, result.canvas, result.pixelWidth, result.pixelHeight),
      true,
    )
  }
  const one = tasks.subscribe('shared', run).then((result) => write(result, targets[0]))
  const two = tasks.subscribe('shared', run).then((result) => write(result, targets[1]))
  await Promise.all([one, two])
  assert.equal(runs, 1)
  assert.equal(sharedCanvas.width, 20)
  assert.equal(sharedCanvas.height, 10)
  assert.equal(targets[0].draws, 1)
  assert.equal(targets[1].draws, 1)
  assert.equal(targets[0].width, 20)
  assert.equal(targets[1].height, 10)
  assert.equal(cache.stats().entries, 1)
  assert.equal(cache.stats().bytes, 800)

  const replacement = { width: 20, height: 10 }
  cache.set('shared', {
    canvas: replacement,
    bytes: 800,
    sessionId: 1,
    documentId: 'doc',
    pageIndex: 0,
    revision: 0,
    pixelWidth: 20,
    pixelHeight: 10,
    width: 20,
    height: 10,
  })
  assert.equal(sharedCanvas.width, 0)
  assert.equal(sharedCanvas.height, 0)
  assert.equal(replacement.width, 20)
  assert.equal(cache.stats().bytes, 800)
})
