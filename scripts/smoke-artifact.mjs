import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import vm from 'node:vm'
import { buildClientArtifact } from './build-lib.mjs'

const React = {
  Component: class {},
  createElement() {},
  useState() {},
  useEffect() {},
  useRef() {},
  useMemo() {},
  useCallback() {},
}
const jsxRuntime = { jsx() {}, jsxs() {}, Fragment: Symbol('Fragment') }
const require = (id) => {
  if (id === 'react') return React
  if (id === 'react/jsx-runtime') return jsxRuntime
  throw new Error(`unexpected require ${id}`)
}

function loadArtifact(code, filename) {
  let definition
  const window = { __ModuleLoader__: { load(value) { definition = value } } }
  const sandbox = {
    window,
    console,
    setTimeout,
    clearTimeout,
    URL,
    Blob,
    fetch,
    performance,
    document: { compatMode: 'CSS1Compat' },
    navigator: {},
  }
  vm.runInNewContext(code, sandbox, { filename })
  assert.equal(definition.id, 'dsh-pdf-math-reader')
  const plugin = definition.factory(require)
  assert.equal(typeof plugin.apply, 'function')
  assert.deepEqual([...plugin.inject].sort(), ['locale', 'slots'])
  return window
}

const diskCode = await readFile(new URL('../client.js', import.meta.url), 'utf8')
const production = await buildClientArtifact({ dev: false })
const development = await buildClientArtifact({ dev: true })
const expectDev = process.env.PMR_DEV === '1'
assert.equal(
  diskCode,
  expectDev ? development.artifact : production.artifact,
  'client.js must match the current source build mode',
)
const diskWindow = loadArtifact(diskCode, 'client.js')
if (expectDev) {
  assert.ok(diskWindow.__PDF_MATH_READER_PERF__, 'dev client.js must expose the debug entry')
} else {
  assert.equal(diskWindow.__PDF_MATH_READER_PERF__, undefined)
}
const productionWindow = loadArtifact(production.artifact, 'client-prod.js')
assert.equal(productionWindow.__PDF_MATH_READER_PERF__, undefined)

const debugWindow = loadArtifact(development.artifact, 'client-dev.js')
const debug = debugWindow.__PDF_MATH_READER_PERF__
assert.ok(debug, 'development artifact must expose the perf debug entry')
assert.equal(typeof debug.summary, 'function')
assert.equal(typeof debug.events, 'function')
assert.equal(typeof debug.reset, 'function')
assert.equal(typeof debug.enabled, 'function')
assert.equal(debug.enabled(), true)
const recorded = debug.selfTest()
assert.equal(recorded.summary.requests['self-test'].completed, 1)
assert.ok(recorded.events.some((event) => event.type === 'stage' && event.stage === 'visible'))
assert.ok(recorded.events.length >= 3)
assert.equal(debug.summary().requests['self-test'].completed, 1)
assert.equal(debug.events().length, recorded.events.length)
debug.reset()
const cleared = debug.summary()
assert.equal(cleared.events, 0)
assert.equal(Object.keys(cleared.requests).length, 0)
assert.equal(Object.keys(cleared.counters).length, 0)
assert.equal(Object.keys(cleared.gauges).length, 0)
assert.equal(debug.events().length, 0)
console.log('client loader artifact test passed (production + development debug entry)')
