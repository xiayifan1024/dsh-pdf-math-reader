import assert from 'node:assert/strict'
import test from 'node:test'
import {
  clearCanvasSource,
  readCanvasSource,
  setCanvasSource,
} from '../src/canvas-source.js'
import {
  drawPreparedImage,
  drawRegionFromSource,
  previewMetrics,
  regionCropBox,
  regionSourcePixels,
  sourceIsSufficient,
} from '../src/preview.js'

function fakeCanvas(width = 0, height = 0, overrides = {}) {
  const calls = []
  const canvas = {
    width,
    height,
    drawImageCalls: calls,
    fillRectCalls: 0,
    getContext: () => ({
      fillStyle: '',
      imageSmoothingEnabled: false,
      imageSmoothingQuality: '',
      setTransform() {},
      fillRect() {
        canvas.fillRectCalls += 1
        overrides.fillRect?.(canvas)
      },
      drawImage(...args) {
        if (overrides.throwDrawImage === true) throw new Error('cannot read pixels')
        calls.push(args)
      },
    }),
  }
  return canvas
}

test('regionSourcePixels maps canonical points using actual bitmap size', () => {
  const region = regionSourcePixels([10.4, 20.2, 300.7, 200.9], 612, 792, 1608, 2080)
  assert.equal(region.sx, Math.floor((10.4 / 612) * 1608))
  assert.equal(region.sy, Math.floor((20.2 / 792) * 2080))
  assert.equal(region.sw, Math.ceil((300.7 / 612) * 1608) - region.sx)
  assert.equal(region.sh, Math.ceil((200.9 / 792) * 2080) - region.sy)
  assert.equal(region.empty, false)
})

test('regionSourcePixels clamps to the bitmap boundary for a manually extended box', () => {
  const region = regionSourcePixels([-20, -5, 700, 900], 612, 792, 1000, 1294.117)
  assert.equal(region.sx, 0)
  assert.equal(region.sy, 0)
  assert.equal(region.sx + region.sw, 1000)
  assert.equal(region.sy + region.sh, 1294)
  assert.equal(region.empty, false)

  const empty = regionSourcePixels([620, 0, 700, 10], 612, 792, 1000, 1294)
  assert.equal(empty.empty, true)
})

test('regionSourcePixels handles a rotated canonical page size', () => {
  // A 90-degree rotated page exposes width=792, height=612 at scale 1.
  const region = regionSourcePixels([100, 50, 500, 450], 792, 612, 1584, 1224)
  assert.deepEqual(
    [region.sx, region.sy, region.sw, region.sh],
    [200, 100, 800, 800],
  )
})

test('regionCropBox uses imageBbox for equations and bbox for figures', () => {
  assert.deepEqual(
    regionCropBox({ type: 'equation', bbox: [1, 1, 2, 2], imageBbox: [3, 4, 5, 6] }),
    [3, 4, 5, 6],
  )
  assert.deepEqual(
    regionCropBox({ type: 'equation', bbox: [1, 1, 2, 2] }),
    [1, 1, 2, 2],
  )
  assert.deepEqual(
    regionCropBox({ type: 'figure', bbox: [7, 8, 9, 10], imageBbox: [0, 0, 1, 1] }),
    [7, 8, 9, 10],
  )
})

test('source resolution is measured against the requested card pixels', () => {
  const metrics = previewMetrics([0, 0, 300, 100], 510, {
    devicePixelRatio: 2,
    maxPixels: 3200000,
    maxScale: 5,
  })
  assert.equal(metrics.pixelWidth, 1020)
  assert.equal(metrics.pixelHeight, 340)
  assert.equal(sourceIsSufficient({ sw: 1100, sh: 360, empty: false }, metrics), true)
  assert.equal(sourceIsSufficient({ sw: 900, sh: 360, empty: false }, metrics), false)
  assert.equal(sourceIsSufficient({ sw: 1100, sh: 360, empty: true }, metrics), false)
})

test('drawRegionFromSource copies pixels without PDF rendering or PNG encoding', () => {
  const source = fakeCanvas(1200, 1600)
  const target = fakeCanvas()
  setCanvasSource(source, {
    documentId: 'doc-a',
    sessionId: 3,
    pageIndex: 1,
    revision: 4,
    pageWidth: 600,
    pageHeight: 800,
  })
  const metrics = { pixelWidth: 300, pixelHeight: 200, displayWidth: 150, displayHeight: 100 }
  let encoded = false
  target.toDataURL = () => {
    encoded = true
    return ''
  }
  const result = drawRegionFromSource({
    canvas: target,
    sourceCanvas: source,
    expected: { documentId: 'doc-a', sessionId: 3, pageIndex: 1, revision: 4 },
    bbox: [10, 20, 310, 220],
    pageWidth: 600,
    pageHeight: 800,
    metrics,
  })
  assert.equal(result.ok, true)
  assert.equal(result.pixelWidth, 300)
  assert.equal(result.sufficient, true)
  assert.equal(encoded, false)
  assert.equal(target.width, 300)
  assert.equal(target.height, 200)
  assert.equal(target.drawImageCalls.length, 1)
  const args = target.drawImageCalls[0]
  assert.equal(args[0], source)
  assert.equal(args[1], Math.floor((10 / 600) * 1200))
  assert.equal(args[7], 300)
  assert.equal(args[8], 200)
})

test('a stale page, session or revision never reads source pixels', () => {
  const source = fakeCanvas(1200, 1600)
  setCanvasSource(source, {
    documentId: 'doc-a',
    sessionId: 3,
    pageIndex: 1,
    revision: 4,
  })
  const metrics = { pixelWidth: 300, pixelHeight: 200, displayWidth: 150, displayHeight: 100 }
  for (const expected of [
    { documentId: 'doc-a', sessionId: 3, pageIndex: 0, revision: 4 },
    { documentId: 'doc-a', sessionId: 4, pageIndex: 1, revision: 4 },
    { documentId: 'doc-a', sessionId: 3, pageIndex: 1, revision: 5 },
    { documentId: 'doc-b', sessionId: 3, pageIndex: 1, revision: 4 },
  ]) {
    const target = fakeCanvas()
    const result = drawRegionFromSource({
      canvas: target,
      sourceCanvas: source,
      expected,
      bbox: [0, 0, 300, 200],
      pageWidth: 600,
      pageHeight: 800,
      metrics,
    })
    assert.deepEqual(result, { ok: false, reason: 'stale-source' })
    assert.equal(target.drawImageCalls.length, 0)
  }
})

test('source metadata is checked again immediately before drawImage', () => {
  const source = fakeCanvas(1200, 1600)
  setCanvasSource(source, {
    documentId: 'doc-a',
    sessionId: 3,
    pageIndex: 1,
    revision: 4,
  })
  // Simulate a concurrent repaint (metadata cleared) happening between the
  // initial check and the actual pixel copy.
  const target = fakeCanvas(0, 0, {
    fillRect() {
      clearCanvasSource(source)
    },
  })
  const result = drawRegionFromSource({
    canvas: target,
    sourceCanvas: source,
    expected: { documentId: 'doc-a', sessionId: 3, pageIndex: 1, revision: 4 },
    bbox: [0, 0, 300, 200],
    pageWidth: 600,
    pageHeight: 800,
    metrics: { pixelWidth: 300, pixelHeight: 200, displayWidth: 150, displayHeight: 100 },
  })
  assert.deepEqual(result, { ok: false, reason: 'stale-source' })
  assert.equal(target.drawImageCalls.length, 0)
})

test('an unreadable source fails over instead of throwing', () => {
  const source = fakeCanvas(1200, 1600)
  setCanvasSource(source, {
    documentId: 'doc-a',
    sessionId: 3,
    pageIndex: 1,
    revision: 4,
  })
  const target = fakeCanvas(0, 0, { throwDrawImage: true })
  const result = drawRegionFromSource({
    canvas: target,
    sourceCanvas: source,
    expected: { documentId: 'doc-a', sessionId: 3, pageIndex: 1, revision: 4 },
    bbox: [0, 0, 300, 200],
    pageWidth: 600,
    pageHeight: 800,
    metrics: { pixelWidth: 300, pixelHeight: 200, displayWidth: 150, displayHeight: 100 },
  })
  assert.deepEqual(result, { ok: false, reason: 'source-unreadable' })
})

test('drawPreparedImage repaints a visible canvas without an encoder', () => {
  const target = fakeCanvas()
  let encoded = false
  target.toDataURL = () => {
    encoded = true
    return ''
  }
  const source = fakeCanvas(640, 480)
  assert.equal(drawPreparedImage(target, source, 640, 480), true)
  assert.equal(encoded, false)
  assert.equal(target.width, 640)
  assert.equal(target.height, 480)
  assert.equal(target.drawImageCalls.length, 1)
})

test('canvas source markers can be cleared without touching other canvases', () => {
  const first = fakeCanvas()
  const second = fakeCanvas()
  setCanvasSource(first, { documentId: 'a', sessionId: 1, pageIndex: 0 })
  setCanvasSource(second, { documentId: 'b', sessionId: 2, pageIndex: 0 })
  clearCanvasSource(first)
  assert.equal(readCanvasSource(first), undefined)
  assert.equal(readCanvasSource(second).sessionId, 2)
})
