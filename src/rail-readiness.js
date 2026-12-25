/**
 * Right-rail readiness accounting for one visual request (R3).
 *
 * The set of actually visible cards is fixed once, after the first layout for
 * the bound render version. Cards in the preload margin are counted
 * separately and must not delay the visible set. A card reports only its first
 * valid preview; HD upgrades, later off-screen re-entry, errors and pages
 * without cards each have their own state/counter.
 */

function rectsIntersect(left, right) {
  return (
    left.right > right.left &&
    left.left < right.right &&
    left.bottom > right.top &&
    left.top < right.bottom
  )
}

/**
 * Split card rectangles into actually visible and preload-only sets.
 * `rects` are viewport-relative `{id, rect}` entries for the right rail.
 */
export function classifyRailCards(cards, viewport, margin = 240) {
  const visible = new Set()
  const preload = new Set()
  const expanded = {
    left: viewport.left,
    right: viewport.right,
    top: viewport.top - margin,
    bottom: viewport.bottom + margin,
  }
  for (const card of cards) {
    const rect = card.rect
    if (rect.width <= 0 || rect.height <= 0) continue
    if (rectsIntersect(rect, viewport)) {
      visible.add(card.id)
    } else if (rectsIntersect(rect, expanded)) {
      preload.add(card.id)
    }
  }
  return { visible, preload }
}

export function createRailReadiness() {
  let state = null

  function cardFor(id) {
    let card = state.cards.get(id)
    if (card === undefined) {
      card = { ready: false, error: false, kind: null, upgrades: 0 }
      state.cards.set(id, card)
    }
    return card
  }

  function begin(meta) {
    state = {
      requestId: meta.requestId,
      renderVersion: meta.renderVersion,
      pageIndex: meta.pageIndex,
      sessionId: meta.sessionId,
      revision: meta.revision,
      locked: false,
      recorded: false,
      visible: new Set(),
      preload: new Set(),
      cards: new Map(),
      reentries: new Set(),
    }
    return state
  }

  function matches(meta) {
    return (
      state !== null &&
      state.requestId === meta.requestId &&
      state.renderVersion === meta.renderVersion &&
      state.pageIndex === meta.pageIndex &&
      state.sessionId === meta.sessionId &&
      state.revision === meta.revision
    )
  }

  function isComplete() {
    if (state === null || state.locked === false || state.visible.size === 0) return false
    for (const id of state.visible) {
      if (state.cards.get(id)?.ready !== true) return false
    }
    return true
  }

  function recordReady(id, kind = 'preview') {
    if (state === null) return { accepted: false }
    const card = cardFor(id)
    if (card.ready || card.error) return { accepted: false, duplicate: true }
    card.ready = true
    card.kind = kind
    if (state.locked === false) return { accepted: true, locked: false }
    if (state.visible.has(id)) {
      return { accepted: true, visible: true, completes: isComplete() }
    }
    if (state.preload.has(id)) return { accepted: true, preload: true }
    return { accepted: true, ignored: true }
  }

  function recordError(id) {
    if (state === null) return { accepted: false }
    const card = cardFor(id)
    if (card.error || card.ready) return { accepted: false, duplicate: true }
    card.error = true
    if (state.locked && state.visible.has(id)) {
      return { accepted: true, visible: true }
    }
    return { accepted: true, visible: false }
  }

  function recordUpgrade(id) {
    if (state === null) return { accepted: false, visible: false }
    const card = cardFor(id)
    card.upgrades += 1
    return {
      accepted: true,
      visible: state.locked === true && state.visible.has(id),
    }
  }

  function lock(visibleIds, preloadIds) {
    if (state === null) return { locked: false }
    if (state.locked) return { locked: false }
    state.locked = true
    state.visible = new Set(visibleIds)
    state.preload = new Set(preloadIds)
    let readyCount = 0
    let errorCount = 0
    for (const id of state.visible) {
      const card = state.cards.get(id)
      if (card?.ready === true) readyCount += 1
      if (card?.error === true) errorCount += 1
    }
    let preloadReadyCount = 0
    for (const id of state.preload) {
      if (state.cards.get(id)?.ready === true) preloadReadyCount += 1
    }
    return {
      locked: true,
      visibleCount: state.visible.size,
      preloadCount: state.preload.size,
      readyCount,
      errorCount,
      preloadReadyCount,
      noCards: state.visible.size === 0,
      complete: isComplete(),
    }
  }

  function markRecorded() {
    if (state === null || state.recorded || !isComplete()) return false
    state.recorded = true
    return true
  }

  function isRecorded() {
    return state?.recorded === true
  }

  function isLocked() {
    return state?.locked === true
  }

  function isVisibleAtLock(id) {
    return state?.locked === true && state.visible.has(id)
  }

  function recordReentry(id) {
    if (state === null || state.locked === false) return false
    if (state.visible.has(id) || state.reentries.has(id)) return false
    state.reentries.add(id)
    return true
  }

  function snapshot() {
    if (state === null) return null
    let ready = 0
    let errors = 0
    for (const card of state.cards.values()) {
      if (card.ready) ready += 1
      if (card.error) errors += 1
    }
    return {
      locked: state.locked,
      recorded: state.recorded,
      visible: state.visible.size,
      preload: state.preload.size,
      ready,
      errors,
      complete: isComplete(),
    }
  }

  return {
    begin,
    matches,
    recordReady,
    recordError,
    recordUpgrade,
    lock,
    isComplete,
    markRecorded,
    isRecorded,
    isLocked,
    isVisibleAtLock,
    recordReentry,
    snapshot,
  }
}
