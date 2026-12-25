import assert from 'node:assert/strict'
import test from 'node:test'
import { createSharedTasks } from '../src/shared-tasks.js'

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

test('subscribers share one run and only the last abort cancels it', async () => {
  const tasks = createSharedTasks()
  const gate = deferred()
  let runs = 0
  let signal
  const run = ({ signal: taskSignal }) => {
    runs += 1
    signal = taskSignal
    return gate.promise
  }
  const first = new AbortController()
  const second = new AbortController()
  const one = tasks.subscribe('same-key', run, first.signal)
  const two = tasks.subscribe('same-key', run, second.signal)
  await tick()
  assert.equal(runs, 1)
  first.abort()
  await assert.rejects(one, { name: 'AbortError' })
  assert.equal(signal.aborted, false)
  assert.equal(tasks.size, 1)
  second.abort()
  await assert.rejects(two, { name: 'AbortError' })
  assert.equal(signal.aborted, true)
  assert.equal(tasks.size, 0)
  gate.reject(new DOMException('Aborted', 'AbortError'))
  await tick()
})

test('a late old task cannot delete a newer retry for the same key', async () => {
  const tasks = createSharedTasks()
  const oldGate = deferred()
  const newGate = deferred()
  const first = new AbortController()
  const old = tasks.subscribe('key', () => oldGate.promise, first.signal)
  await tick()
  first.abort()
  await assert.rejects(old, { name: 'AbortError' })

  const fresh = tasks.subscribe('key', () => newGate.promise)
  await tick()
  oldGate.reject(new Error('late failure'))
  await tick()
  assert.equal(tasks.size, 1)
  newGate.resolve('fresh result')
  assert.equal(await fresh, 'fresh result')
  assert.equal(tasks.size, 0)
})

test('failure clears the exact task so the next call can retry', async () => {
  const tasks = createSharedTasks()
  await assert.rejects(
    tasks.subscribe('key', async () => {
      throw new Error('boom')
    }),
    /boom/,
  )
  assert.equal(tasks.size, 0)
  assert.equal(await tasks.subscribe('key', async () => 'ok'), 'ok')
})

test('the queue runs one task and serves the highest priority first', async () => {
  const tasks = createSharedTasks({ concurrency: 1 })
  const order = []
  const gates = new Map()
  const run = (name) => {
    order.push(name)
    const gate = deferred()
    gates.set(name, gate)
    return gate.promise
  }
  const first = tasks.subscribe('a', () => run('a'), undefined, 0)
  const second = tasks.subscribe('b', () => run('b'), undefined, 0)
  const urgent = tasks.subscribe('c', () => run('c'), undefined, 2)
  await tick()
  assert.deepEqual(order, ['a'])
  assert.equal(tasks.activeCount, 1)
  gates.get('a').resolve('a')
  assert.equal(await first, 'a')
  await tick()
  assert.deepEqual(order, ['a', 'c'])
  gates.get('c').resolve('c')
  assert.equal(await urgent, 'c')
  await tick()
  assert.deepEqual(order, ['a', 'c', 'b'])
  gates.get('b').resolve('b')
  assert.equal(await second, 'b')
  assert.equal(tasks.size, 0)
})

test('clear aborts running work and rejects every subscriber', async () => {
  const tasks = createSharedTasks({ concurrency: 1 })
  const gate = deferred()
  let signal
  const pending = tasks.subscribe('key', ({ signal: taskSignal }) => {
    signal = taskSignal
    return gate.promise
  })
  await tick()
  tasks.clear()
  assert.equal(signal.aborted, true)
  await assert.rejects(pending, { name: 'AbortError' })
  assert.equal(tasks.size, 0)
  assert.equal(tasks.pendingCount, 0)
  gate.resolve('ignored')
  await tick()
  assert.equal(await tasks.subscribe('key', async () => 'next'), 'next')
})

test('a late cancelled task cannot release a slot twice after clear', async () => {
  const tasks = createSharedTasks({ concurrency: 1 })
  const controller = new AbortController()
  const old = deferred()
  const current = deferred()
  const started = []
  const first = tasks.subscribe('a', () => old.promise, controller.signal)
  await tick()
  controller.abort()
  tasks.clear()
  await assert.rejects(first, { name: 'AbortError' })
  old.resolve()
  await tick()
  assert.equal(tasks.activeCount, 0)

  const jobs = ['b', 'c'].map((key) =>
    tasks.subscribe(key, () => {
      started.push(key)
      return current.promise
    }),
  )
  await tick()
  assert.deepEqual(started, ['b'])
  assert.equal(tasks.pendingCount, 1)
  current.resolve()
  await Promise.all(jobs)
  assert.equal(tasks.activeCount, 0)
})

test('a late rejected cancelled task also releases only its own slot', async () => {
  const tasks = createSharedTasks({ concurrency: 1 })
  const controller = new AbortController()
  const old = deferred()
  const current = deferred()
  const started = []
  const first = tasks.subscribe('a', () => old.promise, controller.signal)
  await tick()
  controller.abort()
  tasks.clear()
  await assert.rejects(first, { name: 'AbortError' })
  old.reject(new Error('late failure'))
  await tick()
  assert.equal(tasks.activeCount, 0)
  assert.equal(tasks.size, 0)

  const jobs = ['b', 'c'].map((key) =>
    tasks.subscribe(key, () => {
      started.push(key)
      return current.promise
    }),
  )
  await tick()
  assert.deepEqual(started, ['b'])
  assert.equal(tasks.pendingCount, 1)
  current.resolve()
  await Promise.all(jobs)
  assert.equal(tasks.activeCount, 0)
})

test('cancelling immediately after subscribe never calls run', async () => {
  const tasks = createSharedTasks({ concurrency: 1 })
  let runs = 0
  const controller = new AbortController()
  const pending = tasks.subscribe(
    'immediate',
    async () => {
      runs += 1
      return 'unexpected'
    },
    controller.signal,
  )
  controller.abort()
  await assert.rejects(pending, { name: 'AbortError' })
  await tick()
  assert.equal(runs, 0)
  assert.equal(tasks.activeCount, 0)
  assert.equal(tasks.size, 0)
  assert.equal(await tasks.subscribe('immediate', async () => 'retry'), 'retry')
})
