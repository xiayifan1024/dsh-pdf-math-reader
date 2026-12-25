/**
 * Development-only performance tracing for the PDF reader (M0/R2/R3).
 *
 * The module is inert unless the bundle was built with `PMR_DEV=1` and the
 * runtime has not opted out. Events carry an anonymous session number, a stage
 * name, a page index, pixel dimensions and timings. File names, document text
 * and image data must never be passed in here.
 *
 * Session state (events, request outcomes, counters and gauges) is isolated:
 * `startPerfSession()` starts a new document session and releases the previous
 * session's in-memory state. A finished request keeps only its small stage
 * map until the caller drops the request object.
 */

const MAX_EVENTS = 4000
const MAX_STAGES_PER_REQUEST = 16
const ALLOWED_DETAILS = new Set([
  'page',
  'pixelWidth',
  'pixelHeight',
  'width',
  'height',
  'cacheBytes',
  'count',
  'reason',
  'version',
])

let events = []
let counters = new Map()
let gauges = new Map()
let requestSummary = new Map()
let currentSession = 'anonymous-0'
let sessionCounter = 0
let sessionEpochCounter = 1
let currentSessionEpoch = 1
let currentSessionStartedAt =
  typeof performance !== 'undefined' && typeof performance.now === 'function'
    ? performance.now()
    : Date.now()
let requestCounter = 0
let longTaskObserver = null

function isDevBuild() {
  if (typeof __PMR_DEV__ === 'undefined') return globalThis.__PMR_DEV__ === true
  return __PMR_DEV__ === true
}

/** Whether this runtime should emit performance events. */
export function perfEnabled() {
  if (!isDevBuild()) return false
  if (globalThis.__PMR_PERF__ === false) return false
  try {
    if (globalThis.window?.localStorage?.getItem('pdf-math-reader.perf') === '0') {
      return false
    }
  } catch {
    // Storage can be unavailable in hardened browser contexts.
  }
  return true
}

/** Monotonic timestamp in milliseconds. */
export function perfNow() {
  if (typeof performance !== 'undefined' && typeof performance.now === 'function') {
    return performance.now()
  }
  return Date.now()
}

/** Timestamp only when tracing is enabled (zero otherwise). */
export function perfTick() {
  return perfEnabled() ? perfNow() : 0
}

/** Elapsed time for a value returned by `perfTick`. */
export function perfElapsed(started) {
  return started > 0 ? perfNow() - started : 0
}

function clearSessionState() {
  events = []
  counters = new Map()
  gauges = new Map()
  requestSummary = new Map()
  requestCounter = 0
}

/** Start a fresh anonymous trace session, one per opened document. */
export function startPerfSession() {
  sessionCounter += 1
  currentSession = `session-${sessionCounter}`
  currentSessionEpoch = (sessionEpochCounter += 1)
  currentSessionStartedAt = perfNow()
  clearSessionState()
  return currentSession
}

export function currentPerfSession() {
  return currentSession
}

/**
 * Opaque session token captured when asynchronous work starts (R3-B). The
 * visible session label may restart after a debug reset, but this epoch is
 * monotonic and never reused within a page lifetime.
 */
export function perfSessionId() {
  return perfEnabled() ? currentSessionEpoch : 0
}

function pushEvent(event) {
  if (!perfEnabled()) return
  if (events.length >= MAX_EVENTS) events.splice(0, events.length - MAX_EVENTS + 1)
  events.push(event)
}

function cleanDetails(details) {
  const output = {}
  if (details === null || typeof details !== 'object') return output
  for (const key of ALLOWED_DETAILS) {
    const value = details[key]
    if (typeof value === 'number' && Number.isFinite(value)) output[key] = value
    else if (key === 'reason' && typeof value === 'string') output[key] = value.slice(0, 60)
  }
  return output
}

/** Allocate a request id for an open, page turn or zoom action. */
export function beginPerfRequest(kind, details = {}) {
  if (!perfEnabled()) return null
  requestCounter += 1
  const startedAt = perfNow()
  const request = {
    id: `request-${requestCounter}`,
    kind: String(kind),
    session: currentSession,
    startedAt,
    lastStageAt: startedAt,
    outcome: null,
    renderVersion: undefined,
    record: null,
  }
  const record = {
    id: request.id,
    kind: request.kind,
    session: request.session,
    startedAt,
    sessionEpoch: currentSessionEpoch,
    outcome: null,
    stages: [],
    stageKeys: new Set(),
  }
  request.record = record
  pushEvent({
    type: 'request-start',
    requestId: request.id,
    session: request.session,
    kind: request.kind,
    ...cleanDetails(details),
  })
  return request
}

/**
 * Mark one observable stage on a request once.
 *
 * Only the current session and a request that has not been superseded,
 * cancelled or failed may record stages. A completed request still accepts
 * late legitimate stages (`hd`, `interactive`, `rail`) because the plugin
 * binds those calls to the same request and render version; duplicate stages
 * are ignored.
 */
export function markPerfStage(request, stage, details = {}) {
  if (request === null || request === undefined || !perfEnabled()) return false
  const record = request.record
  if (
    record === null ||
    record === undefined ||
    record.sessionEpoch !== currentSessionEpoch
  ) {
    return false
  }
  if (record.outcome === 'superseded' || record.outcome === 'cancelled') return false
  if (record.outcome === 'failed' || record.outcome === 'unchanged') return false
  const name = String(stage)
  if (record.stageKeys.has(name) || record.stages.length >= MAX_STAGES_PER_REQUEST) {
    return false
  }
  record.stageKeys.add(name)
  const now = perfNow()
  const durationMs = now - request.startedAt
  const stageMs = now - request.lastStageAt
  request.lastStageAt = now
  const cleaned = cleanDetails(details)
  const version = Number.isFinite(request.renderVersion) ? request.renderVersion : undefined
  const versionDetails = version === undefined ? {} : { version }
  const stageRecord = { stage: name, durationMs, stageMs, ...cleaned, ...versionDetails }
  record.stages.push(stageRecord)
  pushEvent({
    type: 'stage',
    requestId: request.id,
    session: request.session,
    kind: request.kind,
    stage: name,
    durationMs,
    stageMs,
    ...cleaned,
    ...versionDetails,
  })
  return true
}

function summaryForKind(kind) {
  let summary = requestSummary.get(kind)
  if (summary === undefined) {
    summary = { completed: 0, superseded: 0, cancelled: 0, failed: 0 }
    requestSummary.set(kind, summary)
  }
  return summary
}

/** Finish a request with completed, superseded, cancelled, failed or unchanged. */
export function finishPerfRequest(request, outcome, details = {}) {
  if (request === null || request === undefined || !perfEnabled()) return false
  if (request.record === null || request.record === undefined) return false
  if (request.record.sessionEpoch !== currentSessionEpoch) return false
  if (request.record.outcome !== null) return false
  request.record.outcome = outcome
  const summary = summaryForKind(request.kind)
  summary[outcome] = (summary[outcome] ?? 0) + 1
  pushEvent({
    type: 'request-end',
    requestId: request.id,
    session: request.session,
    kind: request.kind,
    outcome,
    durationMs: perfNow() - request.startedAt,
    ...cleanDetails(details),
    ...(Number.isFinite(request.renderVersion) ? { version: request.renderVersion } : {}),
  })
  return true
}

export function supersedePerfRequest(request) {
  return finishPerfRequest(request, 'superseded')
}

export function cancelPerfRequest(request) {
  return finishPerfRequest(request, 'cancelled')
}

export function failPerfRequest(request) {
  return finishPerfRequest(request, 'failed')
}

/**
 * Count work only when the captured session is still the current session.
 * Async callers capture `perfSessionId()` when they start (R3-B).
 */
export function recordPerfCountFor(sessionEpoch, name, count = 1, durationMs = 0) {
  if (!perfEnabled()) return
  if (sessionEpoch === 0 || sessionEpoch !== currentSessionEpoch) return
  const key = String(name)
  const entry = counters.get(key) ?? { count: 0, totalMs: 0, maxMs: 0 }
  entry.count += count
  if (Number.isFinite(durationMs) && durationMs > 0) {
    entry.totalMs += durationMs
    entry.maxMs = Math.max(entry.maxMs, durationMs)
  }
  counters.set(key, entry)
}

/** Count one kind of work in the current session. */
export function recordPerfCount(name, count = 1, durationMs = 0) {
  recordPerfCountFor(perfSessionId(), name, count, durationMs)
}

/** Record a point-in-time gauge only for the captured live session. */
export function recordPerfGaugeFor(sessionEpoch, name, value) {
  if (!perfEnabled()) return
  if (sessionEpoch === 0 || sessionEpoch !== currentSessionEpoch) return
  if (!Number.isFinite(value)) return
  const key = String(name)
  const entry = gauges.get(key) ?? { value: 0, peak: 0 }
  entry.value = value
  entry.peak = Math.max(entry.peak, value)
  gauges.set(key, entry)
}

/** Record a point-in-time gauge in the current session. */
export function recordPerfGauge(name, value) {
  recordPerfGaugeFor(perfSessionId(), name, value)
}

/** Observe browser long tasks (> 50 ms) while tracing is enabled. */
export function startPerfObserver() {
  if (!perfEnabled()) return () => {}
  if (longTaskObserver !== null) return () => stopPerfObserver()
  if (typeof PerformanceObserver !== 'function') return () => {}
  try {
    longTaskObserver = new PerformanceObserver((list) => {
      if (!perfEnabled()) return
      const sessionEpoch = currentSessionEpoch
      const sessionStartedAt = currentSessionStartedAt
      for (const entry of list.getEntries()) {
        // Entries that started before this document session began belong to
        // the previous session (or before tracing was reset).
        if (entry.startTime < sessionStartedAt) continue
        recordPerfCountFor(sessionEpoch, 'longTask', 1, entry.duration)
        pushEvent({
          type: 'longtask',
          session: currentSession,
          durationMs: Math.round(entry.duration * 10) / 10,
        })
      }
    })
    longTaskObserver.observe({ entryTypes: ['longtask'] })
  } catch {
    longTaskObserver = null
  }
  return () => stopPerfObserver()
}

function stopPerfObserver() {
  try {
    longTaskObserver?.disconnect?.()
  } catch {
    // Ignore observers already torn down by the browser.
  }
  longTaskObserver = null
}

/** Copy of the current session's bounded raw event log. */
export function perfLog() {
  return events.map((event) => ({ ...event }))
}

/** Aggregated outcomes, counters, gauges and long-task totals for this session. */
export function perfSummary() {
  const requestOutcomes = {}
  for (const [kind, summary] of requestSummary.entries()) {
    requestOutcomes[kind] = { ...summary }
  }
  const counterSummary = {}
  for (const [name, entry] of counters.entries()) counterSummary[name] = { ...entry }
  const gaugeSummary = {}
  for (const [name, entry] of gauges.entries()) gaugeSummary[name] = { ...entry }
  return {
    session: currentSession,
    events: events.length,
    requests: requestOutcomes,
    counters: counterSummary,
    gauges: gaugeSummary,
  }
}

/** Clear all tracing state (used by tests and the debug entry's reset()). */
export function resetPerf() {
  stopPerfObserver()
  events = []
  counters = new Map()
  gauges = new Map()
  requestSummary = new Map()
  requestCounter = 0
  sessionCounter = 0
  currentSession = 'anonymous-0'
  currentSessionEpoch = (sessionEpochCounter += 1)
  currentSessionStartedAt = perfNow()
}
