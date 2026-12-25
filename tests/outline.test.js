import assert from 'node:assert/strict'
import test from 'node:test'
import { resolveOutline } from '../src/pdf.js'
import { loadOutlineEntries, loadOutlineState } from '../src/outline-task.js'

function fakeDocument(outline, pageForDestination) {
  return {
    async getOutline() {
      return outline
    },
    async getDestination(name) {
      return [{ pageRef: name }]
    },
    async getPageIndex(ref) {
      return pageForDestination(ref.pageRef)
    },
  }
}

test('outline resolution yields in batches and keeps depth and page order', async () => {
  const outline = [
    {
      title: 'Chapter 1',
      dest: 'd0',
      items: [{ title: 'Section 1.1', dest: 'd1' }],
    },
    { title: 'Chapter 2', dest: 'd2' },
    { title: 'Chapter 3', dest: 'd3' },
    { title: 'Chapter 4', dest: 'd4' },
    { title: 'Chapter 5', dest: 'd5' },
    { title: 'Chapter 6', dest: 'd6' },
  ]
  const pageFor = { d0: 0, d1: 1, d2: 2, d3: 3, d4: 4, d5: 5, d6: 6 }
  const yields = []
  const signal = new AbortController().signal
  const entries = await resolveOutline(fakeDocument(outline, (name) => pageFor[name]), outline, {
    signal,
    batchSize: 3,
    waitForIdle: async (receivedSignal) => {
      assert.equal(receivedSignal, signal)
      yields.push(1)
    },
  })
  assert.equal(entries.length, 7)
  assert.deepEqual(
    entries.map((entry) => [entry.title, entry.depth, entry.pageIndex]),
    [
      ['Chapter 1', 0, 0],
      ['Section 1.1', 1, 1],
      ['Chapter 2', 0, 2],
      ['Chapter 3', 0, 3],
      ['Chapter 4', 0, 4],
      ['Chapter 5', 0, 5],
      ['Chapter 6', 0, 6],
    ],
  )
  assert.equal(yields.length, 2)
})

test('outline resolution stops safely when its signal aborts in an idle slot', async () => {
  const outline = Array.from({ length: 6 }, (_, index) => ({
    title: `Chapter ${index + 1}`,
    dest: `d${index}`,
  }))
  const controller = new AbortController()
  let yielded = 0
  await assert.rejects(
    resolveOutline(fakeDocument(outline, (name) => Number(name.slice(1))), outline, {
      signal: controller.signal,
      batchSize: 2,
      waitForIdle: async () => {
        yielded += 1
        controller.abort()
      },
    }),
    { name: 'AbortError' },
  )
  assert.equal(yielded, 1)
})

test('a pre-aborted outline resolution allocates no results', async () => {
  const controller = new AbortController()
  controller.abort()
  await assert.rejects(
    resolveOutline(
      fakeDocument([{ title: 'Chapter', dest: 'd0' }], () => 0),
      [{ title: 'Chapter', dest: 'd0' }],
      { signal: controller.signal },
    ),
    { name: 'AbortError' },
  )
})

test('a rejected getOutline is a failure, not an empty outline', async () => {
  let resolved = false
  const pdf = {
    async getOutline() {
      throw new Error('outline read failed')
    },
  }
  await assert.rejects(
    loadOutlineEntries(pdf, async () => {
      resolved = true
      return []
    }),
    /outline read failed/,
  )
  assert.equal(resolved, false)
})

test('a naturally empty outline resolves and allows reference scanning to continue', async () => {
  const pdf = {
    async getOutline() {
      return null
    },
    async getDestination() {
      return null
    },
    async getPageIndex() {
      return 0
    },
  }
  const entries = await loadOutlineEntries(pdf, resolveOutline)
  assert.deepEqual(entries, [])
})

test('closing a document aborts an in-flight outline read', async () => {
  let release
  const gate = new Promise((resolve) => {
    release = resolve
  })
  const controller = new AbortController()
  const pending = loadOutlineEntries(
    {
      async getOutline() {
        return await gate
      },
    },
    resolveOutline,
    { signal: controller.signal },
  )
  controller.abort()
  release(null)
  await assert.rejects(pending, { name: 'AbortError' })
})

test('outline state distinguishes read failure, empty outline and abort', async () => {
  const failing = await loadOutlineState(
    {
      async getOutline() {
        throw new Error('outline read failed')
      },
    },
    resolveOutline,
  )
  assert.deepEqual(failing, { status: 'error', entries: [] })

  const empty = await loadOutlineState(
    {
      async getOutline() {
        return null
      },
    },
    resolveOutline,
  )
  assert.deepEqual(empty, { status: 'ready', entries: [] })

  const controller = new AbortController()
  controller.abort()
  await assert.rejects(
    loadOutlineState(
      {
        async getOutline() {
          return null
        },
      },
      resolveOutline,
      { signal: controller.signal },
    ),
    { name: 'AbortError' },
  )
})
