/**
 * Identity of the pixels currently drawn on a canvas.
 *
 * A canvas keeps its element identity across page turns, so callers must not
 * assume its pixels describe the page they are asking about. `pdf.js` clears
 * the marker before overwriting a canvas and sets it again only after the new
 * pixels are complete. Preview code validates the marker immediately before
 * reading those pixels.
 */

const canvasSources = new WeakMap()

export function clearCanvasSource(canvas) {
  if (canvas !== null && canvas !== undefined && typeof canvas === 'object') {
    canvasSources.delete(canvas)
  }
}

export function setCanvasSource(canvas, source) {
  if (canvas === null || canvas === undefined || typeof canvas !== 'object') return
  if (source === null || typeof source !== 'object') {
    canvasSources.delete(canvas)
    return
  }
  canvasSources.set(canvas, { ...source })
}

export function readCanvasSource(canvas) {
  if (canvas === null || canvas === undefined || typeof canvas !== 'object') return undefined
  return canvasSources.get(canvas)
}

/**
 * Whether the canvas pixels belong to the expected document session, page,
 * model revision and target scale. Missing expected fields are not checked so
 * callers can opt into the checks they need; document session and page are
 * always required.
 */
export function canvasSourceMatches(source, expected) {
  if (source === null || source === undefined || source === false) return false
  if (expected === null || expected === undefined) return false
  if (source.documentId !== expected.documentId) return false
  if (source.sessionId !== expected.sessionId) return false
  if (source.pageIndex !== expected.pageIndex) return false
  if (expected.revision !== undefined && source.revision !== expected.revision) return false
  if (expected.kind !== undefined && source.kind !== expected.kind) return false
  if (
    expected.scale !== undefined &&
    (typeof source.scale !== 'number' || Math.abs(source.scale - expected.scale) > 1e-3)
  ) {
    return false
  }
  if (
    expected.ratio !== undefined &&
    (typeof source.ratio !== 'number' || Math.abs(source.ratio - expected.ratio) > 1e-3)
  ) {
    return false
  }
  if (
    expected.pageWidth !== undefined &&
    (typeof source.pageWidth !== 'number' ||
      Math.abs(source.pageWidth - expected.pageWidth) > 1e-3)
  ) {
    return false
  }
  if (
    expected.pageHeight !== undefined &&
    (typeof source.pageHeight !== 'number' ||
      Math.abs(source.pageHeight - expected.pageHeight) > 1e-3)
  ) {
    return false
  }
  return true
}
