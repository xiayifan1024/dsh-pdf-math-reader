/**
 * Pure decisions for zoom controls so no-change clicks cannot allocate a new
 * performance request or supersede the current sample (R3).
 */

function clamp(value, low, high) {
  return Math.min(high, Math.max(low, value))
}

export function planZoomStep(currentScale, factor) {
  const scale = clamp(currentScale * factor, 0.35, 4)
  return {
    scale,
    changed: Math.abs(scale - currentScale) >= 1e-4,
  }
}

export function planFitView(currentScale, fitScale, zoomMode) {
  if (zoomMode === 'fit') {
    return { changed: false, setFitMode: false }
  }
  if (Math.abs(fitScale - currentScale) < 1e-4) {
    return { changed: false, setFitMode: true }
  }
  return { changed: true, setFitMode: true }
}
