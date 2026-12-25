/**
 * Right-rail preview geometry and source-pixel drawing (M1.3).
 *
 * Preview coordinates are derived from the canonical page size and the actual
 * pixel width/height of the source bitmap. Nothing in this module encodes PNG
 * or starts a PDF.js render: those remain the independent fallback path.
 */

import { cropMetrics } from './equations.js'
import { canvasSourceMatches, readCanvasSource } from './canvas-source.js'

export const PREVIEW_SUFFICIENT_RATIO = 0.985

function clamp(value, low, high) {
  return Math.min(high, Math.max(low, value))
}

/** The crop box of an equation or figure block, honoring manual `imageBbox`. */
export function regionCropBox(block) {
  if (block === null || block === undefined) return null
  if (block.type === 'equation') return block.imageBbox ?? block.bbox ?? null
  return block.bbox ?? block.imageBbox ?? null
}

/**
 * Map a canonical page-point box to integer source pixels. The box is rounded
 * outward so a crop never clips half a glyph, then clamped to the bitmap.
 */
export function regionSourcePixels(bbox, pageWidth, pageHeight, sourceWidth, sourceHeight) {
  if (
    !Array.isArray(bbox) ||
    bbox.length !== 4 ||
    !(pageWidth > 0) ||
    !(pageHeight > 0) ||
    !(sourceWidth > 0) ||
    !(sourceHeight > 0)
  ) {
    return null
  }
  const bitmapWidth = Math.max(1, Math.floor(sourceWidth))
  const bitmapHeight = Math.max(1, Math.floor(sourceHeight))
  // The tiny epsilon avoids adding a pixel when an exact ratio such as 450/612
  // * 1224 lands just above an integer due to floating-point representation.
  const x0 = clamp(Math.floor((bbox[0] / pageWidth) * bitmapWidth), 0, bitmapWidth)
  const y0 = clamp(Math.floor((bbox[1] / pageHeight) * bitmapHeight), 0, bitmapHeight)
  const x1 = clamp(
    Math.ceil((bbox[2] / pageWidth) * bitmapWidth - 1e-6),
    0,
    bitmapWidth,
  )
  const y1 = clamp(
    Math.ceil((bbox[3] / pageHeight) * bitmapHeight - 1e-6),
    0,
    bitmapHeight,
  )
  return {
    sx: x0,
    sy: y0,
    sw: Math.max(0, x1 - x0),
    sh: Math.max(0, y1 - y0),
    empty: x1 <= x0 || y1 <= y0,
  }
}

/**
 * Preview sizing shared by the card canvas and the independent HD fallback.
 * `options` is the same shape used by the old `useCropImage` call.
 */
export function previewMetrics(bbox, displayWidth, options = {}) {
  return cropMetrics(bbox, {
    displayWidth,
    devicePixelRatio: options.devicePixelRatio ?? 1,
    maxPixels: options.maxPixels ?? 3200000,
    maxScale: options.maxScale ?? 5,
  })
}

/**
 * Whether a source region has at least the pixels requested by the card
 * canvas. A slightly smaller source is still a useful preview, but it is
 * marked for the independent HD fallback.
 */
export function sourceIsSufficient(region, metrics) {
  if (region === null || region === undefined || region.empty) return false
  if (metrics === null || metrics === undefined) return false
  return (
    region.sw >= metrics.pixelWidth * PREVIEW_SUFFICIENT_RATIO &&
    region.sh >= metrics.pixelHeight * PREVIEW_SUFFICIENT_RATIO
  )
}

function whiteFill(context, width, height) {
  context.fillStyle = '#ffffff'
  context.fillRect(0, 0, width, height)
}

/**
 * Draw a canonical region from a source canvas into a preview canvas.
 *
 * The source marker is read twice: once to reject an unrelated page, and again
 * immediately before `drawImage` so no await can let a page turn invalidate
 * the source in between. Returns `{ ok: false, reason }` instead of throwing
 * for expected stale-source cases.
 */
export function drawRegionFromSource({
  canvas,
  sourceCanvas,
  expected,
  bbox,
  pageWidth,
  pageHeight,
  metrics,
}) {
  if (canvas === null || canvas === undefined || sourceCanvas === null || sourceCanvas === undefined) {
    return { ok: false, reason: 'no-canvas' }
  }
  if (!canvasSourceMatches(readCanvasSource(sourceCanvas), expected)) {
    return { ok: false, reason: 'stale-source' }
  }
  const sourceWidth = Number(sourceCanvas.width)
  const sourceHeight = Number(sourceCanvas.height)
  const region = regionSourcePixels(bbox, pageWidth, pageHeight, sourceWidth, sourceHeight)
  if (region === null || region.empty) return { ok: false, reason: 'empty-region' }
  const context = canvas.getContext('2d', { alpha: false })
  if (context === null || typeof context.drawImage !== 'function') {
    return { ok: false, reason: 'no-context' }
  }
  canvas.width = metrics.pixelWidth
  canvas.height = metrics.pixelHeight
  if (typeof context.setTransform === 'function') context.setTransform(1, 0, 0, 1, 0, 0)
  whiteFill(context, metrics.pixelWidth, metrics.pixelHeight)
  context.imageSmoothingEnabled = true
  if ('imageSmoothingQuality' in context) context.imageSmoothingQuality = 'high'
  // Validate again right before reading the pixels: another task may have
  // repainted the main canvas while this preview was being set up.
  if (!canvasSourceMatches(readCanvasSource(sourceCanvas), expected)) {
    return { ok: false, reason: 'stale-source' }
  }
  try {
    context.drawImage(
      sourceCanvas,
      region.sx,
      region.sy,
      region.sw,
      region.sh,
      0,
      0,
      metrics.pixelWidth,
      metrics.pixelHeight,
    )
  } catch {
    return { ok: false, reason: 'source-unreadable' }
  }
  return {
    ok: true,
    region,
    sufficient: sourceIsSufficient(region, metrics),
    pixelWidth: metrics.pixelWidth,
    pixelHeight: metrics.pixelHeight,
    width: metrics.displayWidth,
    height: metrics.displayHeight,
    renderScale: metrics.renderScale,
  }
}

/** Paint an already prepared Canvas/ImageBitmap onto a visible preview canvas. */
export function drawPreparedImage(canvas, image, pixelWidth, pixelHeight) {
  if (canvas === null || canvas === undefined || image === null || image === undefined) {
    return false
  }
  const context = canvas.getContext('2d', { alpha: false })
  if (context === null) return false
  canvas.width = Math.max(1, Math.round(pixelWidth))
  canvas.height = Math.max(1, Math.round(pixelHeight))
  if (typeof context.setTransform === 'function') context.setTransform(1, 0, 0, 1, 0, 0)
  whiteFill(context, canvas.width, canvas.height)
  context.drawImage(image, 0, 0, canvas.width, canvas.height)
  return true
}

/** Snapshot visible pixels into a detached preview canvas without encoding. */
export function copyPreviewCanvas(canvas, pixelWidth = canvas?.width, pixelHeight = canvas?.height) {
  if (canvas === null || canvas === undefined) return null
  const copy = document.createElement('canvas')
  copy.width = Math.max(1, Math.round(pixelWidth ?? 1))
  copy.height = Math.max(1, Math.round(pixelHeight ?? 1))
  const context = copy.getContext('2d', { alpha: false })
  if (context === null) return null
  context.drawImage(canvas, 0, 0, copy.width, copy.height)
  return copy
}

/** Free the pixels of a detached preview canvas. */
export function releasePreviewCanvas(canvas) {
  if (canvas === null || canvas === undefined) return
  try {
    canvas.width = 0
    canvas.height = 0
  } catch {
    // A canvas from another realm or an already released one is harmless.
  }
}
