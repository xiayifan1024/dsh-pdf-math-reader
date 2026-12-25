/**
 * Byte-bounded LRU cache for right-rail preview canvases (M1.3).
 *
 * Entries own detached canvases (never Base64 strings) and are released when
 * evicted, invalidated or when the document/rail disappears. The cache tracks
 * the peak allocated byte count for the performance report.
 */

function releaseEntry(entry) {
  if (entry === null || entry === undefined) return
  try {
    if (typeof entry.close === 'function') entry.close()
    const canvas = entry.canvas ?? entry
    if (canvas !== null && typeof canvas === 'object') {
      canvas.width = 0
      canvas.height = 0
    }
  } catch {
    // A detached canvas or closed bitmap must be safe to release twice.
  }
}

export function createPreviewCache({ maxBytes = 24 * 1024 * 1024, maxEntries = 48 } = {}) {
  const entries = new Map()
  let bytes = 0
  let peakBytes = 0
  let hits = 0
  let misses = 0

  function remove(key) {
    const entry = entries.get(key)
    if (entry === undefined) return false
    entries.delete(key)
    bytes -= entry.bytes
    releaseEntry(entry)
    return true
  }

  function get(key) {
    const entry = entries.get(key)
    if (entry === undefined) {
      misses += 1
      return undefined
    }
    hits += 1
    entries.delete(key)
    entries.set(key, entry)
    return entry
  }

  function set(key, value) {
    const entry = {
      canvas: value.canvas,
      bytes: Math.max(0, value.bytes ?? 0),
      sessionId: value.sessionId,
      documentId: value.documentId,
      pageIndex: value.pageIndex,
      revision: value.revision,
      pixelWidth: value.pixelWidth,
      pixelHeight: value.pixelHeight,
      width: value.width,
      height: value.height,
    }
    if (entry.bytes > maxBytes) {
      // Do not release a canvas the caller may still paint for the visible
      // card; only the cache refuses ownership.
      return undefined
    }
    const existing = entries.get(key)
    if (existing !== undefined && existing.canvas === entry.canvas) {
      // Several subscribers of one shared paint receive the same result
      // object. Writing that canvas under the same key again is idempotent:
      // it must not release the pixels that are about to be stored.
      const previousBytes = existing.bytes
      Object.assign(existing, entry)
      bytes += entry.bytes - previousBytes
      entries.delete(key)
      entries.set(key, existing)
      peakBytes = Math.max(peakBytes, bytes)
      while (entries.size > maxEntries || bytes > maxBytes) {
        const oldest = entries.keys().next().value
        if (oldest === undefined || oldest === key) break
        remove(oldest)
      }
      return existing
    }
    remove(key)
    entries.set(key, entry)
    bytes += entry.bytes
    peakBytes = Math.max(peakBytes, bytes)
    while (entries.size > maxEntries || bytes > maxBytes) {
      const oldest = entries.keys().next().value
      if (oldest === undefined || oldest === key) break
      remove(oldest)
    }
    return entry
  }

  function clear() {
    for (const key of [...entries.keys()]) remove(key)
    bytes = 0
  }

  function dropWhere(predicate) {
    let dropped = 0
    for (const [key, entry] of [...entries.entries()]) {
      if (predicate(entry, key) === true) {
        remove(key)
        dropped += 1
      }
    }
    return dropped
  }

  return {
    get,
    set,
    delete: remove,
    clear,
    dropWhere,
    stats() {
      return {
        entries: entries.size,
        bytes,
        peakBytes,
        maxBytes,
        hits,
        misses,
      }
    },
  }
}
