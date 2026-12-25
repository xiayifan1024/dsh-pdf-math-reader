import assert from 'node:assert/strict'
import test from 'node:test'
import { planFitView, planZoomStep } from '../src/zoom-policy.js'

test('repeated fit clicks do not allocate a new visual change', () => {
  assert.deepEqual(planFitView(1.2, 1.1, 'fit'), {
    changed: false,
    setFitMode: false,
  })
  assert.deepEqual(planFitView(1.1, 1.1, 'custom'), {
    changed: false,
    setFitMode: true,
  })
  assert.deepEqual(planFitView(1.5, 1.1, 'custom'), {
    changed: true,
    setFitMode: true,
  })
})

test('zoom steps clamp at the limits and report unchanged clicks', () => {
  assert.deepEqual(planZoomStep(4, 1.12), { scale: 4, changed: false })
  assert.deepEqual(planZoomStep(0.35, 1 / 1.12), { scale: 0.35, changed: false })
  const zoomed = planZoomStep(1, 1.12)
  assert.equal(zoomed.changed, true)
  assert.ok(Math.abs(zoomed.scale - 1.12) < 1e-9)
  assert.equal(planZoomStep(zoomed.scale, 1 / 1.12).changed, true)
})
