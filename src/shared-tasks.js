/**
 * Shared cancellable render tasks (M1.2/M1.3).
 *
 * Subscribers with the same key share one invocation of `run`. A subscriber
 * leaving only removes itself; the underlying task is aborted once the last
 * subscriber has left. A task that has started keeps occupying its execution
 * slot until its own promise settles, even if it was removed from the key
 * lookup table by cancellation or `clear()`. Slots are tracked by task object
 * identity, so a late old task can never decrement a newer task's count.
 */

import { recordPerfCount } from './perf.js'

function abortError() {
  try {
    return new DOMException('Aborted', 'AbortError')
  } catch {
    const error = new Error('Aborted')
    error.name = 'AbortError'
    return error
  }
}

export function isAbortError(error) {
  return error?.name === 'AbortError' || error?.name === 'RenderingCancelledException'
}

export function createSharedTasks({ concurrency = Infinity } = {}) {
  const limit = Number.isFinite(concurrency) && concurrency > 0 ? Math.floor(concurrency) : Infinity
  const byKey = new Map()
  const slots = new Set()
  const pending = []
  let sequence = 0

  function removePending(task) {
    const index = pending.findIndex((entry) => entry.task === task)
    if (index >= 0) pending.splice(index, 1)
  }

  function rejectSubscribers(task, error) {
    const subscribers = [...task.subscribers]
    task.subscribers.clear()
    for (const subscriber of subscribers) {
      subscriber.signal?.removeEventListener?.('abort', subscriber.onAbort)
      subscriber.reject(error)
    }
  }

  function settle(task, error, result) {
    if (task.state === 'settled') return
    task.state = 'settled'
    // Set.delete is tied to this exact task object: an older task can only
    // remove its own slot, never a later task that reuses the same key.
    slots.delete(task)
    if (byKey.get(task.key) === task) byKey.delete(task.key)
    const subscribers = [...task.subscribers]
    task.subscribers.clear()
    for (const subscriber of subscribers) {
      subscriber.signal?.removeEventListener?.('abort', subscriber.onAbort)
      if (error === null) subscriber.resolve(result)
      else subscriber.reject(error)
    }
    pump()
  }

  function start(task) {
    if (task.state !== 'pending') return
    task.state = 'starting'
    slots.add(task)
    Promise.resolve()
      .then(() => {
        // The last subscriber may cancel between scheduling and this microtask.
        if (task.state !== 'starting' || task.cancelled === true) {
          return Promise.reject(abortError())
        }
        task.state = 'running'
        return task.run({ signal: task.controller.signal })
      })
      .then(
        (result) => settle(task, null, result),
        (error) => settle(task, error),
      )
  }

  function pump() {
    while (slots.size < limit && pending.length > 0) {
      let bestIndex = 0
      for (let index = 1; index < pending.length; index += 1) {
        const candidate = pending[index]
        const best = pending[bestIndex]
        if (
          candidate.priority > best.priority ||
          (candidate.priority === best.priority && candidate.sequence < best.sequence)
        ) {
          bestIndex = index
        }
      }
      const [entry] = pending.splice(bestIndex, 1)
      const task = entry.task
      if (task.state !== 'pending' || byKey.get(task.key) !== task) continue
      task.priority = entry.priority
      start(task)
    }
  }

  function subscribe(key, run, signal, priority = 0) {
    if (signal?.aborted) return Promise.reject(abortError())
    let task = byKey.get(key)
    if (task === undefined) {
      task = {
        key,
        run,
        controller: new AbortController(),
        subscribers: new Set(),
        priority,
        sequence: (sequence += 1),
        state: 'pending',
        cancelled: false,
      }
      byKey.set(key, task)
      pending.push({ task, priority, sequence: task.sequence })
    } else if (priority > task.priority) {
      task.priority = priority
      for (const entry of pending) {
        if (entry.task === task) entry.priority = priority
      }
    }

    let resolveSubscriber
    let rejectSubscriber
    const promise = new Promise((resolve, reject) => {
      resolveSubscriber = resolve
      rejectSubscriber = reject
    })
    const subscriber = {
      resolve: resolveSubscriber,
      reject: rejectSubscriber,
      signal,
      onAbort: null,
    }
    task.subscribers.add(subscriber)
    if (signal !== undefined && signal !== null) {
      subscriber.onAbort = () => {
        if (task.subscribers.delete(subscriber) === false) return
        rejectSubscriber(abortError())
        if (task.subscribers.size > 0 || task.state === 'settled') return
        // The last subscriber left: cancel this task and remove the lookup
        // entry so a later retry can create a fresh one.
        task.cancelled = true
        recordPerfCount('tasks:dropped', 1)
        task.controller.abort()
        if (byKey.get(task.key) === task) byKey.delete(task.key)
        if (task.state === 'pending') {
          removePending(task)
          settle(task, abortError())
        } else if (task.state === 'starting') {
          settle(task, abortError())
        }
        // A running task keeps its slot until run() settles. Its late settle
        // only deletes itself from the slot set.
      }
      signal.addEventListener('abort', subscriber.onAbort, { once: true })
    }
    pump()
    return promise
  }

  function clear() {
    const error = abortError()
    const queued = [...pending]
    pending.length = 0
    for (const entry of queued) {
      const task = entry.task
      if (task.state !== 'pending') continue
      task.cancelled = true
      task.controller.abort()
      task.state = 'settled'
      if (byKey.get(task.key) === task) byKey.delete(task.key)
      rejectSubscribers(task, error)
    }
    // `slots` also contains running tasks that were removed from byKey after
    // their last subscriber cancelled. They still own a slot until their own
    // promise settles; clear() must not reset or fabricate a slot count.
    for (const task of [...slots]) {
      task.cancelled = true
      task.controller.abort()
      if (byKey.get(task.key) === task) byKey.delete(task.key)
      rejectSubscribers(task, error)
      // A 'starting' task will reject in its scheduled microtask and settle
      // itself; a 'running' task settles when run() resolves or rejects.
    }
    byKey.clear()
  }

  return {
    subscribe,
    clear,
    get size() {
      return byKey.size
    },
    get pendingCount() {
      return pending.length
    },
    get activeCount() {
      return slots.size
    },
  }
}
