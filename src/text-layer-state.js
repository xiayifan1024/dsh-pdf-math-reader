/**
 * Text-layer completion markers bound to one paint/request version (R3-A).
 *
 * `beginPaint()` invalidates any older marker and returns a ticket carrying the
 * binding and render version that started this paint. `complete()` only writes
 * a marker while that exact ticket is still the active paint, so a delayed
 * 1 → 2 → 1 text layer cannot make a newer request look interactive.
 */

export function createTextLayerTracker() {
  let activeTicket = null
  let marker = null

  function beginPaint(binding, renderVersion) {
    marker = null
    const ticket = {
      binding: binding ?? null,
      renderVersion,
      failed: false,
      complete({ pageIndex, sessionId, revision, mode }) {
        if (activeTicket !== ticket || ticket.failed) return false
        if (ticket.binding === null) return false
        if (ticket.binding.renderVersion !== ticket.renderVersion) return false
        marker = {
          binding: ticket.binding,
          renderVersion: ticket.renderVersion,
          pageIndex,
          sessionId,
          revision,
          mode: mode === 'empty' ? 'empty' : 'text',
        }
        return true
      },
      fail() {
        if (activeTicket !== ticket || ticket.binding === null) return false
        ticket.failed = true
        return true
      },
    }
    activeTicket = ticket
    return ticket
  }

  function read(binding, query) {
    if (marker === null || activeTicket === null) return null
    if (binding === null || binding === undefined) return null
    if (marker.binding !== binding || marker.renderVersion !== binding.renderVersion) {
      return null
    }
    if (activeTicket.binding !== binding || activeTicket.renderVersion !== binding.renderVersion) {
      return null
    }
    if (marker.pageIndex !== query.pageIndex) return null
    if (marker.sessionId !== query.sessionId) return null
    if (marker.revision !== query.revision) return null
    return marker
  }

  function isCurrentMarker(candidate) {
    return candidate !== null && candidate !== undefined && marker === candidate
  }

  return {
    beginPaint,
    read,
    isCurrentMarker,
    get current() {
      return marker
    },
  }
}
