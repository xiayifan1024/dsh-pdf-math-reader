import { Component, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  chatWithPaper,
  fetchHealth,
  fetchModels,
  listSkills,
  loadSkill,
  saveNotes,
  translateSegments,
} from './api'
import { Icon } from './icons'
import {
  DEFAULT_TRANSLATION_KEY,
  normalizeTranslationKey,
  translationKeyFromEvent,
} from './translation-key.js'
import { CHAT_TOKEN_STEPS, normalizeChatTokens } from '../lib/chat-settings.js'
import {
  buildAtoms,
  buildPageModel,
  drawPdfRaster,
  fileFingerprint,
  findParagraphByAnchor,
  glossaryKey,
  isPdfFile,
  loadPdfJs,
  makeBatches,
  openPdf,
  parseGlossary,
  pdfPixelRatio,
  renderEquationCrop,
  renderEquationCropCanvas,
  renderPdfPage,
  renderThumbnail,
  resolveOutline,
  supportsRasterSnapshot,
} from './pdf'
import { atomInCrop, overlapRatio } from './equations'
import { composeReading } from './article'
import { readBoldText } from './emphasis.js'
import { collectFigureRegions } from './figures'
import { exportImagePdf, exportOrdinals, saveFileName, saveRenderOptions } from './figure-export'
import {
  createPageCaches,
  disposeCaches,
  invalidateModel,
  lookaheadIsUseful,
  peekText,
  readFigures,
  readModel,
  readRaster,
  readText,
  rasterFitsBudget,
  releaseRaster,
  shareFigureTask,
  shareTextTask,
  writeFigures,
  writeModel,
  writeText,
} from './cache'
import { storeRasterSnapshot } from './raster-snapshot'
import { createSharedTasks, isAbortError } from './shared-tasks'
import { createPreviewCache } from './preview-cache'
import { classifyRailCards, createRailReadiness } from './rail-readiness'
import { loadOutlineState } from './outline-task'
import { planFitView, planZoomStep } from './zoom-policy'
import { createTextLayerTracker } from './text-layer-state'
import {
  copyPreviewCanvas,
  drawPreparedImage,
  drawRegionFromSource,
  previewMetrics,
  releasePreviewCanvas,
  regionCropBox,
} from './preview'
import {
  beginPerfRequest,
  cancelPerfRequest,
  failPerfRequest,
  finishPerfRequest,
  markPerfStage,
  perfEnabled,
  perfLog,
  perfSessionId,
  perfSummary,
  recordPerfCount,
  recordPerfCountFor,
  recordPerfGauge,
  recordPerfGaugeFor,
  resetPerf,
  startPerfObserver,
  startPerfSession,
  supersedePerfRequest,
} from './perf'
import { extractReferences } from './references'
import { scanSearchPages, searchScrollLeft } from './search'
import {
  clearReadingPositions,
  loadReadingPositions,
  readingPositionFor,
  updateReadingPosition,
} from './reading-position'
import { restorePlaceholders } from '../lib/placeholders.js'
import { createZip, dataUrlToBytes } from './zip'
import { en, translate, zh } from './locales'
import { CSS } from './styles'
import { renderChatMarkdown } from './chat-markdown.js'

function AssistantMessage({ content }) {
  const html = useMemo(() => renderChatMarkdown(content), [content])
  return (
    <div className="pmr-msg-body pmr-markdown" dangerouslySetInnerHTML={{ __html: html }} />
  )
}

const SETTINGS_KEY = 'pdf-math-reader.settings.v1'
const NOTES_KEY = 'pdf-math-reader.notes.v1'
const EQUATIONS_KEY = 'pdf-math-reader.equations.v1'
const PANEL_ID = 'pdf-math-reader'

// Development build only: the normal production bundle compiles this branch
// away, including its references to the debug readers. A real perf request is
// recorded by `selfTest()` so an artifact smoke test can prove the read/reset
// path is actually wired to the plugin's perf module state.
if (__PMR_DEV__ === true && typeof window !== 'undefined') {
  window.__PDF_MATH_READER_PERF__ = {
    summary: () => perfSummary(),
    events: () => perfLog(),
    reset: () => {
      resetPerf()
      startPerfObserver()
    },
    enabled: () => perfEnabled(),
    selfTest: () => {
      const session = startPerfSession()
      const request = beginPerfRequest('self-test', { page: 0 })
      markPerfStage(request, 'visible', {
        page: 0,
        pixelWidth: 1,
        pixelHeight: 1,
        reason: 'self-test',
      })
      finishPerfRequest(request, 'completed', { page: 0 })
      return { session, summary: perfSummary(), events: perfLog() }
    },
  }
}
const EMPTY_OVERRIDES = { added: [], removed: [], figures: [], manualFigures: [] }
const EMPTY_SEARCH = {
  status: 'idle',
  query: '',
  pages: [],
  total: 0,
  done: 0,
  pageCount: 0,
  truncated: false,
  failedPages: 0,
  error: '',
}
// Result rows shown per page; every stored hit is still highlighted on the page
// after a jump, so a common word does not produce an endless list.
const SEARCH_ROWS_PER_PAGE = 5
// Keep in sync with the `max-width: 980px` media query in styles.js: below this
// width the reader hides its rail and search moves into a floating panel.
const NARROW_LAYOUT_QUERY = '(max-width: 980px)'
const NARROW_LAYOUT_WIDTH = 980
// Sidebar tile: a small raster served by the Host under /pdf-reader/assets/.
const PANEL_ICON = '/pdf-reader/assets/icon-128.png'

const LANGUAGES = [
  { id: 'zh-CN', label: '简体中文' },
  { id: 'zh-TW', label: '繁體中文' },
  { id: 'en', label: 'English' },
  { id: 'ja', label: '日本語' },
  { id: 'ko', label: '한국어' },
  { id: 'de', label: 'Deutsch' },
  { id: 'fr', label: 'Français' },
  { id: 'es', label: 'Español' },
  { id: 'ru', label: 'Русский' },
  { id: 'it', label: 'Italiano' },
  { id: 'pt', label: 'Português' },
]

function clamp(value, min, max) {
  return Math.min(max, Math.max(min, value))
}

function isAbort(error) {
  return (
    error?.name === 'AbortError' ||
    error?.name === 'RenderingCancelledException' ||
    error?.name === 'AbortException' ||
    error?.code === 'TRANSLATION_ABORTED' ||
    error?.code === 'ABORT_ERR'
  )
}

/** Display scale for a page of `baseWidth` points. */
function pageDisplayScale(baseWidth, viewerWidth, zoomMode, zoom) {
  if (!(baseWidth > 0)) return 1
  if (zoomMode === 'fit') return clamp(Math.max(260, viewerWidth - 56) / baseWidth, 0.4, 3)
  return clamp(zoom, 0.35, 4)
}

/** Untransformed page size of a canonical (scale-1) model. */
function modelBaseSize(model) {
  const width = Number.isFinite(model?.pageWidth) ? model.pageWidth : model?.viewport?.width
  const height = Number.isFinite(model?.pageHeight) ? model.pageHeight : model?.viewport?.height
  return {
    width: Number.isFinite(width) && width > 0 ? width : 612,
    height: Number.isFinite(height) && height > 0 ? height : 792,
  }
}

/**
 * Run `callback` in an idle slot. The timeout keeps a busy tab from starving
 * read-ahead, and the returned function cancels a pending slot.
 */
function scheduleIdle(callback, timeoutMs = 1500) {
  if (typeof window.requestIdleCallback === 'function') {
    const id = window.requestIdleCallback(callback, { timeout: timeoutMs })
    return () => window.cancelIdleCallback?.(id)
  }
  const id = window.setTimeout(() => callback({ didTimeout: true, timeRemaining: () => 0 }), 250)
  return () => window.clearTimeout(id)
}

function abortDomError() {
  return new DOMException('Aborted', 'AbortError')
}

/**
 * Wait for an idle slot while the foreground is not rendering a page turn.
 * Pending callbacks are cancelled through `signal` so closing a document does
 * not leave a timer behind.
 */
function waitForIdleSlot(signal, isBusy) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted === true) {
      reject(abortDomError())
      return
    }
    let settled = false
    let cancelIdle = null
    let timer = null
    const cleanup = () => {
      if (cancelIdle !== null) {
        cancelIdle()
        cancelIdle = null
      }
      if (timer !== null) {
        window.clearTimeout(timer)
        timer = null
      }
      signal?.removeEventListener?.('abort', onAbort)
    }
    const onAbort = () => {
      if (settled) return
      settled = true
      cleanup()
      reject(abortDomError())
    }
    const schedule = () => {
      if (settled) return
      if (signal?.aborted === true) {
        onAbort()
        return
      }
      if (isBusy()) {
        timer = window.setTimeout(schedule, 120)
        return
      }
      cancelIdle = scheduleIdle(() => {
        cancelIdle = null
        if (settled) return
        if (signal?.aborted === true) {
          onAbort()
          return
        }
        if (isBusy()) {
          schedule()
          return
        }
        settled = true
        cleanup()
        resolve()
      }, 1500)
    }
    signal?.addEventListener?.('abort', onAbort, { once: true })
    schedule()
  })
}

/** Run after the browser has had one paint opportunity for the new pixels. */
function afterNextPaint(callback) {
  if (typeof window !== 'undefined' && typeof window.requestAnimationFrame === 'function') {
    let cancelled = false
    let frame = 0
    const second = () => {
      if (cancelled) return
      frame = window.requestAnimationFrame(() => {
        if (!cancelled) callback()
      })
    }
    const first = window.requestAnimationFrame(second)
    return () => {
      cancelled = true
      window.cancelAnimationFrame(first)
      window.cancelAnimationFrame(frame)
    }
  }
  const timer = window.setTimeout(callback, 16)
  return () => window.clearTimeout(timer)
}

/** Raw text items for one page, shared by the viewer, chat and export. */
async function pageTextContent(meta, pageIndex, page, options = {}) {
  const perfEpoch = perfSessionId()
  const useCache = options.cache !== false
  const cached = useCache ? readText(meta, pageIndex) : peekText(meta, pageIndex)
  if (cached !== undefined) return cached
  // A page prefetch and a foreground visit share one request, so turning onto a
  // page being prefetched does not extract its text twice on the same worker.
  const textContent = await shareTextTask(meta, pageIndex, () =>
    {
      recordPerfCountFor(perfEpoch, 'text:read', 1)
      return page.getTextContent({ includeMarkedContent: false })
    },
  )
  return useCache ? writeText(meta, pageIndex, textContent) : textContent
}

/** Figure regions survive model invalidation: corrections never move artwork. */
async function pageFigureRegions(meta, pageIndex, page, library, baseViewport) {
  const cached = readFigures(meta, pageIndex)
  if (cached !== undefined) return cached
  let regions = []
  try {
    regions = await shareFigureTask(meta, pageIndex, () =>
      collectFigureRegions(page, library, baseViewport),
    )
  } catch (error) {
    console.warn('pdf-math-reader: figure detection failed', error)
    regions = []
  }
  return writeFigures(meta, pageIndex, regions)
}

function loadNotes() {
  try {
    const raw = window.localStorage?.getItem(NOTES_KEY)
    if (raw === null || raw === undefined) return []
    const parsed = JSON.parse(raw)
    if (!Array.isArray(parsed)) return []
    return parsed
      .filter(
        (note) =>
          note !== null &&
          typeof note === 'object' &&
          typeof note.id === 'string' &&
          typeof note.doc === 'string' &&
          Number.isInteger(note.pageIndex) &&
          typeof note.paragraphId === 'string' &&
          typeof note.text === 'string',
      )
      .slice(-500)
  } catch {
    return []
  }
}

function newNoteId() {
  try {
    return window.crypto.randomUUID()
  } catch {
    return `note-${Date.now()}-${Math.random().toString(16).slice(2)}`
  }
}

function normalizeModelSelection(value) {
  if (value === null || typeof value !== 'object') return null
  const provider = typeof value.provider === 'string' ? value.provider.trim() : ''
  const model = typeof value.model === 'string' ? value.model.trim() : ''
  if (provider === '' || model === '') return null
  const reasoningEffort =
    typeof value.reasoningEffort === 'string' ? value.reasoningEffort.trim() : ''
  return {
    provider,
    model,
    ...(reasoningEffort === '' ? {} : { reasoningEffort }),
  }
}

function loadSettings() {
  const fallback = {
    targetLanguage: 'zh-CN',
    glossaryText: '',
    saveDir: '',
    railWidth: 218,
    translationWidth: 390,
    viewMode: 'bilingual',
    readingFontSize: 16,
    wheelPageTurn: true,
    keyboardPageTurn: true,
    edgePageTurn: true,
    translationKey: DEFAULT_TRANSLATION_KEY,
    translationSelection: null,
    chatSelection: null,
    chatMaxTokens: 8192,
  }
  try {
    const raw = window.localStorage?.getItem(SETTINGS_KEY)
    if (raw === null || raw === undefined) return fallback
    const parsed = JSON.parse(raw)
    const width = (value, low, high, normal) => {
      const number = Number(value)
      return Number.isFinite(number) ? Math.min(high, Math.max(low, Math.round(number))) : normal
    }
    return {
      targetLanguage:
        typeof parsed?.targetLanguage === 'string' && parsed.targetLanguage !== ''
          ? parsed.targetLanguage
          : fallback.targetLanguage,
      glossaryText: typeof parsed?.glossaryText === 'string' ? parsed.glossaryText : '',
      saveDir: typeof parsed?.saveDir === 'string' ? parsed.saveDir : '',
      railWidth: width(parsed?.railWidth, 160, 380, fallback.railWidth),
      translationWidth: width(parsed?.translationWidth, 300, 640, fallback.translationWidth),
      viewMode: ['bilingual', 'translation', 'source'].includes(parsed?.viewMode)
        ? parsed.viewMode
        : fallback.viewMode,
      readingFontSize: width(parsed?.readingFontSize, 13, 22, fallback.readingFontSize),
      wheelPageTurn: parsed?.wheelPageTurn !== false,
      keyboardPageTurn: parsed?.keyboardPageTurn !== false,
      edgePageTurn: parsed?.edgePageTurn !== false,
      translationKey: normalizeTranslationKey(parsed?.translationKey) ?? DEFAULT_TRANSLATION_KEY,
      translationSelection: normalizeModelSelection(parsed?.translationSelection),
      chatSelection: normalizeModelSelection(parsed?.chatSelection),
      chatMaxTokens: normalizeChatTokens(parsed?.chatMaxTokens),
    }
  } catch {
    return fallback
  }
}

function normalizeBox(value) {
  if (!Array.isArray(value) || value.length !== 4) return null
  const numbers = value.map((entry) => Number(entry))
  if (!numbers.every((entry) => Number.isFinite(entry))) return null
  const box = [
    Math.min(numbers[0], numbers[2]),
    Math.min(numbers[1], numbers[3]),
    Math.max(numbers[0], numbers[2]),
    Math.max(numbers[1], numbers[3]),
  ]
  if (box[2] - box[0] < 1 || box[3] - box[1] < 1) return null
  return box
}

function sameBox(left, right) {
  return right !== undefined && left.every((value, index) => value === right[index])
}

/** Equation and figure corrections persist per document fingerprint and page. */
function loadEquationOverrides() {
  try {
    const raw = window.localStorage?.getItem(EQUATIONS_KEY)
    if (raw === null || raw === undefined) return {}
    const parsed = JSON.parse(raw)
    if (parsed === null || typeof parsed !== 'object') return {}
    const output = {}
    for (const [fingerprint, pages] of Object.entries(parsed)) {
      if (pages === null || typeof pages !== 'object') continue
      const pageMap = {}
      for (const [pageIndex, entry] of Object.entries(pages)) {
        const index = Number(pageIndex)
        if (!Number.isInteger(index) || index < 0) continue
        const added = Array.isArray(entry?.added)
          ? entry.added
              .map((item) => {
                const bbox = normalizeBox(item?.bbox)
                if (bbox === null) return null
                const replaces = normalizeBox(item?.replaces)
                return {
                  bbox,
                  ...(item.exact === true ? { exact: true } : {}),
                  ...(replaces === null ? {} : { replaces }),
                }
              })
              .filter((item) => item !== null)
              .slice(0, 200)
          : []
        const removed = Array.isArray(entry?.removed)
          ? entry.removed.map(normalizeBox).filter((box) => box !== null).slice(0, 200)
          : []
        const figures = Array.isArray(entry?.figures)
          ? entry.figures.map(normalizeBox).filter((box) => box !== null).slice(0, 200)
          : []
        const manualFigures = Array.isArray(entry?.manualFigures)
          ? entry.manualFigures
              .map((item) => {
                const bbox = normalizeBox(item?.bbox)
                if (bbox === null) return null
                const replaces = normalizeBox(item?.replaces)
                return {
                  id: typeof item?.id === 'string' ? item.id.slice(0, 64) : '',
                  bbox,
                  ...(replaces === null ? {} : { replaces }),
                }
              })
              .filter((item) => item !== null)
              .slice(0, 200)
          : []
        if (
          added.length === 0 &&
          removed.length === 0 &&
          figures.length === 0 &&
          manualFigures.length === 0
        ) {
          continue
        }
        pageMap[index] = { v: 2, added, removed, figures, manualFigures }
      }
      if (Object.keys(pageMap).length > 0) output[fingerprint] = pageMap
    }
    return output
  } catch {
    return {}
  }
}

function pageOverridesFor(all, fingerprint, pageIndex) {
  if (fingerprint === '' || fingerprint === undefined) return EMPTY_OVERRIDES
  const entry = all?.[fingerprint]?.[pageIndex]
  if (entry === null || entry === undefined) return EMPTY_OVERRIDES
  return {
    added: Array.isArray(entry.added) ? entry.added : [],
    removed: Array.isArray(entry.removed) ? entry.removed : [],
    figures: Array.isArray(entry.figures) ? entry.figures : [],
    manualFigures: Array.isArray(entry.manualFigures) ? entry.manualFigures : [],
  }
}

function baseName(name) {
  return String(name).replace(/\.pdf$/i, '') || 'document'
}

function downloadBlob(content, filename, type) {
  const blob = new Blob([content], { type })
  const url = URL.createObjectURL(blob)
  const anchor = document.createElement('a')
  anchor.href = url
  anchor.download = filename
  anchor.rel = 'noopener'
  document.body.appendChild(anchor)
  anchor.click()
  anchor.remove()
  window.setTimeout(() => URL.revokeObjectURL(url), 1500)
}

function ImageExport({ tt, pdf, pageIndex, bbox, saveName, rotation = 0, onNotify }) {
  const [format, setFormat] = useState('300')
  const [saving, setSaving] = useState(false)
  const exportAbortRef = useRef(null)
  useEffect(() => {
    setSaving(false)
    return () => exportAbortRef.current?.abort()
  }, [pdf, pageIndex, bbox, rotation])
  const save = async () => {
    if (exportAbortRef.current && !exportAbortRef.current.signal.aborted) return
    const controller = new AbortController()
    exportAbortRef.current = controller
    const { signal } = controller
    setSaving(true)
    try {
      const filename = format === 'pdf' ? saveName.replace(/\.png$/i, '.pdf') : saveName
      const page = await pdf.getPage(pageIndex + 1)
      signal.throwIfAborted()
      const result = await renderEquationCrop(page, bbox,
        saveRenderOptions(format === 'pdf' ? 600 : Number(format), rotation), signal)
      signal.throwIfAborted()
      if (!result.dataUrl?.startsWith('data:image/png')) throw new Error('Empty crop')
      if (format === 'pdf') {
        const bytes = await exportImagePdf(result, bbox, rotation, signal)
        signal.throwIfAborted()
        downloadBlob(bytes, filename, 'application/pdf')
      } else {
        downloadBlob(dataUrlToBytes(result.dataUrl), filename, 'image/png')
      }
      onNotify?.(tt('toast.imageSaved', { name: filename }))
    } catch (error) {
      if (!signal.aborted && !isAbort(error)) onNotify?.(tt('toast.imageSaveFailed'), 'error')
    } finally {
      if (exportAbortRef.current === controller) {
        exportAbortRef.current = null
        if (!signal.aborted) setSaving(false)
      }
    }
  }
  return (
    <span className="pmr-image-export">
      <select aria-label={tt('image.format')} title={tt('image.qualityHint')}
        value={format} onChange={(event) => setFormat(event.target.value)} disabled={saving}>
        <option value="300">PNG · 300 dpi</option>
        <option value="600">PNG · 600 dpi</option>
        <option value="pdf">{tt('image.imagePdf')}</option>
      </select>
      <button type="button" onClick={save} disabled={saving}
        title={tt(saving ? 'image.saving' : 'image.save')}
        aria-label={tt(saving ? 'image.saving' : 'image.save')}>
        {saving ? <span className="pmr-spinner" /> : <Icon name="download" size={12} />}
      </button>
    </span>
  )
}

function escapeHtml(value) {
  return String(value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
}

function useT(t) {
  return useCallback((key, values) => translate(t, key, values), [t])
}

function isEditableTarget(target) {
  if (typeof HTMLElement === 'undefined' || !(target instanceof HTMLElement)) return false
  return (
    target.tagName === 'INPUT' ||
    target.tagName === 'TEXTAREA' ||
    target.tagName === 'SELECT' ||
    target.isContentEditable
  )
}

function readNarrowLayout() {
  if (typeof window === 'undefined') return false
  if (typeof window.matchMedia === 'function') {
    return window.matchMedia(NARROW_LAYOUT_QUERY).matches
  }
  return Number(window.innerWidth) <= NARROW_LAYOUT_WIDTH
}

/** Whether the reader is in its narrow layout (the rail is hidden by CSS). */
function useNarrowLayout() {
  const [narrow, setNarrow] = useState(readNarrowLayout)
  useEffect(() => {
    if (typeof window === 'undefined') return undefined
    if (typeof window.matchMedia === 'function') {
      const media = window.matchMedia(NARROW_LAYOUT_QUERY)
      const update = () => setNarrow(media.matches)
      update()
      if (typeof media.addEventListener === 'function') {
        media.addEventListener('change', update)
        return () => media.removeEventListener('change', update)
      }
      if (typeof media.addListener === 'function') {
        media.addListener(update)
        return () => media.removeListener(update)
      }
      return undefined
    }
    const update = () => setNarrow(Number(window.innerWidth) <= NARROW_LAYOUT_WIDTH)
    update()
    window.addEventListener('resize', update)
    return () => window.removeEventListener('resize', update)
  }, [])
  return narrow
}

function EmptyState({ tt, onPick, error, opening }) {
  return (
    <div className="pmr-empty">
      <div className="pmr-empty-card">
        <div className="pmr-empty-icon">
          {opening ? <span className="pmr-spinner" /> : <Icon name="book" size={30} />}
        </div>
        <h1>{opening ? tt('empty.opening') : tt('empty.title')}</h1>
        <p>{opening ? tt('empty.desc') : tt('empty.desc')}</p>
        {!opening && (
          <>
            {error !== '' && (
              <div className="pmr-inline-error" role="alert">
                <Icon name="alert" size={14} />
                <span>{error}</span>
              </div>
            )}
            <div className="pmr-empty-actions">
              <button type="button" className="pmr-btn pmr-btn-primary" onClick={onPick}>
                <Icon name="folder" size={16} />
                {tt('empty.open')}
              </button>
            </div>
            <div className="pmr-drop-hint">{tt('empty.drop')}</div>
            <div className="pmr-features">
              <div className="pmr-feature">
                <div className="pmr-feature-title">
                  <Icon name="sparkle" size={14} />
                  {tt('empty.feature.formula')}
                </div>
                <div className="pmr-feature-desc">{tt('empty.feature.formula.desc')}</div>
              </div>
              <div className="pmr-feature">
                <div className="pmr-feature-title">
                  <Icon name="languages" size={14} />
                  {tt('empty.feature.bilingual')}
                </div>
                <div className="pmr-feature-desc">{tt('empty.feature.bilingual.desc')}</div>
              </div>
              <div className="pmr-feature">
                <div className="pmr-feature-title">
                  <Icon name="list" size={14} />
                  {tt('empty.feature.full')}
                </div>
                <div className="pmr-feature-desc">{tt('empty.feature.full.desc')}</div>
              </div>
            </div>
          </>
        )}
      </div>
    </div>
  )
}

function SettingsPanel({ tt, settings, onChange, onClose, onClearCache, onClearPositions, health }) {
  const [invalidKey, setInvalidKey] = useState(false)
  const recordKey = (event) => {
    if (event.key === 'Tab' || event.key === 'Escape') return
    event.stopPropagation()
    if (event.ctrlKey || event.metaKey || event.altKey) return
    event.preventDefault()
    if (event.repeat || event.isComposing) return
    const translationKey = translationKeyFromEvent(event)
    setInvalidKey(translationKey === null)
    if (translationKey !== null) onChange({ translationKey })
  }
  const [draft, setDraft] = useState(settings.glossaryText)
  useEffect(() => setDraft(settings.glossaryText), [settings.glossaryText])
  const commitGlossary = () => onChange({ glossaryText: draft })
  const modelText =
    health?.status === 'ready' || health?.status === 'unavailable'
      ? `${health.provider ?? '—'} · ${health.model ?? '—'}`
      : tt('status.loading')
  return (
    <div className="pmr-settings" role="dialog" aria-label={tt('settings.title')}>
      <h2>{tt('settings.title')}</h2>
      <div className="pmr-field" role="group" aria-labelledby="pmr-page-turn">
        <span className="pmr-label" id="pmr-page-turn">{tt('settings.pageTurn')}</span>
        {['wheelPageTurn', 'keyboardPageTurn', 'edgePageTurn'].map((key) => (
          <label className="pmr-turn-option" key={key}>
            <input
              type="checkbox"
              checked={settings[key]}
              onChange={(event) => onChange({ [key]: event.target.checked })}
            />
            {tt('settings.' + key)}
          </label>
        ))}
      </div>
      <div className="pmr-field">
        <label className="pmr-label" htmlFor="pmr-translation-key">
          {tt('settings.translationKey')}
        </label>
        <input
          className="pmr-input"
          id="pmr-translation-key"
          style={{ width: 90, marginRight: 8 }}
          value={settings.translationKey}
          readOnly
          aria-describedby="pmr-key-hint"
          onKeyDown={recordKey}
          onBlur={() => setInvalidKey(false)}
        />
        <button
          type="button"
          className="pmr-btn pmr-btn-ghost"
          onClick={() => onChange({ translationKey: DEFAULT_TRANSLATION_KEY })}
        >
          {tt('settings.resetKey')}
        </button>
        <div className="pmr-help" id="pmr-key-hint" aria-live="polite">
          {tt(invalidKey ? 'settings.invalidKey' : 'settings.keyHint')}
        </div>
      </div>
      <div className="pmr-field">
        <label className="pmr-label" htmlFor="pmr-target">
          {tt('settings.target')}
        </label>
        <select
          id="pmr-target"
          className="pmr-select"
          style={{ width: '100%', maxWidth: '100%', height: 32 }}
          value={settings.targetLanguage}
          onChange={(event) => onChange({ targetLanguage: event.target.value })}
        >
          {LANGUAGES.map((language) => (
            <option key={language.id} value={language.id}>
              {language.label}
            </option>
          ))}
        </select>
      </div>
      <div className="pmr-field">
        <label className="pmr-label" htmlFor="pmr-glossary">
          {tt('settings.glossary')}
        </label>
        <textarea
          id="pmr-glossary"
          className="pmr-textarea"
          value={draft}
          placeholder={tt('settings.glossaryPlaceholder')}
          onChange={(event) => setDraft(event.target.value)}
          onBlur={commitGlossary}
        />
        <div className="pmr-help">{tt('settings.glossaryHint')}</div>
      </div>
      <div className="pmr-field">
        <label className="pmr-label" htmlFor="pmr-save-dir">
          {tt('settings.saveDir')}
        </label>
        <input
          id="pmr-save-dir"
          className="pmr-input"
          style={{ width: '100%', textAlign: 'left' }}
          value={settings.saveDir}
          placeholder={health?.defaultNotesDir ?? tt('settings.saveDirDefault')}
          onChange={(event) => onChange({ saveDir: event.target.value })}
        />
        <div className="pmr-help">
          {tt('settings.saveDirHint')}
          {health?.defaultNotesDir ? ` ${health.defaultNotesDir}` : ''}
        </div>
      </div>
      <div className="pmr-field">
        <span className="pmr-label">{tt('settings.model')}</span>
        <div className="pmr-model-row">
          <span
            className={`pmr-status-dot ${
              health?.status === 'ready'
                ? 'is-ok'
                : health?.status === 'error' || health?.status === 'unavailable'
                  ? 'is-error'
                  : 'is-busy'
            }`}
          />
          <span style={{ minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis' }}>{modelText}</span>
        </div>
        <div className="pmr-help">{tt('settings.modelHint')}</div>
      </div>
      <div className="pmr-field">
        <label className="pmr-label" htmlFor="pmr-chat-tokens">{tt('settings.chatTokens')}</label>
        <input
          id="pmr-chat-tokens"
          type="range"
          min="0"
          max={CHAT_TOKEN_STEPS.length - 1}
          step="1"
          value={CHAT_TOKEN_STEPS.indexOf(settings.chatMaxTokens)}
          aria-valuetext={`${settings.chatMaxTokens} tokens`}
          onChange={(event) => onChange({ chatMaxTokens: CHAT_TOKEN_STEPS[Number(event.target.value)] })}
          style={{ width: '100%' }}
        />
        <div className="pmr-help">{settings.chatMaxTokens} tokens · {tt(`settings.chatTokens.${settings.chatMaxTokens}`)}</div>
        <div className="pmr-help">{tt('settings.chatTokensHint')}</div>
      </div>
      <div className="pmr-field">
        <span className="pmr-label">{tt('settings.readingPosition')}</span>
        <div className="pmr-help">{tt('settings.readingPositionHint')}</div>
        <button
          type="button"
          className="pmr-btn pmr-btn-ghost"
          style={{ marginTop: 6 }}
          onClick={onClearPositions}
        >
          {tt('settings.clearPositions')}
        </button>
      </div>
      <div className="pmr-settings-footer">
        <span>{tt('settings.saved')}</span>
        <span style={{ display: 'inline-flex', gap: 6 }}>
          <button type="button" className="pmr-btn pmr-btn-ghost" onClick={onClearCache}>
            {tt('action.clear')}
          </button>
          <button type="button" className="pmr-btn pmr-btn-primary" onClick={onClose}>
            {tt('common.confirm')}
          </button>
        </span>
      </div>
      <div className="pmr-help" style={{ marginTop: 10, borderTop: '1px solid var(--dsw-alias-border-l1)', paddingTop: 9 }}>
        {tt('settings.about')}
        <br />
        {tt('settings.source')}
      </div>
    </div>
  )
}

function SearchPanel({ tt, query, inputRef, state, onChange, onSubmit, onClear, onJump, onClose }) {
  const trimmed = query.trim()
  const pending = trimmed !== state.query
  const searching = state.status === 'searching'
  const handleInputChange = (event) => {
    const value = event.target.value
    // Do not tear down a half-composed IME query; only act on a real empty value.
    if (event.nativeEvent.isComposing) {
      onChange(value)
      return
    }
    if (value.trim() === '') {
      onClear()
      return
    }
    onChange(value)
  }
  let status
  if (trimmed === '') {
    status = tt('search.hint')
  } else if (searching) {
    status = tt('search.progress', { done: state.done, total: state.pageCount })
  } else if (state.status === 'error') {
    status = state.error ? `${tt('search.failed')}: ${state.error}` : tt('search.allUnreadable')
  } else if (state.status === 'done' && !pending) {
    status =
      state.total === 0
        ? tt('search.empty')
        : tt('search.results', { count: state.total, pages: state.pages.length })
  } else {
    status = tt('search.pending')
  }
  return (
    <div className="pmr-search">
      <div className="pmr-search-bar">
        {searching ? <span className="pmr-spinner" /> : <Icon name="search" size={13} />}
        <input
          ref={inputRef}
          className="pmr-search-input"
          value={query}
          placeholder={tt('search.placeholder')}
          aria-label={tt('search.placeholder')}
          onChange={handleInputChange}
          onKeyDown={(event) => {
            if (event.nativeEvent.isComposing) return
            if (event.key === 'Enter') {
              event.preventDefault()
              onSubmit()
            } else if (event.key === 'Escape') {
              event.preventDefault()
              if (query.trim() === '' && onClose) onClose()
              else onClear()
            }
          }}
        />
        {(query !== '' || state.pages.length > 0) && (
          <button
            type="button"
            className="pmr-iconbtn"
            style={{ width: 20, height: 20 }}
            onClick={onClear}
            title={tt('search.clear')}
            aria-label={tt('search.clear')}
          >
            <Icon name="close" size={11} />
          </button>
        )}
        {onClose && (
          <button
            type="button"
            className="pmr-iconbtn"
            style={{ width: 20, height: 20 }}
            onClick={onClose}
            title={tt('search.close')}
            aria-label={tt('search.close')}
          >
            <Icon name="close" size={11} />
          </button>
        )}
      </div>
      <div
        className={`pmr-search-meta ${state.status === 'error' ? 'is-error' : ''}`}
        role="status"
        aria-live="polite"
      >
        <span>{status}
          {state.status === 'done' && state.failedPages > 0 && (
            <> {tt('search.incomplete', { count: state.failedPages })}</>
          )}
        </span>
        {searching && <span className="pmr-search-progress">{state.done}/{state.pageCount}</span>}
      </div>
      {state.pages.length > 0 && (
        <div className="pmr-search-results">
          {state.pages.map((page) => {
            const rows = page.hits.slice(0, SEARCH_ROWS_PER_PAGE)
            return (
              <div className="pmr-search-group" key={page.pageIndex}>
                {rows.map((hit, index) => (
                  <button
                    key={index}
                    type="button"
                    className="pmr-search-hit"
                    title={`${hit.snippet.before}${hit.snippet.match}${hit.snippet.after}`}
                    onClick={() => onJump(page, index)}
                  >
                    <span className="pmr-search-pageno">
                      {index === 0 ? page.pageIndex + 1 : ''}
                    </span>
                    <span className="pmr-search-snippet">
                      {hit.snippet.before}
                      <mark>{hit.snippet.match}</mark>
                      {hit.snippet.after}
                    </span>
                  </button>
                ))}
                {page.count > rows.length && (
                  <div className="pmr-search-more">
                    {tt('search.moreHits', { count: page.count - rows.length })}
                  </div>
                )}
              </div>
            )
          })}
        </div>
      )}
      {state.truncated && <div className="pmr-search-more">{tt('search.truncated', { count: state.total })}</div>}
    </div>
  )
}

function SelectionCard({ tt, selection, result, onTranslate, onCopy, onClose }) {
  return (
    <div className="pmr-selection">
      <div className="pmr-selection-head">
        <Icon name="quote" size={13} />
        <span>{tt('selection.title')}</span>
        <button
          type="button"
          className="pmr-iconbtn"
          style={{ width: 22, height: 22, marginLeft: 'auto' }}
          onClick={onClose}
          aria-label={tt('common.cancel')}
        >
          <Icon name="close" size={13} />
        </button>
      </div>
      <div className="pmr-selection-src">{selection}</div>
      {result?.status === 'loading' && (
        <div className="pmr-selection-tr" style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
          <span className="pmr-spinner" />
          {tt('selection.translating')}
        </div>
      )}
      {result?.status === 'done' && (
        <div className="pmr-selection-tr">{result.text}</div>
      )}
      {result?.status === 'error' && (
        <div className="pmr-selection-tr pmr-seg-err">{result.error || tt('selection.failed')}</div>
      )}
      <div className="pmr-selection-actions">
        {result?.status === 'done' && (
          <button type="button" className="pmr-btn pmr-btn-ghost" onClick={() => onCopy(result.text)}>
            <Icon name="copy" size={12} />
            {tt('action.copy')}
          </button>
        )}
        {result?.status !== 'done' && (
          <button
            type="button"
            className="pmr-btn pmr-btn-primary"
            onClick={onTranslate}
            disabled={result?.status === 'loading'}
          >
            {result?.status === 'loading' ? <span className="pmr-spinner" /> : <Icon name="languages" size={13} />}
            {tt('action.translateSelection')}
          </button>
        )}
        {result?.status === 'error' && (
          <button type="button" className="pmr-btn pmr-btn-ghost" onClick={onTranslate}>
            {tt('action.retry')}
          </button>
        )}
      </div>
    </div>
  )
}

const THUMBNAIL_CACHE = new Map()

function rememberThumbnail(key, url) {
  if (THUMBNAIL_CACHE.size >= 320) {
    const oldest = THUMBNAIL_CACHE.keys().next().value
    if (oldest !== undefined) THUMBNAIL_CACHE.delete(oldest)
  }
  THUMBNAIL_CACHE.set(key, url)
}

function PageThumbnail({ pdf, pageNumber, label, active, width, cacheKey, onClick }) {
  const holderRef = useRef(null)
  const canvasRef = useRef(null)
  const [src, setSrc] = useState(() => THUMBNAIL_CACHE.get(cacheKey) ?? null)
  const [visible, setVisible] = useState(false)
  const [failed, setFailed] = useState(false)

  useEffect(() => {
    setSrc(THUMBNAIL_CACHE.get(cacheKey) ?? null)
    setFailed(false)
    setVisible(false)
  }, [cacheKey])

  useEffect(() => {
    const element = holderRef.current
    if (element === null || typeof IntersectionObserver !== 'function') {
      setVisible(true)
      return undefined
    }
    const root = element.closest('.pmr-rail-scroll')
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((entry) => entry.isIntersecting)) {
          setVisible(true)
          observer.disconnect()
        }
      },
      { root, rootMargin: '260px' },
    )
    observer.observe(element)
    return () => observer.disconnect()
  }, [])

  useEffect(() => {
    if (src !== null || !visible) return undefined
    let cancelled = false
    const controller = new AbortController()
    ;(async () => {
      try {
        const page = await pdf.getPage(pageNumber)
        const canvas = canvasRef.current
        if (canvas === null) return
        await renderThumbnail(page, canvas, width, controller.signal)
        if (cancelled) return
        const url = canvas.toDataURL('image/jpeg', 0.82)
        rememberThumbnail(cacheKey, url)
        setSrc(url)
      } catch (error) {
        if (!cancelled && !isAbort(error)) setFailed(true)
      }
    })()
    return () => {
      cancelled = true
      controller.abort()
    }
  }, [cacheKey, pageNumber, pdf, src, visible, width])

  return (
    <button
      ref={holderRef}
      type="button"
      className={`pmr-thumb ${active ? 'is-active' : ''}`}
      onClick={onClick}
      aria-label={label}
    >
      <span className="pmr-thumb-page">
        {src !== null ? (
          <img className="pmr-thumb-img" src={src} alt="" />
        ) : (
          <canvas ref={canvasRef} className="pmr-thumb-canvas" aria-hidden="true" />
        )}
        {src === null && failed && <span className="pmr-thumb-failed">!</span>}
        {src === null && !failed && (
          <span className="pmr-thumb-loading">
            <span className="pmr-spinner" />
          </span>
        )}
      </span>
      <span>{label}</span>
    </button>
  )
}

function renderBoldParts(parts) {
  return parts.map((part, index) =>
    part.bold ? <strong key={index}>{part.text}</strong> : part.text,
  )
}

function TranslationBlock({ tt, translation, status, error, onRetry, className }) {
  if (error) {
    return (
      <div className="pmr-seg-err">
        <span>{error}</span>
        {onRetry !== undefined && (
          <button
            type="button"
            className="pmr-seg-retry"
            onClick={(event) => {
              event.stopPropagation()
              onRetry()
            }}
          >
            {tt('action.retry')}
          </button>
        )}
      </div>
    )
  }
  if (translation?.text) {
    return (
      <div className={className}>
        {translation.parts === undefined ? translation.text : renderBoldParts(translation.parts)}
      </div>
    )
  }
  if (status === 'loading') {
    return (
      <>
        <div className="pmr-seg-skeleton" />
        <div className="pmr-seg-skeleton short" />
      </>
    )
  }
  // A page-level failure already has a banner at the top of the column; do not
  // repeat it under every title, author row and paragraph.
  if (status === 'error') return null
  return <div className={`${className} is-placeholder`}>{tt('panel.waiting')}</div>
}

/** Author line for exports: keep the original affiliation and add its translation. */
function exportAuthorLine(author, pageTranslation) {
  const translated = author.affiliationId
    ? pageTranslation?.[author.affiliationId]?.text
    : undefined
  const showTranslation =
    typeof translated === 'string' &&
    translated.trim() !== '' &&
    translated !== author.affiliation
  const affiliation = showTranslation
    ? `${author.affiliation} / ${translated}`
    : author.affiliation
  return [
    `${author.name}${author.marks ? ` ${author.marks}` : ''}`,
    affiliation,
    author.email,
  ]
    .filter(Boolean)
    .join(' · ')
}

function CopyButton({ tt, text, label, onCopy, className = 'pmr-block-copy' }) {
  if (onCopy === undefined || text === undefined || text === '') return null
  return (
    <button
      type="button"
      className={className}
      title={label ?? tt('action.copy')}
      aria-label={label ?? tt('action.copy')}
      onClick={(event) => {
        event.stopPropagation()
        onCopy(text)
      }}
    >
      <Icon name="copy" size={11} />
    </button>
  )
}

function BlockShell({
  active,
  onClick,
  className,
  children,
  onCopy,
  copyText,
  copyLabel,
  tt,
}) {
  return (
    <div
      className={`${className} ${active ? 'is-active' : ''}`}
      onClick={(event) => {
        // Dragging to select text should not also toggle the paragraph focus.
        if ((window.getSelection()?.toString().trim() ?? '') !== '') return
        onClick(event)
      }}
      role="button"
      tabIndex={0}
      onKeyDown={(event) => {
        if (event.key === 'Enter' || event.key === ' ') {
          event.preventDefault()
          onClick()
        }
      }}
    >
      <CopyButton tt={tt} text={copyText} label={copyLabel} onCopy={onCopy} />
      {children}
    </div>
  )
}

function ModelControls({ tt, catalog, value, onChange, disabled = false, fallback }) {
  const models = Array.isArray(catalog.models) ? catalog.models : []
  const selectionId = (provider, model) =>
    `${encodeURIComponent(provider)}|${encodeURIComponent(model)}`
  const selectedKey = value === null ? '' : selectionId(value.provider, value.model)
  const lookup =
    value ??
    (fallback?.provider && fallback?.model
      ? { provider: fallback.provider, model: fallback.model }
      : undefined)
  const current = models.find(
    (entry) => entry.provider === lookup?.provider && entry.id === lookup?.model,
  )
  const providers = Array.isArray(catalog.providers) ? catalog.providers : []
  const groups = new Map()
  for (const entry of models) {
    if (!groups.has(entry.provider)) groups.set(entry.provider, [])
    groups.get(entry.provider).push(entry)
  }
  const providerName = (id) => providers.find((entry) => entry.id === id)?.name ?? id
  const efforts = Array.isArray(current?.reasoning?.efforts)
    ? current.reasoning.efforts
    : []
  return (
    <div className="pmr-modelbar">
      <label className="pmr-model-field">
        <span>{tt('model.label')}</span>
        <select
          className="pmr-model-select"
          value={selectedKey}
          disabled={disabled || catalog.status === 'loading'}
          aria-label={tt('model.label')}
          title={catalog.status === 'error' ? catalog.error : tt('model.hint')}
          onChange={(event) => {
            const nextKey = event.target.value
            if (nextKey === '') {
              onChange(null)
              return
            }
            const [provider, model] = nextKey
              .split('|')
              .map((part) => decodeURIComponent(part))
            onChange({ provider, model })
          }}
        >
          <option value="">{tt('model.default')}</option>
          {[...groups.entries()].map(([provider, entries]) => (
            <optgroup key={provider} label={providerName(provider)}>
              {entries.map((entry) => (
                <option
                  key={`${entry.provider}:${entry.id}`}
                  value={selectionId(entry.provider, entry.id)}
                >
                  {entry.name || entry.id}
                </option>
              ))}
            </optgroup>
          ))}
          {value !== null && current === undefined && (
            <option value={selectedKey}>{`${value.provider}/${value.model}`}</option>
          )}
        </select>
      </label>
      {efforts.length > 0 && (
        <label className="pmr-model-field is-reasoning">
          <span>{tt('model.reasoning')}</span>
          <select
            className="pmr-model-select"
            value={value?.reasoningEffort ?? ''}
            disabled={disabled}
            aria-label={tt('model.reasoning')}
            onChange={(event) => {
              const provider = value?.provider ?? fallback?.provider
              const model = value?.model ?? fallback?.model
              if (!provider || !model) return
              const effort = event.target.value
              onChange({
                provider,
                model,
                ...(effort === '' ? {} : { reasoningEffort: effort }),
              })
            }}
          >
            <option value="">{tt('model.reasoningDefault')}</option>
            {efforts.map((effort) => (
              <option key={effort.id} value={effort.id}>
                {effort.name || effort.id}
              </option>
            ))}
          </select>
        </label>
      )}
      {catalog.status === 'loading' && (
        <span className="pmr-model-state">{tt('model.loading')}</span>
      )}
    </div>
  )
}

function TitleBlock({
  tt,
  block,
  translation,
  status,
  mode,
  active,
  error,
  onRetry,
  onClick,
  onCopy,
}) {
  const copyValue = mode === 'source' ? block.text : translation?.text || block.text
  return (
    <BlockShell
      className="pmr-title-block"
      active={active}
      onClick={onClick}
      tt={tt}
      onCopy={onCopy}
      copyText={copyValue}
      copyLabel={
        mode !== 'source' && translation?.text
          ? tt('action.copyTranslation')
          : tt('action.copySource')
      }
    >
      {mode !== 'translation' && <div className="pmr-title-src">{block.text}</div>}
      {mode !== 'source' && (
        <TranslationBlock
          tt={tt}
          translation={translation}
          status={status}
          error={error}
          onRetry={onRetry}
          className="pmr-title-tr"
        />
      )}
    </BlockShell>
  )
}

function AuthorBlock({ tt, block, mode, active, onClick, pageTranslation, onCopy }) {
  const copyValue = block.authors
    .map((author) =>
      [
        `${author.name}${author.marks ? ` ${author.marks}` : ''}`,
        author.affiliation,
        author.email,
      ]
        .filter(Boolean)
        .join(' · '),
    )
    .join('\n')
  return (
    <BlockShell
      className="pmr-author-block"
      active={active}
      onClick={onClick}
      tt={tt}
      onCopy={onCopy}
      copyText={copyValue}
      copyLabel={tt('action.copyAuthors')}
    >
      <div className="pmr-article-head">
        <span className="pmr-article-label">{tt('reading.authors')}</span>
        <span className="pmr-article-orig">
          {tt('reading.authorCount', { count: block.authors.length })}
        </span>
      </div>
      <div className="pmr-author-grid">
        {block.authors.map((author, index) => {
          const translated = author.affiliationId
            ? pageTranslation[author.affiliationId]?.text
            : undefined
          const affiliation =
            mode === 'translation' && translated ? translated : author.affiliation
          return (
            <div className="pmr-author" key={`${author.name}-${index}`}>
              <div className="pmr-author-name">
                {author.name}
                {author.marks !== '' && <sup className="pmr-author-marks">{author.marks}</sup>}
              </div>
              {(affiliation !== '' || author.email !== '') && (
                <div className="pmr-author-meta">
                  {affiliation !== '' && (
                    <span
                      className="pmr-author-aff"
                      title={
                        mode === 'bilingual' && translated && translated !== affiliation
                          ? translated
                          : undefined
                      }
                    >
                      {affiliation}
                    </span>
                  )}
                  {author.email !== '' && (
                    <a
                      className="pmr-author-email"
                      href={`mailto:${author.email}`}
                      onClick={(event) => event.stopPropagation()}
                    >
                      {author.email}
                    </a>
                  )}
                </div>
              )}
            </div>
          )
        })}
      </div>
    </BlockShell>
  )
}

function AbstractBlock({
  tt,
  block,
  translation,
  status,
  mode,
  active,
  error,
  onRetry,
  onClick,
  onCopy,
}) {
  const label = tt('reading.abstract')
  const copyValue = mode === 'source' ? block.text : translation?.text || block.text
  return (
    <BlockShell
      className={`pmr-article-block pmr-abstract ${
        block.partIndex > 0 ? 'is-continuation' : ''
      }`}
      active={active}
      onClick={onClick}
      tt={tt}
      onCopy={onCopy}
      copyText={copyValue}
      copyLabel={
        mode !== 'source' && translation?.text
          ? tt('action.copyTranslation')
          : tt('action.copySource')
      }
    >
      {block.showLabel !== false && (
        <div className="pmr-article-head">
          <span className="pmr-article-label">{label}</span>
          {block.heading !== '' && block.heading.toLowerCase() !== label.toLowerCase() && (
            <span className="pmr-article-orig">{block.heading}</span>
          )}
        </div>
      )}
      {mode !== 'translation' && <div className="pmr-abstract-src">{block.text}</div>}
      {mode !== 'source' && (
        <TranslationBlock
          tt={tt}
          translation={translation}
          status={status}
          error={error}
          onRetry={onRetry}
          className="pmr-abstract-tr"
        />
      )}
    </BlockShell>
  )
}

function KeywordsBlock({
  tt,
  block,
  translation,
  status,
  mode,
  active,
  error,
  onRetry,
  onClick,
  onCopy,
}) {
  const label = tt('reading.keywords')
  const copyValue = mode === 'source' ? block.text : translation?.text || block.text
  return (
    <BlockShell
      className="pmr-article-block pmr-keywords"
      active={active}
      onClick={onClick}
      tt={tt}
      onCopy={onCopy}
      copyText={copyValue}
      copyLabel={
        mode !== 'source' && translation?.text
          ? tt('action.copyTranslation')
          : tt('action.copySource')
      }
    >
      <div className="pmr-article-head">
        <span className="pmr-article-label">{label}</span>
        {block.heading !== '' && block.heading.toLowerCase() !== label.toLowerCase() && (
          <span className="pmr-article-orig">{block.heading}</span>
        )}
      </div>
      {mode !== 'translation' && <div className="pmr-keywords-src">{block.text}</div>}
      {mode !== 'source' && (
        <TranslationBlock
          tt={tt}
          translation={translation}
          status={status}
          error={error}
          onRetry={onRetry}
          className="pmr-keywords-tr"
        />
      )}
    </BlockShell>
  )
}

function SegmentCard({
  tt,
  block,
  translation,
  status,
  mode,
  active,
  error,
  onRetry,
  onClick,
  onCopy,
}) {
  const paragraph = block.paragraph
  const copyValue =
    mode === 'source' ? paragraph.text : translation?.text || paragraph.text
  return (
    <BlockShell
      className={`pmr-seg-card ${block.role === 'heading' ? 'is-heading' : ''}`}
      active={active}
      onClick={onClick}
      tt={tt}
      onCopy={onCopy}
      copyText={copyValue}
      copyLabel={
        mode !== 'source' && translation?.text
          ? tt('action.copyTranslation')
          : tt('action.copySource')
      }
    >
      {mode !== 'translation' && (
        <div className="pmr-seg-src">
          {paragraph.emphasizedText === undefined
            ? paragraph.text
            : renderBoldParts(
              readBoldText(paragraph.emphasizedText).map((part) => ({
                ...part,
                text: restorePlaceholders(part.text, paragraph.placeholders),
              })),
            )}
        </div>
      )}
      {mode !== 'source' && (
        <TranslationBlock
          tt={tt}
          translation={translation}
          status={status}
          error={error}
          onRetry={onRetry}
          className="pmr-seg-tr"
        />
      )}
    </BlockShell>
  )
}

/** Actual viewport visibility plus the preload margin around it. */
function useViewportPresence(ref, enabled = true) {
  const [presence, setPresence] = useState(() => ({
    near: typeof IntersectionObserver !== 'function',
    visible: typeof IntersectionObserver !== 'function',
  }))
  useEffect(() => {
    const element = ref.current
    if (enabled !== true || element === null || element === undefined) {
      setPresence((previous) =>
        previous.near === false && previous.visible === false
          ? previous
          : { near: false, visible: false },
      )
      return undefined
    }
    if (typeof IntersectionObserver !== 'function') {
      setPresence((previous) =>
        previous.near === true && previous.visible === true
          ? previous
          : { near: true, visible: true },
      )
      return undefined
    }
    let near = false
    let visible = false
    const publish = () => {
      setPresence((previous) =>
        previous.near === near && previous.visible === visible
          ? previous
          : { near, visible },
      )
    }
    const actualObserver = new IntersectionObserver((entries) => {
      visible = entries.some((entry) => entry.isIntersecting)
      publish()
    })
    const nearObserver = new IntersectionObserver(
      (entries) => {
        near = entries.some((entry) => entry.isIntersecting)
        publish()
      },
      { rootMargin: '240px 0px' },
    )
    actualObserver.observe(element)
    nearObserver.observe(element)
    return () => {
      actualObserver.disconnect()
      nearObserver.disconnect()
    }
  }, [enabled, ref])
  return presence
}

/**
 * Preview one equation or figure in the right rail (M1.2/M1.3).
 *
 * A matching main-canvas frame is copied directly with `drawImage` (no PDF.js
 * render, no PNG encoding). When that source has fewer pixels than the card
 * needs, it is shown immediately and a queued independent render upgrades it.
 * Stale sources are rejected by document session, page and model revision.
 */
function useRegionPreview({
  pdf,
  pageIndex,
  documentId,
  sessionId,
  revision,
  pageWidth,
  pageHeight,
  previewCache,
  previewTasks,
  cacheKey,
  cropBbox,
  displayWidth,
  canvasRef,
  sourceCanvasRef,
  sourceToken,
  visible,
  onReady,
  onUpgrade,
  onError,
}) {
  const [image, setImage] = useState({ status: 'loading' })
  const lastKeyRef = useRef(null)
  const dpr = Math.min(window.devicePixelRatio || 1, 2.5)
  const metrics = useMemo(
    () =>
      previewMetrics(cropBbox, displayWidth, {
        devicePixelRatio: dpr,
        maxPixels: 3200000,
        maxScale: 5,
      }),
    [cropBbox, displayWidth, dpr],
  )
  const readyRef = useRef(onReady)
  readyRef.current = onReady
  const upgradeRef = useRef(onUpgrade)
  upgradeRef.current = onUpgrade
  const errorRef = useRef(onError)
  errorRef.current = onError
  const expected = useMemo(
    () => ({ documentId, sessionId, pageIndex, revision, pageWidth, pageHeight }),
    [documentId, sessionId, pageIndex, revision, pageWidth, pageHeight],
  )

  useEffect(() => {
    if (visible !== true || previewCache === null || previewTasks === null) return undefined
    if (lastKeyRef.current !== cacheKey) {
      lastKeyRef.current = cacheKey
      setImage({ status: 'loading' })
    }
    const controller = new AbortController()
    const perfEpoch = perfSessionId()
    let disposed = false
    let timer = null
    const target = canvasRef.current

    const cached = previewCache.get(cacheKey)
    if (
      cached !== undefined &&
      cached.sessionId === sessionId &&
      cached.pageIndex === pageIndex &&
      cached.revision === revision &&
      cached.canvas !== undefined
    ) {
      if (drawPreparedImage(target, cached.canvas, cached.pixelWidth, cached.pixelHeight)) {
        setImage({
          status: 'ready',
          canvas: cached.canvas,
          width: cached.width,
          height: cached.height,
          pixelWidth: cached.pixelWidth,
          pixelHeight: cached.pixelHeight,
          sourceKind: 'cache',
        })
        recordPerfCountFor(perfEpoch, 'preview:cache', 1)
        readyRef.current?.('cache')
        return () => {
          disposed = true
          controller.abort()
        }
      }
    }

    const drawn = drawRegionFromSource({
      canvas: target,
      sourceCanvas: sourceCanvasRef.current,
      expected,
      bbox: cropBbox,
      pageWidth,
      pageHeight,
      metrics,
    })
    if (drawn.ok) {
      setImage({
        status: 'ready',
        width: drawn.width,
        height: drawn.height,
        pixelWidth: drawn.pixelWidth,
        pixelHeight: drawn.pixelHeight,
        sourceKind: 'reuse',
      })
      recordPerfCountFor(perfEpoch, 'preview:reuse', 1)
      readyRef.current?.('reuse')
      if (drawn.sufficient) {
        return () => {
          disposed = true
          controller.abort()
        }
      }
      previewTasks
        .subscribe(
          cacheKey,
          async ({ signal }) => {
            const page = await pdf.getPage(pageIndex + 1)
            const result = await renderEquationCropCanvas(
              page,
              cropBbox,
              {
                displayWidth,
                devicePixelRatio: dpr,
                maxPixels: 3200000,
                maxScale: 5,
                purpose: 'preview-hd',
              },
              signal,
            )
            recordPerfCountFor(perfEpoch, 'preview:hd', 1)
            return result
          },
          controller.signal,
          1,
        )
        .then((result) => {
          if (disposed || controller.signal.aborted) return
          previewCache.set(cacheKey, {
            canvas: result.canvas,
            bytes: result.pixelWidth * result.pixelHeight * 4,
            sessionId,
            documentId,
            pageIndex,
            revision,
            pixelWidth: result.pixelWidth,
            pixelHeight: result.pixelHeight,
            width: result.width,
            height: result.height,
          })
          recordPerfGaugeFor(perfEpoch, 'previewCacheBytes', previewCache.stats().bytes)
          if (
            drawPreparedImage(
              canvasRef.current,
              result.canvas,
              result.pixelWidth,
              result.pixelHeight,
            )
          ) {
            setImage({
              status: 'ready',
              width: result.width,
              height: result.height,
              pixelWidth: result.pixelWidth,
              pixelHeight: result.pixelHeight,
              sourceKind: 'hd',
            })
            upgradeRef.current?.('hd')
          }
        })
        .catch((error) => {
          // The reused preview is already readable; a failed HD upgrade keeps it.
          if (disposed || controller.signal.aborted || isAbort(error) || isAbortError(error)) {
            return
          }
          setImage((previous) => (previous.status === 'ready' ? previous : { status: 'error' }))
        })
      return () => {
        disposed = true
        controller.abort()
      }
    }

    // No matching main-canvas pixels yet (or they are inaccessible). Wait for
    // the next render signal, then fall back to the independent crop so a card
    // can never wait forever.
    recordPerfCountFor(perfEpoch, 'preview:wait', 1)
    const runFallback = () => {
      if (disposed || controller.signal.aborted) return
      previewTasks
        .subscribe(
          cacheKey,
          async ({ signal }) => {
            const page = await pdf.getPage(pageIndex + 1)
            const result = await renderEquationCropCanvas(
              page,
              cropBbox,
              {
                displayWidth,
                devicePixelRatio: dpr,
                maxPixels: 3200000,
                maxScale: 5,
                purpose: 'preview-hd',
              },
              signal,
            )
            recordPerfCountFor(perfEpoch, 'preview:fallback', 1)
            return result
          },
          controller.signal,
          1,
        )
        .then((result) => {
          if (disposed || controller.signal.aborted) return
          previewCache.set(cacheKey, {
            canvas: result.canvas,
            bytes: result.pixelWidth * result.pixelHeight * 4,
            sessionId,
            documentId,
            pageIndex,
            revision,
            pixelWidth: result.pixelWidth,
            pixelHeight: result.pixelHeight,
            width: result.width,
            height: result.height,
          })
          recordPerfGaugeFor(perfEpoch, 'previewCacheBytes', previewCache.stats().bytes)
          if (
            drawPreparedImage(
              canvasRef.current,
              result.canvas,
              result.pixelWidth,
              result.pixelHeight,
            )
          ) {
            setImage({
              status: 'ready',
              width: result.width,
              height: result.height,
              pixelWidth: result.pixelWidth,
              pixelHeight: result.pixelHeight,
              sourceKind: 'fallback',
            })
            readyRef.current?.('fallback')
          }
        })
        .catch((error) => {
          if (disposed || controller.signal.aborted || isAbort(error) || isAbortError(error)) {
            return
          }
          setImage({ status: 'error' })
          errorRef.current?.()
        })
    }
    timer = window.setTimeout(runFallback, 600)
    return () => {
      disposed = true
      if (timer !== null) window.clearTimeout(timer)
      controller.abort()
    }
  }, [
    cacheKey,
    canvasRef,
    cropBbox,
    displayWidth,
    documentId,
    dpr,
    expected,
    metrics,
    pageHeight,
    pageIndex,
    pageWidth,
    pdf,
    previewCache,
    previewTasks,
    revision,
    sessionId,
    sourceCanvasRef,
    sourceToken,
    visible,
  ])

  return image
}

function clampNumber(value, min, max) {
  return Math.min(max, Math.max(min, value))
}

function useElementSize(ref) {
  const [size, setSize] = useState({ width: 0, height: 0 })
  useEffect(() => {
    const element = ref.current
    if (element === null) return undefined
    const update = () => {
      const rect = element.getBoundingClientRect()
      setSize((previous) => {
        const next = { width: Math.round(rect.width), height: Math.round(rect.height) }
        return previous.width === next.width && previous.height === next.height ? previous : next
      })
    }
    update()
    if (typeof ResizeObserver !== 'function') {
      window.addEventListener('resize', update)
      return () => window.removeEventListener('resize', update)
    }
    const observer = new ResizeObserver(update)
    observer.observe(element)
    return () => observer.disconnect()
  }, [ref])
  return size
}

/**
 * Full-window region viewer shared by equations and figures.
 *
 * It renders a fresh crop at a resolution derived from the on-screen size, so
 * zooming never has to stretch the sidebar thumbnail. Rotation is local to the
 * viewer and never touches the page's reading direction.
 */
function RegionViewer({
  tt,
  pdf,
  pageIndex,
  bbox,
  label,
  caption,
  previewImage,
  saveName,
  onNotify,
  onClose,
}) {
  const stageRef = useRef(null)
  const viewerCanvasRef = useRef(null)
  const closeRef = useRef(null)
  const dragRef = useRef(null)
  const lastRenderKeyRef = useRef('')
  const closeHandlerRef = useRef(onClose)
  closeHandlerRef.current = onClose
  const [rotation, setRotation] = useState(0)
  const [mode, setMode] = useState('contain')
  const [zoom, setZoom] = useState(1)
  const [pan, setPan] = useState({ x: 0, y: 0 })
  const [panning, setPanning] = useState(false)
  const [image, setImage] = useState(
    previewImage?.canvas !== undefined
      ? { status: 'preview', ...previewImage }
      : { status: 'loading' },
  )
  const stage = useElementSize(stageRef)
  const quarterTurn = rotation % 180 !== 0
  const naturalWidth = Math.max(1, quarterTurn ? bbox[3] - bbox[1] : bbox[2] - bbox[0])
  const naturalHeight = Math.max(1, quarterTurn ? bbox[2] - bbox[0] : bbox[3] - bbox[1])
  const availableWidth = Math.max(120, stage.width - 36)
  const availableHeight = Math.max(120, stage.height - 36)
  const containScale = Math.min(
    availableWidth / naturalWidth,
    availableHeight / naturalHeight,
  )
  const fitWidth = mode === 'width' ? availableWidth : naturalWidth * containScale
  const fitHeight =
    mode === 'width'
      ? (availableWidth * naturalHeight) / naturalWidth
      : naturalHeight * containScale
  const displayWidth = Math.max(32, fitWidth * zoom)
  const displayHeight = Math.max(32, fitHeight * zoom)
  const maxPanX = Math.max(0, (displayWidth - availableWidth) / 2) + 48
  const maxPanY = Math.max(0, (displayHeight - availableHeight) / 2) + 48
  const offsetX = clampNumber(pan.x, -maxPanX, maxPanX)
  const offsetY = clampNumber(pan.y, -maxPanY, maxPanY)
  const quality = zoom <= 1.5 ? 2 : zoom <= 3 ? 3 : 4
  const renderWidth = Math.max(240, Math.min(4096, Math.round(fitWidth * quality)))
  const renderKey = `${pageIndex}:${bbox.join(',')}:${rotation}:${renderWidth}`

  useEffect(() => {
    const canvas = viewerCanvasRef.current
    if (canvas === null || image.canvas === undefined) return
    drawPreparedImage(
      canvas,
      image.canvas,
      image.pixelWidth ?? image.canvas.width,
      image.pixelHeight ?? image.canvas.height,
    )
  }, [image])

  useEffect(() => {
    if (stage.width === 0 || fitWidth <= 0) return undefined
    if (lastRenderKeyRef.current === renderKey) return undefined
    lastRenderKeyRef.current = renderKey
    let cancelled = false
    const controller = new AbortController()
    const timer = window.setTimeout(() => {
      pdf
        .getPage(pageIndex + 1)
        .then((page) =>
          renderEquationCropCanvas(
            page,
            bbox,
            {
              rotation,
              displayWidth: renderWidth,
              devicePixelRatio: Math.min(window.devicePixelRatio || 1, 2),
              maxPixels: 16000000,
              maxScale: 10,
            },
            controller.signal,
          ),
        )
        .then((result) => {
          if (!cancelled) setImage({ status: 'ready', ...result })
        })
        .catch((error) => {
          if (!cancelled && !isAbort(error) && !isAbortError(error)) {
            setImage((previous) =>
              previous.status === 'ready' || previous.status === 'preview'
                ? previous
                : { status: 'error' },
            )
          }
        })
    }, 80)
    return () => {
      cancelled = true
      controller.abort()
      window.clearTimeout(timer)
      if (lastRenderKeyRef.current === renderKey) lastRenderKeyRef.current = ''
    }
  }, [bbox, fitWidth, pageIndex, pdf, renderKey, renderWidth, rotation, stage.width])

  const rotateBy = useCallback((delta) => {
    setRotation((value) => ((value + delta) % 360 + 360) % 360)
    setPan({ x: 0, y: 0 })
    setZoom(1)
    // The existing crop belongs to the old orientation; a preview would be
    // stretched into the new aspect ratio, so wait for the rotated render.
    setImage({ status: 'loading' })
  }, [])

  const resetView = useCallback(() => {
    setRotation(0)
    setMode('contain')
    setZoom(1)
    setPan({ x: 0, y: 0 })
    if (rotation !== 0) setImage({ status: 'loading' })
  }, [rotation])
  const resetViewRef = useRef(resetView)
  resetViewRef.current = resetView

  useEffect(() => {
    const previousFocus = document.activeElement
    const previousOverflow = document.body.style.overflow
    document.body.style.overflow = 'hidden'
    closeRef.current?.focus?.()
    const onKeyDown = (event) => {
      // Native controls own their keys. The reader already ignores editable
      // targets, so allow select arrows and type-ahead to reach the control.
      if (event.key !== 'Escape' && isEditableTarget(event.target)) return
      // The viewer owns the keyboard while it is open; otherwise the reader's
      // page-turn shortcuts would fire underneath it.
      event.stopPropagation()
      if (event.key === 'Escape') {
        event.preventDefault()
        closeHandlerRef.current()
        return
      }
      if (event.key === '+' || event.key === '=') {
        event.preventDefault()
        setZoom((value) => clampNumber(value * 1.2, 0.4, 6))
        return
      }
      if (event.key === '-') {
        event.preventDefault()
        setZoom((value) => clampNumber(value / 1.2, 0.4, 6))
        return
      }
      if (event.key === '0') {
        event.preventDefault()
        resetViewRef.current()
        return
      }
      if (event.key === 'r' || event.key === 'R') {
        event.preventDefault()
        rotateBy(event.shiftKey ? -90 : 90)
        return
      }
      const step = event.shiftKey ? 60 : 24
      if (event.key === 'ArrowLeft') {
        event.preventDefault()
        setPan((value) => ({ ...value, x: value.x + step }))
      } else if (event.key === 'ArrowRight') {
        event.preventDefault()
        setPan((value) => ({ ...value, x: value.x - step }))
      } else if (event.key === 'ArrowUp') {
        event.preventDefault()
        setPan((value) => ({ ...value, y: value.y + step }))
      } else if (event.key === 'ArrowDown') {
        event.preventDefault()
        setPan((value) => ({ ...value, y: value.y - step }))
      }
    }
    window.addEventListener('keydown', onKeyDown, true)
    return () => {
      window.removeEventListener('keydown', onKeyDown, true)
      document.body.style.overflow = previousOverflow
      if (previousFocus instanceof HTMLElement) previousFocus.focus?.()
    }
  }, [rotateBy])

  useEffect(() => {
    const element = stageRef.current
    if (element === null) return undefined
    const onWheel = (event) => {
      event.preventDefault()
      const factor = Math.exp(-event.deltaY * 0.0015)
      setZoom((value) => clampNumber(value * factor, 0.4, 6))
    }
    element.addEventListener('wheel', onWheel, { passive: false })
    return () => element.removeEventListener('wheel', onWheel)
  }, [])

  const onPointerDown = (event) => {
    if (event.button !== 0) return
    event.preventDefault()
    dragRef.current = {
      x: event.clientX,
      y: event.clientY,
      panX: offsetX,
      panY: offsetY,
    }
    setPanning(true)
    event.currentTarget.setPointerCapture?.(event.pointerId)
  }

  const onPointerMove = (event) => {
    const drag = dragRef.current
    if (drag === null) return
    setPan({
      x: drag.panX + (event.clientX - drag.x),
      y: drag.panY + (event.clientY - drag.y),
    })
  }

  const onPointerUp = (event) => {
    dragRef.current = null
    setPanning(false)
    event.currentTarget.releasePointerCapture?.(event.pointerId)
  }

  return (
    <div
      className="pmr-figure-viewer-overlay"
      role="dialog"
      aria-modal="true"
      aria-label={label}
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) onClose()
      }}
    >
      <div className="pmr-viewer-panel">
        <div className="pmr-viewer-head">
          <span className="pmr-viewer-title">{label}</span>
          {typeof caption === 'string' && caption !== '' && (
            <span className="pmr-viewer-caption" title={caption}>
              {caption}
            </span>
          )}
          <div className="pmr-viewer-tools">
            <button
              type="button"
              onClick={() => rotateBy(-90)}
              title={tt('viewer.rotateLeft')}
              aria-label={tt('viewer.rotateLeft')}
            >
              <Icon name="rotateLeft" size={14} />
            </button>
            <button
              type="button"
              onClick={() => rotateBy(90)}
              title={tt('viewer.rotateRight')}
              aria-label={tt('viewer.rotateRight')}
            >
              <Icon name="rotateRight" size={14} />
            </button>
            <button
              type="button"
              onClick={() => setZoom((value) => clampNumber(value / 1.2, 0.4, 6))}
              title={tt('viewer.zoomOut')}
              aria-label={tt('viewer.zoomOut')}
            >
              <Icon name="minus" size={14} />
            </button>
            <button
              type="button"
              className="pmr-viewer-percent"
              onClick={() => setZoom(1)}
              title={tt('viewer.zoomReset')}
            >
              {Math.round(zoom * 100)}%
            </button>
            <button
              type="button"
              onClick={() => setZoom((value) => clampNumber(value * 1.2, 0.4, 6))}
              title={tt('viewer.zoomIn')}
              aria-label={tt('viewer.zoomIn')}
            >
              <Icon name="plus" size={14} />
            </button>
            <button
              type="button"
              className={mode === 'contain' ? 'is-active' : ''}
              onClick={() => {
                setMode('contain')
                setZoom(1)
                setPan({ x: 0, y: 0 })
              }}
              title={tt('viewer.fit')}
            >
              <Icon name="fit" size={14} />
            </button>
            <button
              type="button"
              className={mode === 'width' ? 'is-active' : ''}
              onClick={() => {
                setMode('width')
                setZoom(1)
                setPan({ x: 0, y: 0 })
              }}
              title={tt('viewer.width')}
            >
              <Icon name="columns" size={14} />
            </button>
            <button
              type="button"
              onClick={resetView}
              title={tt('viewer.reset')}
              aria-label={tt('viewer.reset')}
            >
              <Icon name="refresh" size={14} />
            </button>
            {saveName && <ImageExport tt={tt} pdf={pdf} pageIndex={pageIndex}
              bbox={bbox} rotation={rotation} saveName={saveName} onNotify={onNotify} />}
            <button
              ref={closeRef}
              type="button"
              onClick={onClose}
              title={tt('action.close')}
              aria-label={tt('action.close')}
            >
              <Icon name="close" size={14} />
            </button>
          </div>
        </div>
        <div
          className={`pmr-viewer-stage ${panning ? 'is-panning' : ''}`}
          ref={stageRef}
          onPointerDown={onPointerDown}
          onPointerMove={onPointerMove}
          onPointerUp={onPointerUp}
          onPointerCancel={onPointerUp}
          onDoubleClick={() => setZoom((value) => (value > 1.05 ? 1 : 2))}
        >
          {(image.status === 'ready' || image.status === 'preview') && (
            <canvas
              ref={viewerCanvasRef}
              className="pmr-viewer-image"
              role="img"
              aria-label={caption ?? label}
              width={image.pixelWidth ?? undefined}
              height={image.pixelHeight ?? undefined}
              style={{
                width: displayWidth,
                height: displayHeight,
                transform: `translate(-50%, -50%) translate(${offsetX}px, ${offsetY}px)`,
              }}
            />
          )}
          {image.status === 'loading' && (
            <div className="pmr-viewer-loading">
              <span className="pmr-spinner" />
              {tt('viewer.loading')}
            </div>
          )}
          {image.status === 'error' && (
            <div className="pmr-viewer-loading">{tt('viewer.failed')}</div>
          )}
        </div>
        <div className="pmr-viewer-foot">
          <span>{tt('viewer.hint')}</span>
          <span className="pmr-viewer-angle">{rotation}°</span>
        </div>
      </div>
    </div>
  )
}

const REGION_HANDLES = [
  ['nw', 0, 0],
  ['n', 50, 0],
  ['ne', 100, 0],
  ['w', 0, 50],
  ['e', 100, 50],
  ['sw', 0, 100],
  ['s', 50, 100],
  ['se', 100, 100],
]

function regionCursor(handle) {
  if (handle === 'n' || handle === 's') return 'ns-resize'
  if (handle === 'e' || handle === 'w') return 'ew-resize'
  if (handle === 'nw' || handle === 'se') return 'nwse-resize'
  return 'nesw-resize'
}

/**
 * Edit a crop in canonical page points so saving is independent of zoom.
 */
function RegionBoundsEditor({
  tt,
  box,
  scale,
  pageWidth,
  pageHeight,
  kind,
  viewerRef,
  autoScroll,
  onSave,
  onCancel,
}) {
  const [draft, setDraft] = useState(box)
  const dragRef = useRef(null)
  const scaleValue = scale > 0 ? scale : 1

  useEffect(() => {
    setDraft(box)
  }, [box])

  useEffect(() => {
    const onKeyDown = (event) => {
      const cancel = event.key === 'Escape'
      const save = event.key === 'Enter' &&
        !event.target?.closest?.('.pmr-fig-editor-actions button') &&
        !isEditableTarget(event.target)
      if (!save && !cancel) return
      event.preventDefault()
      event.stopPropagation()
      if (cancel) onCancel()
      else onSave(draft)
    }
    window.addEventListener('keydown', onKeyDown, true)
    return () => window.removeEventListener('keydown', onKeyDown, true)
  }, [draft, onCancel, onSave])

  const startDrag = (handle) => (event) => {
    if (event.button !== 0 || dragRef.current !== null) return
    event.preventDefault()
    event.stopPropagation()
    dragRef.current = {
      handle,
      pointerId: event.pointerId,
      startX: event.clientX,
      startY: event.clientY,
      scrollLeft: viewerRef.current?.scrollLeft ?? 0,
      scrollTop: viewerRef.current?.scrollTop ?? 0,
      box: draft,
    }
    event.currentTarget.setPointerCapture(event.pointerId)
  }

  const moveDrag = (event) => {
    const drag = dragRef.current
    if (drag === null || drag.pointerId !== event.pointerId) return
    const viewer = viewerRef.current
    if (viewer !== null) {
      autoScroll(event.clientX, event.clientY)
    }
    const dx = (event.clientX - drag.startX + (viewer?.scrollLeft ?? 0) - drag.scrollLeft) / scaleValue
    const dy = (event.clientY - drag.startY + (viewer?.scrollTop ?? 0) - drag.scrollTop) / scaleValue
    let [x0, y0, x1, y1] = drag.box
    const { handle } = drag
    if (handle === 'move') {
      const moveX = clampNumber(dx, -x0, pageWidth - x1)
      const moveY = clampNumber(dy, -y0, pageHeight - y1)
      setDraft([x0 + moveX, y0 + moveY, x1 + moveX, y1 + moveY])
      return
    }
    const minWidth = Math.min(x1 - x0, kind === 'equation' ? 6 : 8)
    const minHeight = Math.min(y1 - y0, kind === 'equation' ? 4 : 8)
    if (handle.includes('w')) x0 = clampNumber(x0 + dx, 0, x1 - minWidth)
    if (handle.includes('e')) x1 = clampNumber(x1 + dx, x0 + minWidth, pageWidth)
    if (handle.includes('n')) y0 = clampNumber(y0 + dy, 0, y1 - minHeight)
    if (handle.includes('s')) y1 = clampNumber(y1 + dy, y0 + minHeight, pageHeight)
    setDraft([x0, y0, x1, y1])
  }

  const endDrag = (event) => {
    if (dragRef.current?.pointerId === event.pointerId) dragRef.current = null
  }

  return (
    <div className="pmr-fig-editor">
      <div
        className="pmr-fig-editor-box"
        style={{
          left: draft[0] * scaleValue,
          top: draft[1] * scaleValue,
          width: (draft[2] - draft[0]) * scaleValue,
          height: (draft[3] - draft[1]) * scaleValue,
        }}
        onPointerDown={startDrag('move')}
        onPointerMove={moveDrag}
        onLostPointerCapture={endDrag}
      >
        {REGION_HANDLES.map(([name, left, top]) => (
          <div
            key={name}
            className="pmr-fig-editor-handle"
            style={{ left: `${left}%`, top: `${top}%`, cursor: regionCursor(name) }}
            onPointerDown={startDrag(name)}
          />
        ))}
      </div>
      <div className="pmr-fig-editor-actions">
        <span className="pmr-fig-editor-hint">{tt('region.adjustHint')}</span>
        <button
          type="button"
          className="pmr-btn pmr-btn-primary"
          onClick={() => onSave(draft)}
        >
          {tt('figure.save')}
        </button>
        <button type="button" className="pmr-btn pmr-btn-ghost" onClick={onCancel}>
          {tt('figure.cancel')}
        </button>
      </div>
    </div>
  )
}

function EquationBlock({
  tt,
  equation,
  pdf,
  documentName,
  documentId,
  sessionId,
  pageIndex,
  pageWidth,
  pageHeight,
  previewCache,
  previewTasks,
  sourceCanvasRef,
  sourceToken,
  cacheVersion,
  active,
  onLocate,
  onRemove,
  onAdjust,
  onCopy,
  onNotify,
  onPreviewReady,
  onPreviewUpgrade,
  onPreviewError,
  onPresence,
  saveOrdinal = 0,
}) {
  const [zoomOpen, setZoomOpen] = useState(false)
  const [zoomPreview, setZoomPreview] = useState(null)
  const previewCanvasRef = useRef(null)
  const shellRef = useRef(null)
  const presence = useViewportPresence(shellRef)
  const visible = presence.near
  useEffect(() => {
    onPresence?.(equation.id, presence)
  }, [equation.id, onPresence, presence.near, presence.visible])
  const cropBbox = equation.imageBbox ?? equation.bbox
  const bboxWidth = Math.max(1, cropBbox[2] - cropBbox[0])
  const displayWidth = Math.min(760, Math.max(140, bboxWidth * 1.7))
  const dpr = Math.min(window.devicePixelRatio || 1, 2.5)
  const cacheKey = [
    sessionId,
    pageIndex,
    equation.id,
    cropBbox.map((value) => Math.round(value * 10) / 10).join(','),
    Math.round(displayWidth),
    dpr,
    cacheVersion,
  ].join(':')
  const image = useRegionPreview({
    pdf,
    pageIndex,
    documentId,
    sessionId,
    revision: cacheVersion,
    pageWidth,
    pageHeight,
    previewCache,
    previewTasks,
    cacheKey,
    cropBbox,
    displayWidth,
    canvasRef: previewCanvasRef,
    sourceCanvasRef,
    sourceToken,
    visible,
    onReady: (kind) => onPreviewReady(equation.id, kind),
    onUpgrade: (kind) => onPreviewUpgrade(equation.id, kind),
    onError: () => onPreviewError(equation.id),
  })
  const openZoom = () => {
    const source = previewCanvasRef.current
    let copy = null
    if (source !== null && image.status === 'ready' && source.width > 0) {
      const canvas = copyPreviewCanvas(source, source.width, source.height)
      if (canvas !== null) {
        copy = { canvas, pixelWidth: canvas.width, pixelHeight: canvas.height }
      }
    }
    setZoomPreview(copy)
    setZoomOpen(true)
  }
  const closeZoom = () => {
    setZoomOpen(false)
    setZoomPreview((previous) => {
      releasePreviewCanvas(previous?.canvas)
      return null
    })
  }

  const label =
    equation.equationNumber === null || equation.equationNumber === undefined
      ? tt('equation.unnumbered')
      : tt('equation.numbered', { number: equation.equationNumber })
  const saveName = saveFileName({
    documentName,
    pageIndex,
    kind: 'equation',
    ordinal: saveOrdinal,
    number: equation.equationNumber,
  })

  return (
    <section
      ref={shellRef}
      data-pmr-preview-id={equation.id}
      className={`pmr-eq-card ${active ? 'is-active' : ''}`}
      aria-label={label}
    >
      <header className="pmr-eq-head">
        <span className="pmr-eq-label">{label}</span>
        <span className={`pmr-eq-badge ${equation.detectionSource === 'manual' ? 'is-manual' : ''}`}>
          {equation.detectionSource === 'manual' ? tt('equation.manual') : tt('equation.auto')}
        </span>
        <div className="pmr-eq-actions">
          {typeof equation.latex === 'string' && equation.latex !== '' && (
            <button
              type="button"
              onClick={() => onCopy(`$$\n${equation.latex}\n$$`)}
              title={tt('equation.copyLatex')}
              aria-label={tt('equation.copyLatex')}
            >
              <Icon name="copy" size={12} />
            </button>
          )}
          <button
            type="button"
            onClick={() => onLocate(equation)}
            title={tt('equation.locate')}
            aria-label={tt('equation.locate')}
          >
            <Icon name="search" size={12} />
          </button>
          <button
            type="button"
            onClick={() => onAdjust(equation)}
            title={tt('equation.adjust')}
            aria-label={tt('equation.adjust')}
          >
            <Icon name="crop" size={12} />
          </button>
          <button
            type="button"
            onClick={openZoom}
            title={tt('equation.zoom')}
            aria-label={tt('equation.zoom')}
            disabled={image.status !== 'ready'}
          >
            <Icon name="expand" size={12} />
          </button>
          <button
            type="button"
            className="pmr-eq-remove"
            onClick={() => onRemove(equation)}
            title={tt('equation.remove')}
            aria-label={tt('equation.remove')}
          >
            <Icon name="close" size={11} />
          </button>
        </div>
      </header>

      <div
        className="pmr-eq-scroll"
        role="button"
        tabIndex={0}
        onClick={() => onLocate(equation)}
        onKeyDown={(event) => {
          if (event.key === 'Enter' || event.key === ' ') {
            event.preventDefault()
            onLocate(equation)
          }
        }}
      >
        <canvas
          ref={previewCanvasRef}
          className="pmr-eq-image"
          role="img"
          aria-label={equation.text}
          style={{
            display: image.status === 'ready' ? 'block' : 'none',
            width: image.status === 'ready' ? image.width : undefined,
            height: image.status === 'ready' ? image.height : undefined,
          }}
        />
        {image.status === 'error' ? (
          <div className="pmr-eq-fallback">{equation.text}</div>
        ) : image.status === 'loading' ? (
          <div className="pmr-eq-loading">
            <span className="pmr-spinner" />
            {tt('equation.rendering')}
          </div>
        ) : null}
      </div>

      <footer className="pmr-eq-foot">
        <span>{tt('equation.hint')}</span>
      </footer>

      {zoomOpen && (
        <RegionViewer
          tt={tt}
          pdf={pdf}
          pageIndex={pageIndex}
          bbox={equation.bbox}
          label={label}
          caption={equation.text}
          previewImage={zoomPreview}
          saveName={saveName}
          onNotify={onNotify}
          onClose={closeZoom}
        />
      )}
    </section>
  )
}

/**
 * A figure block keeps the artwork and its inner labels together.
 *
 * The labels stay in the page's text layer (so selecting text still works) but
 * are not paragraphs: they belong to this figure, are not translated one by
 * one, and are not mistaken for display equations.
 */
function FigureBlock({
  tt,
  figure,
  pdf,
  documentName,
  documentId,
  sessionId,
  pageIndex,
  pageWidth,
  pageHeight,
  previewCache,
  previewTasks,
  sourceCanvasRef,
  sourceToken,
  cacheVersion,
  active,
  onLocate,
  onRemove,
  onAdjust,
  onRestore,
  onCopy,
  onNotify,
  onPreviewReady,
  onPreviewUpgrade,
  onPreviewError,
  onPresence,
  saveOrdinal = 0,
}) {
  const [zoomOpen, setZoomOpen] = useState(false)
  const [zoomPreview, setZoomPreview] = useState(null)
  const previewCanvasRef = useRef(null)
  const shellRef = useRef(null)
  const presence = useViewportPresence(shellRef)
  const visible = presence.near
  useEffect(() => {
    onPresence?.(figure.id, presence)
  }, [figure.id, onPresence, presence.near, presence.visible])
  const isTable = figure.kind === 'table'
  const cropBbox = figure.bbox
  const bboxWidth = Math.max(1, cropBbox[2] - cropBbox[0])
  const displayWidth = Math.min(isTable ? 960 : 760, Math.max(160, bboxWidth * 1.7))
  const dpr = Math.min(window.devicePixelRatio || 1, 2.5)
  const cacheKey = [
    sessionId,
    pageIndex,
    figure.id,
    cropBbox.map((value) => Math.round(value * 10) / 10).join(','),
    Math.round(displayWidth),
    dpr,
    cacheVersion,
  ].join(':')
  const image = useRegionPreview({
    pdf,
    pageIndex,
    documentId,
    sessionId,
    revision: cacheVersion,
    pageWidth,
    pageHeight,
    previewCache,
    previewTasks,
    cacheKey,
    cropBbox,
    displayWidth,
    canvasRef: previewCanvasRef,
    sourceCanvasRef,
    sourceToken,
    visible,
    onReady: (kind) => onPreviewReady(figure.id, kind),
    onUpgrade: (kind) => onPreviewUpgrade(figure.id, kind),
    onError: () => onPreviewError(figure.id),
  })
  const openZoom = () => {
    const source = previewCanvasRef.current
    let copy = null
    if (source !== null && image.status === 'ready' && source.width > 0) {
      const canvas = copyPreviewCanvas(source, source.width, source.height)
      if (canvas !== null) {
        copy = { canvas, pixelWidth: canvas.width, pixelHeight: canvas.height }
      }
    }
    setZoomPreview(copy)
    setZoomOpen(true)
  }
  const closeZoom = () => {
    setZoomOpen(false)
    setZoomPreview((previous) => {
      releasePreviewCanvas(previous?.canvas)
      return null
    })
  }

  const label = isTable
    ? figure.tableNumber === null || figure.tableNumber === undefined
      ? tt('table.unnumbered')
      : tt('table.numbered', { number: figure.tableNumber })
    : figure.figureNumber === null || figure.figureNumber === undefined
      ? tt('figure.unnumbered')
      : tt('figure.numbered', { number: figure.figureNumber })
  const labels = Array.isArray(figure.labels) ? figure.labels : []
  const labelText = labels.map((line) => line.text).join('\n')
  const saveName = saveFileName({
    documentName,
    pageIndex,
    kind: isTable ? 'table' : 'figure',
    number: isTable ? figure.tableNumber : figure.figureNumber,
    ordinal: saveOrdinal,
  })

  return (
    <section
      ref={shellRef}
      data-pmr-preview-id={figure.id}
      className={`pmr-eq-card pmr-fig-card ${active ? 'is-active' : ''}`}
      aria-label={label}
    >
      <header className="pmr-eq-head">
        <span className="pmr-eq-label">{label}</span>
        <span className="pmr-eq-badge">{isTable ? tt('figure.table') : tt('figure.auto')}</span>
        {figure.detectionSource === 'manual' && (
          <span className="pmr-eq-badge is-manual">{tt('figure.manual')}</span>
        )}
        <div className="pmr-eq-actions">
          {labelText !== '' && (
            <button
              type="button"
              onClick={() => onCopy(labelText)}
              title={tt('figure.copyLabels')}
              aria-label={tt('figure.copyLabels')}
            >
              <Icon name="copy" size={12} />
            </button>
          )}
          <button
            type="button"
            onClick={() => onLocate(figure)}
            title={tt('figure.locate')}
            aria-label={tt('figure.locate')}
          >
            <Icon name="search" size={12} />
          </button>
          <button
            type="button"
            onClick={() => onAdjust(figure)}
            title={tt('figure.adjust')}
            aria-label={tt('figure.adjust')}
          >
            <Icon name="crop" size={12} />
          </button>
          <button
            type="button"
            onClick={openZoom}
            title={tt('figure.zoom')}
            aria-label={tt('figure.zoom')}
          >
            <Icon name="expand" size={12} />
          </button>
          <ImageExport tt={tt} pdf={pdf} pageIndex={pageIndex} bbox={cropBbox}
            saveName={saveName} onNotify={onNotify} />
          <button
            type="button"
            className="pmr-eq-remove"
            onClick={() => onRemove(figure)}
            title={tt(isTable ? 'table.notTable' : 'figure.notFigure')}
            aria-label={tt(isTable ? 'table.notTable' : 'figure.notFigure')}
          >
            <Icon name="close" size={11} />
          </button>
        </div>
      </header>

      <div
        className="pmr-eq-scroll"
        role="button"
        tabIndex={0}
        onClick={() => onLocate(figure)}
        onKeyDown={(event) => {
          if (event.key === 'Enter' || event.key === ' ') {
            event.preventDefault()
            onLocate(figure)
          }
        }}
      >
        <canvas
          ref={previewCanvasRef}
          className="pmr-eq-image"
          role="img"
          aria-label={figure.caption ?? label}
          style={{
            display: image.status === 'ready' ? 'block' : 'none',
            width: image.status === 'ready' ? image.width : undefined,
            height: image.status === 'ready' ? image.height : undefined,
          }}
        />
        {image.status === 'error' ? (
          <div className="pmr-eq-fallback">{tt('figure.renderFailed')}</div>
        ) : image.status === 'loading' ? (
          <div className="pmr-eq-loading">
            <span className="pmr-spinner" />
            {tt('figure.rendering')}
          </div>
        ) : null}
      </div>

      {labels.length > 0 && (
        <details className="pmr-fig-labels">
          <summary>
            {tt(isTable ? 'table.labels' : 'figure.labels', { count: labels.length })}
          </summary>
          <p className="pmr-fig-note">
            {tt(isTable ? 'table.labelsHint' : 'figure.labelsHint')}
          </p>
          <div className="pmr-fig-label-list">
            {labels.map((line, index) => (
              <span key={`${figure.id}-label-${index}`} className="pmr-fig-label">
                {line.text}
              </span>
            ))}
          </div>
        </details>
      )}

      {isTable && <div className="pmr-eq-foot">{tt('figure.tableHint')}</div>}

      {figure.detectionSource === 'manual' && (
        <div className="pmr-eq-reset">
          <button type="button" className="pmr-btn pmr-btn-ghost" onClick={() => onRestore(figure)}>
            <Icon name="refresh" size={11} />
            {tt('equation.restore')}
          </button>
        </div>
      )}

      {zoomOpen && (
        <RegionViewer
          tt={tt}
          pdf={pdf}
          pageIndex={pageIndex}
          bbox={cropBbox}
          label={label}
          caption={figure.caption ?? ''}
          previewImage={zoomPreview}
          saveName={saveName}
          onNotify={onNotify}
          onClose={closeZoom}
        />
      )}
    </section>
  )
}

class ReaderErrorBoundary extends Component {
  constructor(props) {
    super(props)
    this.state = { error: null }
  }

  static getDerivedStateFromError(error) {
    return { error }
  }

  componentDidCatch(error, info) {
    console.error('pdf-math-reader: reader panel crashed', error, info)
  }

  render() {
    if (this.state.error !== null) {
      const message = String(this.state.error?.stack ?? this.state.error?.message ?? this.state.error)
      return (
        <div
          style={{
            minHeight: 420,
            display: 'grid',
            placeItems: 'center',
            padding: 28,
            background: 'var(--dsw-alias-bg-base)',
            color: 'var(--dsw-alias-label-primary)',
          }}
        >
          <div style={{ maxWidth: 620, width: '100%' }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: 8, fontWeight: 650 }}>
              <Icon name="alert" size={18} />
              {translate(this.props.t, 'error.render')}
            </div>
            <pre
              style={{
                marginTop: 12,
                padding: 12,
                maxHeight: 240,
                overflow: 'auto',
                whiteSpace: 'pre-wrap',
                fontSize: 11,
                lineHeight: 1.5,
                borderRadius: 8,
                border: '1px solid var(--dsw-alias-border-l1)',
                background: 'var(--dsw-alias-bg-layer-1)',
              }}
            >
              {message.slice(0, 4000)}
            </pre>
            <div style={{ display: 'flex', gap: 8, marginTop: 12 }}>
              <button
                type="button"
                className="pmr-btn pmr-btn-primary"
                onClick={() => this.setState({ error: null })}
              >
                {translate(this.props.t, 'action.retry')}
              </button>
              <button type="button" className="pmr-btn pmr-btn-ghost" onClick={() => window.location.reload()}>
                {translate(this.props.t, 'action.open')}
              </button>
            </div>
          </div>
        </div>
      )
    }
    return this.props.children
  }
}

function PdfReaderPanel(props) {
  return (
    <>
      <style dangerouslySetInnerHTML={{ __html: CSS }} />
      <ReaderErrorBoundary t={props.t}>
        <PdfReaderPage {...props} />
      </ReaderErrorBoundary>
    </>
  )
}

export function PdfReaderPage({ t }) {
  const tt = useT(t)
  const [settings, setSettings] = useState(loadSettings)
  const [health, setHealth] = useState({ status: 'loading' })
  const translationSelectionKey =
    settings.translationSelection === null
      ? null
      : `${settings.translationSelection.provider}/${settings.translationSelection.model}/${
          settings.translationSelection.reasoningEffort ?? ''
        }`
  const [catalog, setCatalog] = useState({
    status: 'loading',
    providers: [],
    models: [],
    warnings: [],
  })
  const [doc, setDoc] = useState(null)
  const [opening, setOpening] = useState(false)
  const [openError, setOpenError] = useState('')
  const [pageIndex, setPageIndex] = useState(0)
  const [pageDraft, setPageDraft] = useState('1')
  const [pageModel, setPageModel] = useState(null)
  const [pageSize, setPageSize] = useState(null)
  const [pageScale, setPageScale] = useState(1)
  const [renderState, setRenderState] = useState('idle')
  const [renderError, setRenderError] = useState('')
  const [renderNonce, setRenderNonce] = useState(0)
  const [textLayerTick, setTextLayerTick] = useState(0)
  const [viewerWidth, setViewerWidth] = useState(860)
  const [zoomMode, setZoomMode] = useState('fit')
  const [zoom, setZoom] = useState(1.2)
  const [railTab, setRailTab] = useState('outline')
  const [outlineState, setOutlineState] = useState({
    status: 'idle',
    sessionId: 0,
    entries: [],
  })
  const [references, setReferences] = useState({
    status: 'idle',
    heading: '',
    pageIndex: null,
    entries: [],
  })
  const [leftOpen, setLeftOpen] = useState(true)
  const [rightOpen, setRightOpen] = useState(true)
  const [rightTab, setRightTab] = useState('translation')
  const [viewMode, setViewMode] = useState(settings.viewMode)
  const [activeParagraph, setActiveParagraph] = useState(null)
  const [selection, setSelection] = useState('')
  const [selectionResult, setSelectionResult] = useState(null)
  const [translations, setTranslations] = useState({})
  const [pageTranslationState, setPageTranslationState] = useState({})
  const [busyPages, setBusyPages] = useState({})
  const [notes, setNotes] = useState(loadNotes)
  const [noteText, setNoteText] = useState('')
  const [focusRequest, setFocusRequest] = useState(null)
  const [returnTarget, setReturnTarget] = useState(null)
  const [chatMessages, setChatMessages] = useState([])
  const [chatInput, setChatInput] = useState('')
  const [chatScope, setChatScope] = useState('page')
  const [chatBusy, setChatBusy] = useState(false)
  const [chatStatus, setChatStatus] = useState('')
  const [chatError, setChatError] = useState('')
  const [skill, setSkill] = useState(null)
  const [skillsOpen, setSkillsOpen] = useState(false)
  const [skillList, setSkillList] = useState([])
  const [skillsLoading, setSkillsLoading] = useState(false)
  const [skillError, setSkillError] = useState('')
  const [progress, setProgress] = useState(null)
  const [settingsOpen, setSettingsOpen] = useState(false)
  const [exportOpen, setExportOpen] = useState(false)
  const [dragging, setDragging] = useState(false)
  const [resizing, setResizing] = useState(false)
  const [toast, setToast] = useState(null)
  const [equationOverrides, setEquationOverrides] = useState(loadEquationOverrides)
  const [modelRevision, setModelRevision] = useState(0)
  const [activeEquation, setActiveEquation] = useState(null)
  const [equationSelectMode, setEquationSelectMode] = useState(false)
  const [equationRect, setEquationRect] = useState(null)
  const [figureSelectMode, setFigureSelectMode] = useState(false)
  const [figureRect, setFigureRect] = useState(null)
  const [regionEdit, setRegionEdit] = useState(null)
  const [translationErrors, setTranslationErrors] = useState({})
  const [searchQuery, setSearchQuery] = useState('')
  const [searchState, setSearchState] = useState(EMPTY_SEARCH)
  const [searchHighlight, setSearchHighlight] = useState(null)
  const [searchOverlayOpen, setSearchOverlayOpen] = useState(false)
  const [searchFocusRequest, setSearchFocusRequest] = useState(0)
  const narrowLayout = useNarrowLayout()
  const previousNarrowRef = useRef(narrowLayout)

  const fileInputRef = useRef(null)
  const viewerRef = useRef(null)
  const canvasRef = useRef(null)
  const textLayerRef = useRef(null)
  const textLayerTaskRef = useRef(null)
  const docRef = useRef(null)
  // Kept in a ref so a raster snapshot taken after an await can prove the viewer
  // has not moved to another page in the meantime.
  const pageIndexRef = useRef(0)
  pageIndexRef.current = pageIndex
  const pageModelRef = useRef(null)
  pageModelRef.current = pageModel
  // Read-ahead state: at most one pending idle slot and one in-flight prefetch.
  const prefetchRef = useRef({ generation: 0, controller: null, stop: null })
  // Monotonic capture order for rasters, so an older snapshot of the same page
  // cannot replace a newer one after a fast page turn.
  const rasterSeqRef = useRef(0)
  const translationCacheRef = useRef(new Map())
  const translationAbortRef = useRef(null)
  const translationEpochRef = useRef(0)
  const selectionAbortRef = useRef(null)
  const chatAbortRef = useRef(null)
  const chatContextCacheRef = useRef(new Map())
  const chatScrollRef = useRef(null)
  const chatEndRef = useRef(null)
  const skillFileRef = useRef(null)
  const toastTimerRef = useRef(null)
  const dragDepthRef = useRef(0)
  const wheelLockRef = useRef(0)
  const openTaskRef = useRef(0)
  const documentSessionSeqRef = useRef(0)
  const pendingFocusRef = useRef(null)
  const pendingScrollRef = useRef(null)
  const focusRequestIdRef = useRef(0)
  const equationOverridesRef = useRef(equationOverrides)
  equationOverridesRef.current = equationOverrides
  const outlineAbortRef = useRef(null)
  const outlineRunRef = useRef(null)
  const foregroundBusyRef = useRef(false)
  const perfRequestRef = useRef(null)
  const perfBindingRef = useRef(null)
  const renderVersionRef = useRef(0)
  const modelRevisionRef = useRef(modelRevision)
  modelRevisionRef.current = modelRevision
  const rightScrollRef = useRef(null)
  const railReadinessRef = useRef(null)
  if (railReadinessRef.current === null) {
    railReadinessRef.current = createRailReadiness()
  }
  const railExcludedRef = useRef('')
  const previewCacheRef = useRef(null)
  if (previewCacheRef.current === null) {
    previewCacheRef.current = createPreviewCache()
  }
  const previewTasksRef = useRef(null)
  if (previewTasksRef.current === null) {
    previewTasksRef.current = createSharedTasks({ concurrency: 1 })
  }
  const textLayerTrackerRef = useRef(null)
  if (textLayerTrackerRef.current === null) {
    textLayerTrackerRef.current = createTextLayerTracker()
  }
  const equationDragRef = useRef(null)
  const figureDragRef = useRef(null)
  const searchInputRef = useRef(null)
  const searchAbortRef = useRef(null)
  const searchSeqRef = useRef(0)
  const pendingSearchScrollRef = useRef(null)
  const ttRef = useRef(tt)
  ttRef.current = tt

  const glossary = useMemo(() => parseGlossary(settings.glossaryText), [settings.glossaryText])
  const glossaryKeyValue = useMemo(() => glossaryKey(glossary), [glossary])
  const pageCount = doc?.numPages ?? 0
  const paragraphs = pageModel?.paragraphs ?? []
  const blocks = pageModel?.blocks ?? []
  const equations = useMemo(() => blocks.filter((block) => block.type === 'equation'), [blocks])
  const figures = useMemo(() => blocks.filter((block) => block.type === 'figure'), [blocks])
  const reading = useMemo(
    () => (pageModel === null ? { blocks: [], units: [] } : composeReading(pageModel)),
    [pageModel],
  )
  const readingBlocks = reading.blocks
  const pageModelMatches =
    doc !== null &&
    pageModel !== null &&
    pageModel.documentId === doc.fingerprint &&
    pageModel.pageIndex === pageIndex &&
    pageModel.revision === modelRevision
  const railBlocks = pageModelMatches ? readingBlocks : []
  const saveOrdinals = useMemo(() => exportOrdinals(readingBlocks), [readingBlocks])
  const readingUnits = reading.units
  const unitById = useMemo(
    () => new Map(readingUnits.map((unit) => [unit.id, unit])),
    [readingUnits],
  )
  const pageTranslation = translations[pageIndex] ?? {}
  const pageStatus = pageTranslationState[pageIndex]?.status ?? 'idle'
  const pageError = pageTranslationState[pageIndex]?.error ?? ''
  const pageBusy = Boolean(busyPages[pageIndex]) || Boolean(progress?.running)
  const hasPageTranslation = readingUnits.some((unit) => Boolean(pageTranslation[unit.id]?.text))
  const waitingForTranslation =
    viewMode !== 'source' &&
    readingUnits.length > 0 &&
    !hasPageTranslation &&
    pageStatus !== 'loading' &&
    pageStatus !== 'error'
  // Canonical models are built at scale 1, so every page-point value (line boxes,
  // equation and figure bboxes) is multiplied by the current display scale here.
  const currentScale = pageScale
  const activeLines = pageModel?.paragraphs.find((paragraph) => paragraph.id === activeParagraph)?.lines ?? []
  const docFingerprint = doc?.fingerprint ?? ''
  const sourceToken = [
    doc?.sessionId ?? 0,
    pageIndex,
    modelRevision,
    renderNonce,
    renderState,
    Math.round((pageSize?.width ?? 0) * 100),
    Math.round((pageSize?.height ?? 0) * 100),
  ].join(':')
  foregroundBusyRef.current =
    doc === null ||
    renderState !== 'ready' ||
    pageModel === null ||
    pageModel.documentId !== doc.fingerprint ||
    pageModel.pageIndex !== pageIndex ||
    pageModel.revision !== modelRevision ||
    progress?.running === true

  const railMaybeComplete = useCallback((binding) => {
    if (binding === null || binding === undefined) return
    if (railExcludedRef.current === `${binding.request.id}:${binding.renderVersion}`) return
    const rail = railReadinessRef.current
    if (!rail.isComplete() || rail.isRecorded()) return
    afterNextPaint(() => {
      if (perfBindingRef.current !== binding) return
      if (perfRequestRef.current !== binding.request) return
      const meta = docRef.current
      if (meta === null || meta.sessionId !== binding.sessionId) return
      if (pageIndexRef.current !== binding.pageIndex) return
      if (modelRevisionRef.current !== binding.revision) return
      if (!rail.isComplete() || !rail.markRecorded()) return
      if (railExcludedRef.current === `${binding.request.id}:${binding.renderVersion}`) return
      markPerfStage(binding.request, 'rail', {
        page: binding.pageIndex,
        reason: 'visible-cards',
      })
    })
  }, [])

  const currentBindingMatches = useCallback((binding) => {
    if (binding === null || perfRequestRef.current !== binding.request) return false
    const meta = docRef.current
    if (meta === null || meta.sessionId !== binding.sessionId) return false
    if (pageIndexRef.current !== binding.pageIndex) return false
    if (modelRevisionRef.current !== binding.revision) return false
    return railReadinessRef.current.matches({
      requestId: binding.request.id,
      renderVersion: binding.renderVersion,
      pageIndex: binding.pageIndex,
      sessionId: binding.sessionId,
      revision: binding.revision,
    })
  }, [])

  const handlePreviewReady = useCallback(
    (cardId, kind = 'preview') => {
      const binding = perfBindingRef.current
      if (!currentBindingMatches(binding)) return
      const result = railReadinessRef.current.recordReady(cardId, kind)
      if (!result.accepted) return
      if (result.preload === true) {
        recordPerfCountFor(binding.perfEpoch, 'rail:preload-ready', 1)
      }
      if (result.visible === true && result.completes === true) {
        railMaybeComplete(binding)
      }
    },
    [currentBindingMatches, railMaybeComplete],
  )

  const handlePreviewUpgrade = useCallback(
    (cardId) => {
      const binding = perfBindingRef.current
      if (!currentBindingMatches(binding)) return
      const result = railReadinessRef.current.recordUpgrade(cardId)
      if (result.visible === true) {
        recordPerfCountFor(binding.perfEpoch, 'rail:hd-upgrade', 1)
      }
    },
    [currentBindingMatches],
  )

  const handlePreviewError = useCallback(
    (cardId) => {
      const binding = perfBindingRef.current
      if (!currentBindingMatches(binding)) return
      const result = railReadinessRef.current.recordError(cardId)
      if (result.accepted === true && result.visible === true) {
        recordPerfCountFor(binding.perfEpoch, 'rail:errors', 1)
      }
    },
    [currentBindingMatches],
  )

  const handlePreviewPresence = useCallback(
    (cardId, presence) => {
      const binding = perfBindingRef.current
      if (!currentBindingMatches(binding)) return
      const rail = railReadinessRef.current
      if (!rail.isLocked()) return
      if (
        presence?.visible === true &&
        !rail.isVisibleAtLock(cardId) &&
        rail.recordReentry(cardId)
      ) {
        recordPerfCountFor(binding.perfEpoch, 'rail:reentry', 1)
      }
    },
    [currentBindingMatches],
  )
  const pageOverrides = useMemo(
    () => pageOverridesFor(equationOverrides, docFingerprint, pageIndex),
    [docFingerprint, equationOverrides, pageIndex],
  )
  const hasPageOverrides =
    pageOverrides.added.length > 0 ||
    pageOverrides.removed.length > 0 ||
    pageOverrides.figures.length > 0 ||
    pageOverrides.manualFigures.length > 0
  // Equations and figures share the highlight/active state; only their bbox
  // and card differ.
  const activeOverlayBlock = blocks.find((block) => block.id === activeEquation)
  const docNotes = useMemo(
    () => notes.filter((note) => note.doc === docFingerprint),
    [docFingerprint, notes],
  )
  const currentParagraph =
    activeParagraph === null
      ? undefined
      : pageModel?.paragraphs.find((paragraph) => paragraph.id === activeParagraph)
  const existingNote =
    currentParagraph === undefined
      ? undefined
      : docNotes.find(
          (note) =>
            note.pageIndex === pageIndex && note.paragraphId === currentParagraph.id,
        )
  const noteLines = useMemo(() => {
    if (pageModel === null) return []
    const ids = new Set(
      docNotes
        .filter((note) => note.pageIndex === pageIndex)
        .map((note) => note.paragraphId),
    )
    return pageModel.paragraphs
      .filter((paragraph) => ids.has(paragraph.id))
      .flatMap((paragraph) => paragraph.lines)
  }, [docNotes, pageIndex, pageModel])
  const textLayerKey = [
    doc?.fingerprint ?? 'none',
    pageIndex,
    zoomMode,
    Math.round(zoom * 100),
    Math.round(viewerWidth),
    renderNonce,
  ].join(':')
  useEffect(() => {
    setFigureSelectMode(false)
    setFigureRect(null)
    setRegionEdit(null)
  }, [docFingerprint, pageIndex])

  useEffect(() => {
    if (!figureSelectMode) return undefined
    const onKeyDown = (event) => {
      if (event.key !== 'Escape') return
      event.preventDefault()
      setFigureSelectMode(false)
      setFigureRect(null)
      figureDragRef.current = null
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [figureSelectMode])

  const notify = useCallback((message, kind = 'info') => {
    window.clearTimeout(toastTimerRef.current)
    setToast({ message, kind, id: Date.now() })
    toastTimerRef.current = window.setTimeout(
      () => setToast(null),
      kind === 'error' ? 8000 : 4200,
    )
  }, [])

  const clearTextSelection = useCallback(() => {
    const selected = window.getSelection()
    if (selected !== null && selected.rangeCount > 0) selected.removeAllRanges()
  }, [])

  useEffect(() => {
    try {
      window.localStorage?.setItem(SETTINGS_KEY, JSON.stringify(settings))
    } catch {
      // Local storage can be unavailable in hardened browser contexts.
    }
  }, [settings])

  useEffect(() => {
    try {
      window.localStorage?.setItem(NOTES_KEY, JSON.stringify(notes.slice(-500)))
    } catch {
      // Notes remain available for this session when persistence is unavailable.
    }
  }, [notes])

  useEffect(() => {
    try {
      window.localStorage?.setItem(EQUATIONS_KEY, JSON.stringify(equationOverrides))
    } catch {
      // Equation corrections remain available for this session.
    }
  }, [equationOverrides])

  // The reading position is keyed by document fingerprint, so reopening the
  // same paper after a reload returns to the page it was left on.
  useEffect(() => {
    if (docFingerprint === '' || pageCount === 0) return
    updateReadingPosition(docFingerprint, pageIndex)
  }, [docFingerprint, pageCount, pageIndex])

  useEffect(() => {
    setNoteText(existingNote?.text ?? '')
  }, [existingNote])

  useEffect(() => {
    chatAbortRef.current?.abort()
    chatAbortRef.current = null
    setChatMessages([])
    setChatInput('')
    setChatError('')
    setChatBusy(false)
    setChatStatus('')
    chatContextCacheRef.current.clear()
  }, [docFingerprint])

  // Results belong to the document that produced them: never show one paper's
  // hits after another paper has been opened.
  useEffect(() => {
    searchAbortRef.current?.abort()
    searchAbortRef.current = null
    searchSeqRef.current += 1
    pendingSearchScrollRef.current = null
    setSearchQuery('')
    setSearchState(EMPTY_SEARCH)
    setSearchHighlight(null)
    setSearchOverlayOpen(false)
  }, [docFingerprint])

  // Focus the search field after its surface has mounted. A request counter is
  // used instead of the open flags so pressing Ctrl/Cmd+F twice refocuses even
  // when the panel was already open.
  useEffect(() => {
    if (searchFocusRequest === 0) return undefined
    const frame = window.requestAnimationFrame(() => searchInputRef.current?.focus())
    return () => window.cancelAnimationFrame(frame)
  }, [searchFocusRequest])

  // On a layout breakpoint change, move search between the rail and the
  // floating panel instead of silently hiding it.
  useEffect(() => {
    const wasNarrow = previousNarrowRef.current
    previousNarrowRef.current = narrowLayout
    if (wasNarrow === narrowLayout) return
    if (narrowLayout) {
      if (leftOpen && railTab === 'search') {
        setSearchOverlayOpen(true)
        setSearchFocusRequest((value) => value + 1)
      }
      return
    }
    if (searchOverlayOpen) {
      setSearchOverlayOpen(false)
      setRailTab('search')
      setLeftOpen(true)
      setSearchFocusRequest((value) => value + 1)
    }
  }, [narrowLayout, leftOpen, railTab, searchOverlayOpen])

  // Outline resolution belongs to one document session and can be cancelled
  // without affecting the page canvas or its caches.
  useEffect(() => {
    outlineAbortRef.current?.abort()
    outlineAbortRef.current = null
    outlineRunRef.current = null
    if (doc === null) {
      setOutlineState({ status: 'idle', sessionId: 0, entries: [] })
      setReferences({ status: 'idle', heading: '', pageIndex: null, entries: [] })
      return undefined
    }
    const controller = new AbortController()
    outlineAbortRef.current = controller
    setOutlineState({ status: 'loading', sessionId: doc.sessionId, entries: [] })
    setReferences({ status: 'loading', heading: '', pageIndex: null, entries: [] })
    return () => {
      controller.abort()
      if (outlineAbortRef.current === controller) outlineAbortRef.current = null
    }
  }, [doc])

  // Wait until the target page is visible, then resolve destinations in idle
  // batches. The document object identity never changes, so this cannot trigger
  // another page paint or clear the raster caches.
  useEffect(() => {
    const meta = doc
    if (
      meta === null ||
      renderState !== 'ready' ||
      pageModel === null ||
      pageModel.documentId !== meta.fingerprint ||
      pageModel.pageIndex !== pageIndex ||
      pageModel.revision !== modelRevision
    ) {
      return
    }
    if (outlineRunRef.current === meta) return
    const controller = outlineAbortRef.current
    if (controller === null || controller.signal.aborted) return
    outlineRunRef.current = meta
    const load = async () => {
      try {
        const result = await loadOutlineState(meta.pdf, resolveOutline, {
          signal: controller.signal,
          batchSize: 4,
          waitForIdle: (signal) =>
            waitForIdleSlot(signal, () => foregroundBusyRef.current),
        })
        if (controller.signal.aborted || docRef.current !== meta) return
        if (result.status === 'error') {
          console.warn('pdf-math-reader: outline resolution failed')
        }
        setOutlineState({
          status: result.status,
          sessionId: meta.sessionId,
          entries: result.entries,
        })
      } catch (error) {
        if (controller.signal.aborted || docRef.current !== meta || isAbort(error)) return
        console.warn('pdf-math-reader: outline resolution failed', error)
        setOutlineState({ status: 'error', sessionId: meta.sessionId, entries: [] })
      }
    }
    load()
  }, [doc, pageIndex, pageModel, modelRevision, renderState])

  // Reference scanning starts only after the outline resolved or failed. It
  // yields to idle slots before every page and reuses the viewer's shared text
  // requests without promoting scan pages in the hot text cache.
  useEffect(() => {
    const meta = doc
    if (meta === null) return undefined
    if (
      outlineState.sessionId !== meta.sessionId ||
      (outlineState.status !== 'ready' && outlineState.status !== 'error')
    ) {
      return undefined
    }
    const controller = new AbortController()
    setReferences({ status: 'loading', heading: '', pageIndex: null, entries: [] })
    const load = async () => {
      try {
        const library = await loadPdfJs()
        if (controller.signal.aborted) return
        const result = await extractReferences(meta.pdf, outlineState.entries, {
          signal: controller.signal,
          library,
          readPageText: (pageIndex, page) =>
            pageTextContent(meta, pageIndex, page, { cache: false }),
          beforePage: () =>
            waitForIdleSlot(controller.signal, () => foregroundBusyRef.current),
        })
        if (controller.signal.aborted || docRef.current !== meta) return
        setReferences({
          status: 'ready',
          heading: result?.heading ?? '',
          pageIndex: result?.pageIndex ?? null,
          entries: Array.isArray(result?.entries) ? result.entries : [],
        })
      } catch (error) {
        if (controller.signal.aborted || docRef.current !== meta || isAbort(error)) return
        console.warn('pdf-math-reader: reference extraction failed', error)
        setReferences({ status: 'error', heading: '', pageIndex: null, entries: [] })
      }
    }
    load()
    return () => controller.abort()
  }, [doc, outlineState])

  useEffect(() => {
    if (railTab === 'references' && references.entries.length === 0) {
      setRailTab('outline')
    }
  }, [railTab, references.entries.length])

  // Preview pixels and queued HD crops belong to the open document session.
  // Drop them when the document closes/changes or the right rail goes away.
  useEffect(() => {
    const cache = previewCacheRef.current
    const tasks = previewTasksRef.current
    tasks.clear()
    if (doc === null) {
      cache.clear()
      recordPerfGauge('previewCacheBytes', 0)
      return
    }
    cache.dropWhere((entry) => entry.sessionId !== doc.sessionId)
    recordPerfGauge('previewCacheBytes', cache.stats().bytes)
  }, [doc])

  useEffect(() => {
    if (doc === null) return
    if (!rightOpen || rightTab !== 'translation') {
      previewTasksRef.current.clear()
      previewCacheRef.current.clear()
      recordPerfGauge('previewCacheBytes', 0)
      if (perfEnabled()) {
        const binding = perfBindingRef.current
        if (binding !== null) {
          const key = `${binding.request.id}:${binding.renderVersion}`
          if (railExcludedRef.current !== key) {
            railExcludedRef.current = key
            recordPerfCountFor(binding.perfEpoch, 'rail:disabled', 1)
          }
        }
      }
    }
  }, [doc, rightOpen, rightTab])

  useEffect(() => {
    if (doc === null) return
    previewCacheRef.current.dropWhere(
      (entry) => entry.sessionId !== doc.sessionId || entry.pageIndex !== pageIndex,
    )
    recordPerfGauge('previewCacheBytes', previewCacheRef.current.stats().bytes)
  }, [doc, pageIndex])

  useEffect(() => {
    const controller = new AbortController()
    fetchHealth(controller.signal)
      .then((payload) => {
        if (controller.signal.aborted) return
        setHealth({
          status: payload.llm === true ? 'ready' : 'unavailable',
          provider: payload.provider,
          model: payload.model,
          reasoningEffort: payload.reasoningEffort,
          providers: payload.providers,
          defaultNotesDir: payload.defaultNotesDir,
        })
      })
      .catch((error) => {
        if (controller.signal.aborted) return
        setHealth({ status: 'error', message: error?.message ?? String(error) })
      })
    return () => controller.abort()
  }, [])

  useEffect(() => {
    const controller = new AbortController()
    fetchModels(controller.signal)
      .then((payload) => {
        if (controller.signal.aborted) return
        setCatalog({
          status: 'ready',
          providers: Array.isArray(payload.providers) ? payload.providers : [],
          models: Array.isArray(payload.models) ? payload.models : [],
          warnings: Array.isArray(payload.warnings) ? payload.warnings : [],
        })
      })
      .catch((error) => {
        if (controller.signal.aborted) return
        setCatalog({
          status: 'error',
          providers: [],
          models: [],
          warnings: [],
          error: error?.message ?? String(error),
        })
      })
    return () => controller.abort()
  }, [])

  useEffect(() => {
    if (!doc) return
    const element = viewerRef.current
    if (element === null) return
    const update = () => setViewerWidth(element.clientWidth)
    update()
    const observer = new ResizeObserver(update)
    observer.observe(element)
    return () => observer.disconnect()
  }, [doc, leftOpen, rightOpen])

  useEffect(() => {
    if (!doc) return
    const pending = pendingFocusRef.current
    if (
      pending !== null &&
      (pending.documentId !== doc.fingerprint || pending.pageIndex !== pageIndex)
    ) {
      pendingFocusRef.current = null
    }
    // `pageModel` and `pageSize` are decided by the render effect, which swaps a
    // cached page in synchronously instead of blanking the column first.
    setRenderError('')
    setActiveParagraph(null)
    setActiveEquation(null)
    setEquationSelectMode(false)
    setEquationRect(null)
    setSelection('')
    setSelectionResult(null)
    textLayerTaskRef.current?.cancel()
    textLayerTaskRef.current = null
    textLayerRef.current?.replaceChildren()
  }, [doc, pageIndex])

  useEffect(() => {
    setPageDraft(String(pageIndex + 1))
    viewerRef.current?.scrollTo({ top: 0, behavior: 'auto' })
  }, [pageIndex])

  useEffect(() => {
    if (!doc) return undefined
    const meta = doc
    let cancelled = false
    const controller = new AbortController()
    const tracing = perfEnabled()
    const perfEpoch = tracing ? perfSessionId() : 0
    const renderVersion = tracing ? (renderVersionRef.current += 1) : 0
    const perfReq = tracing ? perfRequestRef.current : null
    let perfBound = false
    if (tracing) {
      if (perfReq !== null) {
        const activeRequest = perfReq.record?.outcome === null
        const unboundRequest = perfReq.renderVersion === undefined
        if (activeRequest || unboundRequest) {
          perfReq.renderVersion = renderVersion
          perfBindingRef.current = {
            request: perfReq,
            renderVersion,
            pageIndex,
            sessionId: meta.sessionId,
            revision: modelRevision,
            perfEpoch,
          }
          railReadinessRef.current.begin({
            requestId: perfReq.id,
            renderVersion,
            pageIndex,
            sessionId: meta.sessionId,
            revision: modelRevision,
          })
          perfBound = true
        } else {
          // Width changes, corrections or other unrequested repaints must not
          // append stages to an older completed request.
          perfBindingRef.current = null
        }
      } else {
        perfBindingRef.current = null
      }
    } else {
      perfBindingRef.current = null
    }
    // Any new paint invalidates the previous text-layer completion marker.
    // The returned ticket carries this paint's binding/version into the async
    // text-layer completion.
    const paintTicket = textLayerTrackerRef.current.beginPaint(
      perfBound ? perfBindingRef.current : null,
      renderVersion,
    )

    // Resolve the cache hit before any await: a page that is already parsed swaps
    // in immediately, while `renderState` stays 'loading' until the target page's
    // pixels are on screen. Highlights are gated on 'ready' for the same reason —
    // a new page's boxes must never sit on top of the previous page's raster.
    const cachedModel = readModel(meta, pageIndex)
    const shownModel = pageModelRef.current
    const samePage =
      shownModel !== null &&
      shownModel !== undefined &&
      shownModel.documentId === meta.fingerprint &&
      shownModel.pageIndex === pageIndex
    if (cachedModel === undefined) {
      // Rebuilding the page already on screen (a correction, a zoom) keeps its
      // raster and column; a page turn clears the previous page's content.
      if (!samePage) {
        setPageModel(null)
        setPageSize(null)
        setRenderState('loading')
      }
    } else {
      const base = modelBaseSize(cachedModel)
      const scale = pageDisplayScale(base.width, viewerWidth, zoomMode, zoom)
      // The model's content is unchanged; align its revision marker with the
      // document's current revision before mounting any crop for it.
      cachedModel.revision = modelRevision
      setPageModel(cachedModel)
      setPageSize({ width: base.width * scale, height: base.height * scale })
      setPageScale(scale)
      if (!samePage) setRenderState('loading')
    }
    setRenderError('')

    const paintTextLayer = async (library, textContent, viewport) => {
      const container = textLayerRef.current
      if (container === null || typeof library.TextLayer !== 'function') return
      const hasText =
        Array.isArray(textContent?.items) &&
        textContent.items.some((item) => typeof item?.str === 'string' && item.str.trim() !== '')
      try {
        container.replaceChildren()
        // PDF.js TextLayer positions glyphs with
        // calc(var(--scale-factor) * <unscaled-pdf-unit>). Without this
        // variable, font sizes collapse and selection boxes drift away
        // from the visible glyphs.
        container.style.setProperty('--scale-factor', String(viewport.scale))
        container.style.setProperty('--scale-round-x', '1px')
        container.style.setProperty('--scale-round-y', '1px')
        const textLayer = new library.TextLayer({
          textContentSource: textContent,
          container,
          viewport,
        })
        textLayerTaskRef.current = textLayer
        await textLayer.render()
        if (textLayerTaskRef.current === textLayer) textLayerTaskRef.current = null
        if (cancelled) {
          textLayer.cancel()
          container.replaceChildren()
        } else if (perfEnabled()) {
          const written = paintTicket.complete({
            pageIndex,
            sessionId: meta.sessionId,
            revision: modelRevision,
            mode: hasText ? 'text' : 'empty',
          })
          if (written) setTextLayerTick((value) => value + 1)
        }
      } catch (error) {
        if (!cancelled && !isAbort(error)) {
          console.warn('pdf-math-reader: text layer failed', error)
          if (perfEnabled() && paintTicket.fail()) {
            recordPerfCountFor(perfEpoch, 'textLayer:failed', 1)
          }
        }
      }
    }

    /**
     * Write an in-flight snapshot to the cache once the browser finishes copying.
     *
     * The copy was started from this page's own queued render, so a page the
     * reader has already left still belongs in the cache: that is exactly the
     * raster the next visit needs. Only a different document invalidates it, and
     * the version keeps an older capture from replacing a newer one.
     */
    const rememberRaster = (snapshot, scale, ratio, version) => {
      storeRasterSnapshot({
        snapshot,
        meta,
        pageIndex,
        docRef,
        perfEpoch,
        scale,
        ratio,
        version,
      })
    }

    let visibleMarked = false
    const markVisibleAfterPaint = (reason) => {
      if (visibleMarked) return
      visibleMarked = true
      if (!perfBound || perfReq === null) return
      afterNextPaint(() => {
        if (cancelled || perfRequestRef.current !== perfReq) return
        if (
          perfBindingRef.current === null ||
          perfBindingRef.current.request !== perfReq ||
          perfBindingRef.current.renderVersion !== renderVersion
        ) {
          return
        }
        markPerfStage(perfReq, 'visible', {
          page: pageIndex,
          pixelWidth: canvasRef.current?.width ?? 0,
          pixelHeight: canvasRef.current?.height ?? 0,
          reason,
        })
        finishPerfRequest(perfReq, 'completed', { page: pageIndex })
      })
    }
    const markHdAfterPaint = (reason) => {
      if (!perfBound || perfReq === null) return
      afterNextPaint(() => {
        if (cancelled || perfRequestRef.current !== perfReq) return
        if (
          perfBindingRef.current === null ||
          perfBindingRef.current.request !== perfReq ||
          perfBindingRef.current.renderVersion !== renderVersion
        ) {
          return
        }
        markPerfStage(perfReq, 'hd', {
          page: pageIndex,
          pixelWidth: canvasRef.current?.width ?? 0,
          pixelHeight: canvasRef.current?.height ?? 0,
          reason,
        })
      })
    }

    const run = async () => {
      try {
        const library = await loadPdfJs()
        if (cancelled) return
        const page = await meta.pdf.getPage(pageIndex + 1)
        if (cancelled) return
        const base = page.getViewport({ scale: 1 })
        const scale = pageDisplayScale(base.width, viewerWidth, zoomMode, zoom)
        const viewport = page.getViewport({ scale })
        const canvas = canvasRef.current
        if (canvas === null) return
        setPageSize({ width: viewport.width, height: viewport.height })
        setPageScale(scale)

        const ratio = pdfPixelRatio()
        const version = (rasterSeqRef.current += 1)
        const source = {
          documentId: meta.fingerprint,
          sessionId: meta.sessionId,
          pageIndex,
          revision: modelRevision,
          scale,
          ratio,
          pageWidth: base.width,
          pageHeight: base.height,
          kind: 'page',
        }
        // A raster that cannot be cached is not worth one snapshot copy: the
        // reader still renders it, it just never enters the cache.
        const snapshotWanted =
          supportsRasterSnapshot() &&
          rasterFitsBudget(
            Math.floor(viewport.width * ratio),
            Math.floor(viewport.height * ratio),
          )
        const cachedRaster = readRaster(meta, pageIndex)
        const exactRaster =
          cachedRaster !== undefined &&
          Math.abs(cachedRaster.scale - scale) < 1e-3 &&
          cachedRaster.ratio === ratio

        let painted = 'none'
        if (cachedRaster !== undefined) {
          try {
            await drawPdfRaster(
              canvas,
              cachedRaster.bitmap,
              viewport.width,
              viewport.height,
              controller.signal,
              { source },
            )
            if (cancelled) return
            setRenderState('ready')
            painted = exactRaster ? 'exact' : 'preview'
            recordPerfCountFor(
              perfEpoch,
              exactRaster ? 'rasterHit:exact' : 'rasterHit:preview',
              1,
            )
            if (exactRaster) {
              markVisibleAfterPaint('exact-hit')
              markHdAfterPaint('exact-hit')
            } else {
              markVisibleAfterPaint('preview-hit')
            }
          } catch (error) {
            if (cancelled || controller.signal.aborted || isAbort(error)) return
            // A released or unreadable raster degrades to a normal render.
            console.warn('pdf-math-reader: cached raster failed', error)
            painted = 'none'
          }
        }
        if (painted !== 'exact') {
          if (painted === 'preview') {
            // Replace the stretched preview in one blit, so the page does not
            // flash white between the two rasters. The snapshot comes from the
            // offscreen canvas, whose pixels nothing else can touch.
            const offscreen = document.createElement('canvas')
            const result = await renderPdfPage(page, offscreen, scale, controller.signal, {
              snapshot: snapshotWanted,
              source,
            })
            // Cache the page before any cancellation check: the pixels are this
            // page's, and a page the reader just left is exactly what the next
            // visit (backwards) wants to find.
            rememberRaster(result.snapshot, scale, ratio, version)
            if (cancelled) return
            await drawPdfRaster(
              canvas,
              offscreen,
              viewport.width,
              viewport.height,
              controller.signal,
              { source },
            )
          } else {
            const result = await renderPdfPage(page, canvas, scale, controller.signal, {
              snapshot: snapshotWanted,
              source,
            })
            rememberRaster(result.snapshot, scale, ratio, version)
          }
          if (cancelled) return
          // The page must be readable even when text extraction or the text layer
          // fails; those are separate, non-fatal steps below.
          setRenderState('ready')
          if (painted === 'preview') {
            markHdAfterPaint('preview-upgrade')
          } else {
            markVisibleAfterPaint('miss')
            markHdAfterPaint('miss')
          }
        }

        if (cachedModel === undefined) {
          // Figure detection and text extraction share one worker; running them
          // together halves the wait before the reading model exists.
          const figuresPromise = pageFigureRegions(meta, pageIndex, page, library, base)
          let textContent
          try {
            textContent = await pageTextContent(meta, pageIndex, page)
          } catch (error) {
            // A page with unreadable text still has to be readable as a picture.
            console.warn('pdf-math-reader: text extraction failed', error)
            textContent = undefined
            recordPerfCountFor(perfEpoch, 'text:failed', 1)
          }
          if (cancelled) return
          // Start the selection layer without waiting for it: on a text-dense page
          // it creates hundreds of nodes, and the reading column must not queue
          // behind DOM work it does not depend on.
          if (textContent !== undefined) void paintTextLayer(library, textContent, viewport)
          const figures = await figuresPromise
          if (cancelled) return
          const model = buildPageModel(
            library,
            textContent ?? { items: [] },
            base,
            {
              pageIndex,
              figures,
              overrides: pageOverridesFor(
                equationOverridesRef.current,
                meta.fingerprint,
                pageIndex,
              ),
            },
          )
          if (cancelled) return
          if (docRef.current !== meta) return
          model.documentId = meta.fingerprint
          model.pageIndex = pageIndex
          model.revision = modelRevision
          // A model built from a failed extraction must not be cached: the next
          // visit would hit it and keep an empty reading column even though text
          // extraction may succeed then. A page that legitimately has zero text
          // items still caches, because its extraction succeeded.
          if (textContent !== undefined) writeModel(meta, pageIndex, model)
          // The parse is valid for the page even if the reader has moved on, but it
          // must not be painted as another page's content.
          if (pageIndexRef.current === pageIndex) setPageModel(model)
        } else {
          let textContent
          try {
            textContent = await pageTextContent(meta, pageIndex, page)
          } catch (error) {
            console.warn('pdf-math-reader: text extraction failed', error)
            textContent = undefined
            recordPerfCountFor(perfEpoch, 'text:failed', 1)
          }
          if (cancelled || textContent === undefined) return
          void paintTextLayer(library, textContent, viewport)
        }
      } catch (error) {
        if (cancelled || controller.signal.aborted || isAbort(error)) return
        failPerfRequest(perfReq)
        recordPerfCountFor(perfEpoch, 'render:failed', 1)
        setRenderError(error?.message ?? ttRef.current('error.render'))
        setRenderState('error')
      }
    }

    run()
    return () => {
      cancelled = true
      controller.abort()
      textLayerTaskRef.current?.cancel()
      textLayerTaskRef.current = null
    }
  }, [doc, modelRevision, pageIndex, zoomMode, zoom, viewerWidth, renderNonce])

  useEffect(() => startPerfObserver(), [])

  useEffect(() => {
    if (!perfEnabled()) return undefined
    const meta = doc
    const binding = perfBindingRef.current
    if (
      meta === null ||
      binding === null ||
      perfRequestRef.current !== binding.request ||
      renderState !== 'ready' ||
      pageModel === null ||
      pageModel.documentId !== meta.fingerprint ||
      pageModel.pageIndex !== pageIndex ||
      pageModel.revision !== modelRevision ||
      binding.pageIndex !== pageIndex ||
      binding.sessionId !== meta.sessionId ||
      binding.revision !== modelRevision
    ) {
      return undefined
    }
    const marker = textLayerTrackerRef.current.read(binding, {
      pageIndex,
      sessionId: meta.sessionId,
      revision: modelRevision,
    })
    if (marker === null) return undefined
    const mode = marker.mode
    return afterNextPaint(() => {
      if (perfBindingRef.current !== binding) return
      if (perfRequestRef.current !== binding.request) return
      if (!textLayerTrackerRef.current.isCurrentMarker(marker)) return
      markPerfStage(binding.request, 'interactive', { page: pageIndex, reason: mode })
    })
  }, [doc, modelRevision, pageIndex, pageModel, renderState, textLayerTick])

  // Fix the actually visible card set once after the first layout of the bound
  // render version. Cards in the preload margin are counted separately. Rail
  // events are recorded only for this request/render version.
  useEffect(() => {
    if (!perfEnabled()) return undefined
    const meta = doc
    const binding = perfBindingRef.current
    if (
      meta === null ||
      binding === null ||
      perfRequestRef.current !== binding.request ||
      binding.sessionId !== meta.sessionId ||
      binding.pageIndex !== pageIndex ||
      binding.revision !== modelRevision
    ) {
      return undefined
    }
    if (!rightOpen || rightTab !== 'translation') {
      const key = `${binding.request.id}:${binding.renderVersion}`
      if (railExcludedRef.current !== key) {
        railExcludedRef.current = key
        recordPerfCountFor(binding.perfEpoch, 'rail:disabled', 1)
      }
      return undefined
    }
    if (railExcludedRef.current === `${binding.request.id}:${binding.renderVersion}`) {
      return undefined
    }
    if (
      renderState !== 'ready' ||
      pageModel === null ||
      pageModel.documentId !== meta.fingerprint ||
      pageModel.pageIndex !== pageIndex ||
      pageModel.revision !== modelRevision
    ) {
      return undefined
    }
    const rail = railReadinessRef.current
    if (
      !rail.matches({
        requestId: binding.request.id,
        renderVersion: binding.renderVersion,
        pageIndex: binding.pageIndex,
        sessionId: binding.sessionId,
        revision: binding.revision,
      }) ||
      rail.isLocked()
    ) {
      return undefined
    }
    let cancelled = false
    const frame = window.requestAnimationFrame(() => {
      if (cancelled) return
      if (perfBindingRef.current !== binding || perfRequestRef.current !== binding.request) {
        return
      }
      if (railExcludedRef.current === `${binding.request.id}:${binding.renderVersion}`) {
        return
      }
      const container = rightScrollRef.current
      if (container === null) return
      const viewport = container.getBoundingClientRect()
      const cards = [...container.querySelectorAll('[data-pmr-preview-id]')].map((element) => ({
        id: element.getAttribute('data-pmr-preview-id'),
        rect: element.getBoundingClientRect(),
      }))
      const { visible, preload } = classifyRailCards(cards, viewport, 240)
      const locked = rail.lock(visible, preload)
      if (!locked.locked) return
      recordPerfCountFor(binding.perfEpoch, 'rail:visible-cards', locked.visibleCount)
      if (locked.preloadCount > 0) {
        recordPerfCountFor(binding.perfEpoch, 'rail:preload', locked.preloadCount)
      }
      if (locked.preloadReadyCount > 0) {
        recordPerfCountFor(
          binding.perfEpoch,
          'rail:preload-ready',
          locked.preloadReadyCount,
        )
      }
      if (locked.noCards) {
        recordPerfCountFor(
          binding.perfEpoch,
          locked.preloadCount > 0 ? 'rail:no-visible-cards' : 'rail:no-cards',
          1,
        )
        return
      }
      if (locked.errorCount > 0) {
        recordPerfCountFor(binding.perfEpoch, 'rail:errors', locked.errorCount)
      }
      if (locked.complete) railMaybeComplete(binding)
    })
    return () => {
      cancelled = true
      window.cancelAnimationFrame(frame)
    }
  }, [
    doc,
    modelRevision,
    pageIndex,
    pageModel,
    railMaybeComplete,
    renderState,
    rightOpen,
    rightTab,
    sourceToken,
    zoom,
    zoomMode,
  ])

  const cancelPrefetch = useCallback(() => {
    const state = prefetchRef.current
    state.generation += 1
    state.stop?.()
    state.stop = null
    state.controller?.abort()
    state.controller = null
  }, [])

  /**
   * Read ahead one page: build its canonical model and snapshot its raster while
   * the reader is idle, so turning forward is a blit instead of a parse plus a
   * rasterization.
   *
   * The work is cancellable and always runs after the visible page is ready — a
   * page turn aborts it, and its results are discarded unless the document and
   * page are still the ones that asked for them.
   */
  const prefetchPage = useCallback(
    async (targetPage, controller) => {
      const meta = docRef.current
      if (meta === null || targetPage < 0 || targetPage >= meta.numPages) return
      const perfEpoch = perfSessionId()
      // Forward reading is the priority: read-ahead is only for the page directly
      // in front. If the reader already moved on, skip the work entirely instead
      // of spending it on a page they will not turn to next.
      if (targetPage !== pageIndexRef.current + 1) return
      const stale = () => controller.signal.aborted || docRef.current !== meta
      const library = await loadPdfJs()
      if (stale()) return
      const page = await meta.pdf.getPage(targetPage + 1)
      if (stale()) return
      const base = page.getViewport({ scale: 1 })
      const scale = pageDisplayScale(base.width, viewerWidth, zoomMode, zoom)

      if (readModel(meta, targetPage) === undefined) {
        const [textContent, figures] = await Promise.all([
          pageTextContent(meta, targetPage, page),
          pageFigureRegions(meta, targetPage, page, library, base),
        ])
        if (stale()) return
        const model = buildPageModel(library, textContent, base, {
          pageIndex: targetPage,
          figures,
          overrides: pageOverridesFor(
            equationOverridesRef.current,
            meta.fingerprint,
            targetPage,
          ),
        })
        if (stale()) return
        model.documentId = meta.fingerprint
        model.pageIndex = targetPage
        writeModel(meta, targetPage, model)
      }

      const ratio = pdfPixelRatio()
      const cached = readRaster(meta, targetPage)
      if (
        cached !== undefined &&
        Math.abs(cached.scale - scale) < 1e-3 &&
        cached.ratio === ratio
      ) {
        return
      }
      // Decide before allocating: a page too large for the raster budget is drawn
      // once for the reader, never once more for a cache that would reject it.
      const viewport = page.getViewport({ scale })
      if (
        !supportsRasterSnapshot() ||
        !rasterFitsBudget(
          Math.floor(viewport.width * ratio),
          Math.floor(viewport.height * ratio),
        )
      ) {
        return
      }
      // Render into a detached canvas so nothing touches the visible page. The
      // snapshot is started inside the same queued task, so an aborted prefetch
      // can never leave a bitmap of some other page in the cache.
      const canvas = document.createElement('canvas')
      const version = (rasterSeqRef.current += 1)
      const { snapshot } = await renderPdfPage(page, canvas, scale, controller.signal, {
        snapshot: true,
      })
      storeRasterSnapshot({
        snapshot,
        meta,
        pageIndex: targetPage,
        docRef,
        perfEpoch,
        scale,
        ratio,
        version,
        // The copy may outlive the turn it was made for: if the reader has gone
        // back or jumped away, keeping this raster would evict the page they are
        // about to read next. Drop it instead.
        shouldKeep: () => lookaheadIsUseful(targetPage, pageIndexRef.current),
      })
    },
    [viewerWidth, zoom, zoomMode],
  )

  useEffect(() => {
    cancelPrefetch()
    if (doc === null || renderState !== 'ready') return undefined
    // Only read ahead once the visible page has its model: its text extraction and
    // figure detection share the worker with anything started here.
    if (
      pageModel === null ||
      pageModel.pageIndex !== pageIndex ||
      pageModel.documentId !== doc.fingerprint
    ) {
      return undefined
    }
    // Translation and export already compete for the same PDF.js worker.
    if (progress?.running === true) return undefined
    const meta = doc
    const state = prefetchRef.current
    const generation = state.generation
    const controller = new AbortController()
    state.controller = controller

    const next = pageIndex + 1
    const following = pageIndex + 2
    const canPrefetch = next < meta.numPages || following < meta.numPages
    if (!canPrefetch) return undefined

    state.stop = scheduleIdle(() => {
      if (generation !== prefetchRef.current.generation) return
      const run = async () => {
        if (next < meta.numPages) await prefetchPage(next, controller)
        if (controller.signal.aborted) return
        // The page after next only needs its text model, which is cheap and makes
        // a quick double turn skip the parse step.
        if (following < meta.numPages && readModel(meta, following) === undefined) {
          const page = await meta.pdf.getPage(following + 1)
          if (controller.signal.aborted || docRef.current !== meta) return
          const library = await loadPdfJs()
          const base = page.getViewport({ scale: 1 })
          const [textContent, figures] = await Promise.all([
            pageTextContent(meta, following, page),
            pageFigureRegions(meta, following, page, library, base),
          ])
          if (controller.signal.aborted || docRef.current !== meta) return
          const model = buildPageModel(library, textContent, base, {
            pageIndex: following,
            figures,
            overrides: pageOverridesFor(
              equationOverridesRef.current,
              meta.fingerprint,
              following,
            ),
          })
          model.documentId = meta.fingerprint
          model.pageIndex = following
          writeModel(meta, following, model)
        }
      }
      run().catch((error) => {
        if (!isAbort(error) && !controller.signal.aborted) {
          // Read-ahead is an optimization; never surface its failures.
          console.warn('pdf-math-reader: page prefetch failed', error)
        }
      })
    })

    return () => {
      cancelPrefetch()
    }
  }, [cancelPrefetch, doc, pageIndex, pageModel, prefetchPage, progress?.running, renderState])

  useEffect(() => {
    if (!settingsOpen && !exportOpen) return undefined
    const onKeyDown = (event) => {
      if (event.key !== 'Escape') return
      if (settingsOpen) setSettingsOpen(false)
      if (exportOpen) setExportOpen(false)
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [settingsOpen, exportOpen])

  useEffect(() => {
    return () => {
      openTaskRef.current += 1
      window.clearTimeout(toastTimerRef.current)
      cancelPrefetch()
      translationAbortRef.current?.abort()
      selectionAbortRef.current?.abort()
      searchAbortRef.current?.abort()
      cancelPerfRequest(perfRequestRef.current)
      perfRequestRef.current = null
      previewTasksRef.current?.clear()
      previewCacheRef.current?.clear()
      const meta = docRef.current
      docRef.current = null
      disposeCaches(meta)
      if (meta !== null) meta.pdf.destroy?.().catch?.(() => {})
    }
  }, [cancelPrefetch])

  const startPerfAction = useCallback((kind, page, details = {}) => {
    const previous = perfRequestRef.current
    if (previous !== null) supersedePerfRequest(previous)
    const request = beginPerfRequest(kind, { page, ...details })
    perfRequestRef.current = request
    return request
  }, [])

  const closeDocument = useCallback(() => {
    openTaskRef.current += 1
    translationEpochRef.current += 1
    cancelPrefetch()
    translationAbortRef.current?.abort()
    translationAbortRef.current = null
    selectionAbortRef.current?.abort()
    searchAbortRef.current?.abort()
    searchAbortRef.current = null
    searchSeqRef.current += 1
    cancelPerfRequest(perfRequestRef.current)
    perfRequestRef.current = null
    const meta = docRef.current
    docRef.current = null
    setDoc(null)
    setPageModel(null)
    setPageSize(null)
    setPageScale(1)
    setPageIndex(0)
    setTranslations({})
    setPageTranslationState({})
    setTranslationErrors({})
    setBusyPages({})
    setProgress(null)
    setSelection('')
    setSelectionResult(null)
    setActiveEquation(null)
    setEquationSelectMode(false)
    setEquationRect(null)
    previewTasksRef.current.clear()
    previewCacheRef.current.clear()
    recordPerfGauge('previewCacheBytes', 0)
    setOutlineState({ status: 'idle', sessionId: 0, entries: [] })
    setOpenError('')
    disposeCaches(meta)
    if (meta !== null) meta.pdf.destroy?.().catch?.(() => {})
  }, [cancelPrefetch])

  const openFile = useCallback(
    async (file) => {
      if (file === null || file === undefined) return
      if (!isPdfFile(file)) {
        notify(tt('error.fileType'), 'error')
        return
      }
      const taskId = openTaskRef.current + 1
      openTaskRef.current = taskId
      translationEpochRef.current += 1
      cancelPrefetch()
      translationAbortRef.current?.abort()
      translationAbortRef.current = null
      selectionAbortRef.current?.abort()
      const previous = docRef.current
      docRef.current = null
      previewTasksRef.current.clear()
      previewCacheRef.current.clear()
      recordPerfGauge('previewCacheBytes', 0)
      disposeCaches(previous)
      if (previous !== null) previous.pdf.destroy?.().catch?.(() => {})
      cancelPerfRequest(perfRequestRef.current)
      perfRequestRef.current = null
      startPerfSession()
      const perfRequest = startPerfAction('open', 0)
      setDoc(null)
      setPageModel(null)
      setPageSize(null)
      setPageScale(1)
      setOpenError('')
      setTranslations({})
      setPageTranslationState({})
      setTranslationErrors({})
      setBusyPages({})
      setProgress(null)
      setSelection('')
      setSelectionResult(null)
      setActiveEquation(null)
      setEquationSelectMode(false)
      setEquationRect(null)
      setOpening(true)
      try {
        const pdf = await openPdf(file, tt('pdf.passwordPrompt'))
        if (taskId !== openTaskRef.current) {
          await pdf.destroy?.().catch?.(() => {})
          return
        }
        const meta = {
          pdf,
          file,
          name: file.name,
          fingerprint: fileFingerprint(file),
          numPages: pdf.numPages,
          sessionId: (documentSessionSeqRef.current += 1),
          ...createPageCaches(),
        }
        const restored = readingPositionFor(
          loadReadingPositions(),
          meta.fingerprint,
          meta.numPages,
        )
        docRef.current = meta
        setDoc(meta)
        setPageIndex(restored ?? 0)
        setOpening(false)
        setRenderState('loading')
        markPerfStage(perfRequest, 'document-ready', { page: restored ?? 0 })
        notify(
          restored !== null && restored > 0
            ? tt('toast.resumed', { page: restored + 1 })
            : tt('toast.opened', { name: file.name }),
        )
      } catch (error) {
        if (taskId !== openTaskRef.current) return
        failPerfRequest(perfRequest)
        setOpening(false)
        setOpenError(error?.message ?? tt('error.open'))
        setRenderState('idle')
      }
    },
    [cancelPrefetch, notify, startPerfAction, tt],
  )

  const pickFile = useCallback(() => {
    fileInputRef.current?.click()
  }, [])

  const onFileInput = useCallback(
    (event) => {
      const file = event.target.files?.[0]
      event.target.value = ''
      if (file !== undefined) openFile(file)
    },
    [openFile],
  )

  const goToPage = useCallback(
    (next) => {
      if (pageCount === 0) return
      const target = clamp(next, 0, pageCount - 1)
      if (target === pageIndexRef.current) return
      startPerfAction('page', target)
      setPageIndex(target)
    },
    [pageCount, startPerfAction],
  )

  const commitPageDraft = useCallback(() => {
    const parsed = Number.parseInt(pageDraft, 10)
    if (Number.isFinite(parsed)) goToPage(parsed - 1)
    else setPageDraft(String(pageIndex + 1))
  }, [goToPage, pageDraft, pageIndex])

  /** Explicit retry must bypass the raster cache, or it would repaint the failure. */
  const retryRender = useCallback(() => {
    const meta = docRef.current
    const entry = meta === null ? undefined : readRaster(meta, pageIndex)
    if (entry !== undefined) {
      releaseRaster(entry)
      meta.bitmapCache?.delete?.(pageIndex)
    }
    startPerfAction('page', pageIndex, { reason: 'retry' })
    setRenderNonce((value) => value + 1)
  }, [pageIndex, startPerfAction])

  const openSearch = useCallback(() => {
    if (narrowLayout) {
      setSearchOverlayOpen(true)
    } else {
      setSearchOverlayOpen(false)
      setLeftOpen(true)
      setRailTab('search')
    }
    setSearchFocusRequest((value) => value + 1)
  }, [narrowLayout])

  /**
   * Search every page sequentially and publish hits as they are found.
   *
   * Text extraction is the expensive part and runs on the PDF.js worker; a new
   * query aborts the previous pass through the epoch token so late pages cannot
   * append results to a newer search.
   */
  const runSearch = useCallback(async (rawQuery) => {
    const meta = docRef.current
    const query = String(rawQuery ?? '').trim()
    searchAbortRef.current?.abort()
    searchAbortRef.current = null
    searchSeqRef.current += 1
    const token = searchSeqRef.current
    pendingSearchScrollRef.current = null
    setSearchHighlight(null)
    if (meta === null) return
    if (query === '') {
      setSearchState(EMPTY_SEARCH)
      return
    }
    const controller = new AbortController()
    searchAbortRef.current = controller
    const totalPages = meta.numPages
    setSearchState({ ...EMPTY_SEARCH, status: 'searching', query, pageCount: totalPages })
    const report = (changes) => {
      setSearchState((previous) =>
        previous.query === query && token === searchSeqRef.current
          ? { ...previous, ...changes }
          : previous,
      )
    }
    try {
      const library = await loadPdfJs()
      const result = await scanSearchPages({
        pageCount: totalPages,
        query,
        signal: controller.signal,
        onProgress: report,
        readAtoms: async (index) => {
          const page = await meta.pdf.getPage(index + 1)
          const text = await pageTextContent(meta, index, page)
          return buildAtoms(library, text, page.getViewport({ scale: 1 }))
        },
      })
      if (result && !controller.signal.aborted) report(result)
    } catch (error) {
      if (controller.signal.aborted || token !== searchSeqRef.current) return
      console.warn('pdf-math-reader: search failed', error)
      report({ status: 'error', error: error?.message ?? String(error) })
    } finally {
      if (searchAbortRef.current === controller) searchAbortRef.current = null
    }
  }, [])

  const clearSearch = useCallback(() => {
    setSearchQuery('')
    setSearchHighlight(null)
    pendingSearchScrollRef.current = null
    runSearch('')
  }, [runSearch])

  useEffect(() => {
    if (doc === null || !settings.wheelPageTurn) return undefined
    const element = viewerRef.current
    if (element === null) return undefined
    const onWheel = (event) => {
      if (event.ctrlKey || event.metaKey || event.altKey) return
      if (Date.now() < wheelLockRef.current) return
      const atTop = element.scrollTop <= 2
      const atBottom =
        element.scrollHeight - element.scrollTop - element.clientHeight <= 2
      if (event.deltaY > 0 && atBottom && pageIndex < pageCount - 1) {
        event.preventDefault()
        wheelLockRef.current = Date.now() + 1000
        goToPage(pageIndex + 1)
      } else if (event.deltaY < 0 && atTop && pageIndex > 0) {
        event.preventDefault()
        wheelLockRef.current = Date.now() + 1000
        goToPage(pageIndex - 1)
      }
    }
    element.addEventListener('wheel', onWheel, { passive: false })
    return () => element.removeEventListener('wheel', onWheel)
  }, [doc, goToPage, pageCount, pageIndex, settings.wheelPageTurn])

  const zoomStep = useCallback(
    (factor) => {
      const plan = planZoomStep(currentScale, factor)
      if (!plan.changed) {
        recordPerfCount('perf:unchanged', 1)
        setZoomMode('custom')
        setZoom(plan.scale)
        return
      }
      startPerfAction('zoom', pageIndexRef.current)
      setZoomMode('custom')
      setZoom(plan.scale)
    },
    [currentScale, startPerfAction],
  )

  const fitView = useCallback(() => {
    const base = pageModel === null ? null : modelBaseSize(pageModel)
    const nextScale = base === null
      ? currentScale
      : pageDisplayScale(base.width, viewerWidth, 'fit', zoom)
    const plan = planFitView(currentScale, nextScale, zoomMode)
    if (!plan.changed) {
      recordPerfCount('perf:unchanged', 1)
      if (plan.setFitMode) setZoomMode('fit')
      return
    }
    startPerfAction('zoom', pageIndex)
    setZoomMode('fit')
  }, [
    currentScale,
    pageIndex,
    pageModel,
    startPerfAction,
    viewerWidth,
    zoom,
    zoomMode,
  ])

  useEffect(() => {
    if (doc === null) return undefined
    const onKeyDown = (event) => {
      if (event.defaultPrevented || event.metaKey || event.ctrlKey || event.altKey) return
      if (regionEdit !== null || figureSelectMode) return
      if (isEditableTarget(event.target)) return
      const key = event.key.toLowerCase()
      if (event.key === 'Escape') {
        setActiveParagraph(null)
        setActiveEquation(null)
        setEquationSelectMode(false)
        setEquationRect(null)
        equationDragRef.current = null
        clearTextSelection()
        return
      }
      if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
        event.preventDefault()
        const element = viewerRef.current
        if (element !== null) {
          const amount = Math.max(80, Math.round(element.clientHeight * 0.85))
          element.scrollBy({
            top: event.key === 'ArrowDown' ? amount : -amount,
            behavior: 'smooth',
          })
        }
        return
      }
      if (!settings.keyboardPageTurn) return
      if (event.key === 'ArrowLeft' || key === 'a') {
        event.preventDefault()
        goToPage(pageIndex - 1)
      } else if (event.key === 'ArrowRight' || key === 'd') {
        event.preventDefault()
        goToPage(pageIndex + 1)
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [
    clearTextSelection, doc, regionEdit, figureSelectMode, goToPage, pageIndex,
    settings.keyboardPageTurn,
  ])

  // Ctrl/Cmd+F belongs to the open document rather than the browser page, but
  // not while the user is typing in a note, the glossary, or another editor.
  useEffect(() => {
    if (doc === null) return undefined
    const onKeyDown = (event) => {
      if (event.defaultPrevented) return
      if (!(event.ctrlKey || event.metaKey) || event.altKey || event.shiftKey) return
      if (String(event.key).toLowerCase() !== 'f') return
      if (isEditableTarget(event.target)) return
      event.preventDefault()
      openSearch()
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [doc, openSearch])

  const lineAtPoint = useCallback(
    (x, y) => {
      // `x`/`y` are pointer offsets inside the page box; the canonical model keeps
      // line boxes in page points, so convert once here.
      const scale = currentScale > 0 ? currentScale : 1
      const px = x / scale
      const py = y / scale
      return pageModel?.lines.find(
        (line) =>
          px >= line.x - 2 / scale &&
          px <= line.x + line.width + 2 / scale &&
          py >= line.top - 2 / scale &&
          py <= line.top + line.height + 2 / scale,
      )
    },
    [currentScale, pageModel],
  )

  const scrollToParagraph = useCallback(
    (paragraphId, model = pageModel) => {
      const paragraph = model?.paragraphs.find((item) => item.id === paragraphId)
      const root = viewerRef.current
      if (paragraph === undefined || root === null) return
      const pageElement = root.querySelector('.pmr-page')
      if (pageElement === null) return
      const rootRect = root.getBoundingClientRect()
      const pageRect = pageElement.getBoundingClientRect()
      const line = paragraph.lines[0]
      if (line === undefined) return
      const scale = currentScale > 0 ? currentScale : 1
      const target =
        root.scrollTop +
        (pageRect.top - rootRect.top) +
        line.top * scale +
        (line.height * scale) / 2 -
        root.clientHeight / 2
      root.scrollTo({ top: Math.max(0, target), behavior: 'smooth' })
    },
    [currentScale, pageModel],
  )

  const focusParagraph = useCallback(
    (paragraphId) => {
      if (activeParagraph === paragraphId) {
        setActiveParagraph(null)
        clearTextSelection()
        return
      }
      setActiveParagraph(paragraphId)
      setActiveEquation(null)
      clearTextSelection()
      scrollToParagraph(paragraphId)
    },
    [activeParagraph, clearTextSelection, scrollToParagraph],
  )

  const scrollToEquation = useCallback(
    (equation) => {
      const root = viewerRef.current
      if (root === null) return
      const pageElement = root.querySelector('.pmr-page')
      if (pageElement === null) return
      const scale = currentScale > 0 ? currentScale : 1
      const rootRect = root.getBoundingClientRect()
      const pageRect = pageElement.getBoundingClientRect()
      const top = equation.bbox[1] * scale
      const height = (equation.bbox[3] - equation.bbox[1]) * scale
      const target =
        root.scrollTop +
        (pageRect.top - rootRect.top) +
        top +
        height / 2 -
        root.clientHeight / 2
      root.scrollTo({ top: Math.max(0, target), behavior: 'smooth' })
    },
    [currentScale],
  )

  const focusEquation = useCallback(
    (equation) => {
      if (activeEquation === equation.id) {
        setActiveEquation(null)
        return
      }
      setActiveEquation(equation.id)
      setActiveParagraph(null)
      clearTextSelection()
      scrollToEquation(equation)
    },
    [activeEquation, clearTextSelection, scrollToEquation],
  )

  const equationAtPoint = useCallback(
    (x, y) =>
      equations.find(
        (equation) =>
          x >= equation.bbox[0] - 2 &&
          x <= equation.bbox[2] + 2 &&
          y >= equation.bbox[1] - 2 &&
          y <= equation.bbox[3] + 2,
      ),
    [equations],
  )

  const figureAtPoint = useCallback(
    (x, y) =>
      figures.find(
        (figure) =>
          x >= figure.bbox[0] - 2 &&
          x <= figure.bbox[2] + 2 &&
          y >= figure.bbox[1] - 2 &&
          y <= figure.bbox[3] + 2,
      ),
    [figures],
  )

  const commitPageOverrides = useCallback(
    (mutator) => {
      const meta = docRef.current
      if (meta === null) return
      const fingerprint = meta.fingerprint
      // The page model (and therefore paragraph ids) is about to change.
      // Cancel any in-flight translation and invalidate its epoch so late
      // responses cannot write results under the old p0/p1 ids.
      translationEpochRef.current += 1
      translationAbortRef.current?.abort()
      translationAbortRef.current = null
      setProgress(null)
      setBusyPages({})
      setPageTranslationState((previous) => {
        const next = {}
        for (const [key, value] of Object.entries(previous)) {
          if (value?.status !== 'loading') next[key] = value
        }
        return next
      })
      setEquationOverrides((previous) => {
        const pages = { ...(previous[fingerprint] ?? {}) }
        const current = pages[pageIndex] ?? {
          added: [],
          removed: [],
          figures: [],
          manualFigures: [],
        }
        const updated = mutator({
          v: 2,
          added: [...(current.added ?? [])],
          removed: [...(current.removed ?? [])],
          figures: [...(current.figures ?? [])],
          manualFigures: [...(current.manualFigures ?? [])],
        })
        const nextPages = { ...pages }
        if (
          updated.added.length === 0 &&
          updated.removed.length === 0 &&
          (updated.figures?.length ?? 0) === 0 &&
          (updated.manualFigures?.length ?? 0) === 0
        ) {
          delete nextPages[pageIndex]
        } else {
          nextPages[pageIndex] = updated
        }
        const next = { ...previous }
        if (Object.keys(nextPages).length === 0) delete next[fingerprint]
        else next[fingerprint] = nextPages
        return next
      })
      // A correction changes the model and the crops that point at it, never the
      // PDF pixels: the text items, the raw figure detection and the page raster
      // stay valid and are reused when the page is rebuilt.
      invalidateModel(meta, pageIndex)
      previewCacheRef.current.dropWhere(
        (entry) => entry.sessionId === meta.sessionId && entry.pageIndex === pageIndex,
      )
      recordPerfGauge('previewCacheBytes', previewCacheRef.current.stats().bytes)
      setTranslations((previous) => {
        if (!(pageIndex in previous)) return previous
        const next = { ...previous }
        delete next[pageIndex]
        return next
      })
      setPageTranslationState((previous) => {
        if (!(pageIndex in previous)) return previous
        const next = { ...previous }
        delete next[pageIndex]
        return next
      })
      setTranslationErrors((previous) => {
        if (!(pageIndex in previous)) return previous
        const next = { ...previous }
        delete next[pageIndex]
        return next
      })
      setActiveEquation(null)
      setModelRevision((value) => value + 1)
    },
    [pageIndex],
  )

  const addManualEquation = useCallback(
    (box) => {
      const model = pageModel
      if (model === null) return
      const atoms = Array.isArray(model.atoms) ? model.atoms : []
      const hasAtom = atoms.some((atom) => {
        if (atom.text.trim() === '') return false
        const centerX = (atom.x + atom.endX) / 2
        const centerY = (atom.y + atom.top + atom.bottom) / 3
        return centerX >= box[0] && centerX <= box[2] && centerY >= box[1] && centerY <= box[3]
      })
      if (!hasAtom) {
        notify(tt('equation.emptyRegion'), 'error')
        return
      }
      commitPageOverrides((previous) => ({
        ...previous,
        added: [
          ...previous.added.filter((entry) => overlapRatio(entry.bbox, box) <= 0.3),
          { bbox: box },
        ],
      }))
      notify(tt('equation.added'))
    },
    [commitPageOverrides, notify, pageModel, tt],
  )

  const removeEquation = useCallback(
    (equation) => {
      commitPageOverrides((previous) => {
        if (equation.detectionSource === 'manual') {
          return {
            ...previous,
            added: previous.added.filter(
              (entry) => !sameBox(entry.bbox, equation.manualBbox),
            ),
          }
        }
        return {
          ...previous,
          removed: [
            ...previous.removed.filter(
              (box) => overlapRatio(box, equation.bbox) <= 0.3,
            ),
            equation.bbox,
          ],
        }
      })
      notify(tt('equation.removed'))
    },
    [commitPageOverrides, notify, tt],
  )

  const removeFigure = useCallback(
    (figure) => {
      commitPageOverrides((previous) => ({
        ...previous,
        manualFigures: previous.manualFigures.filter((entry) =>
          figure.manualId
            ? entry.id !== figure.manualId
            : overlapRatio(entry.bbox, figure.bbox) <= 0.3,
        ),
        figures: [
          ...previous.figures.filter((box) => overlapRatio(box, figure.bbox) <= 0.3),
          figure.bbox,
        ],
      }))
      notify(tt(figure.kind === 'table' ? 'table.removed' : 'figure.removed'))
    },
    [commitPageOverrides, notify, tt],
  )

  const addManualFigure = useCallback(
    (box) => {
      const id = `m-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`
      // Re-boxing an existing automatic figure replaces it instead of adding a
      // second card over the same artwork.
      const replaced = figures.find(
        (figure) => figure.detectionSource !== 'manual' && overlapRatio(figure.bbox, box) > 0.5,
      )
      commitPageOverrides((previous) => ({
        ...previous,
        manualFigures: [
          ...previous.manualFigures,
          { id, bbox: box, ...(replaced === undefined ? {} : { replaces: replaced.bbox }) },
        ],
      }))
      notify(tt('figure.selected'))
    },
    [commitPageOverrides, figures, notify, tt],
  )

  const beginRegionEdit = useCallback(
    (block) => {
      setRegionEdit({ block, box: [...block.bbox] })
      setFigureSelectMode(false)
      setFigureRect(null)
      setEquationSelectMode(false)
      setEquationRect(null)
      equationDragRef.current = null
      figureDragRef.current = null
      setActiveEquation(block.id)
      setActiveParagraph(null)
      clearTextSelection()
      scrollToEquation(block)
    },
    [clearTextSelection, scrollToEquation],
  )

  const saveRegionEdit = useCallback(
    (box) => {
      if (regionEdit === null) return
      const block = regionEdit.block
      const isEquation = block.type === 'equation'
      if (isEquation && !pageModel?.atoms.some((atom) => atomInCrop(atom, box))) {
        notify(tt('equation.emptyRegion'), 'error')
        return
      }
      commitPageOverrides((previous) => {
        if (isEquation) {
          const added = [...previous.added]
          const index = added.findIndex((entry) => sameBox(entry.bbox, block.manualBbox))
          if (index >= 0) {
            const entry = added[index]
            added[index] = {
              ...entry,
              bbox: box,
              exact: true,
              replaces: entry.replaces ?? block.bbox,
            }
          } else {
            added.push({ bbox: box, exact: true, replaces: block.bbox })
          }
          return { ...previous, added }
        }
        const figure = block
        const manualFigures = [...previous.manualFigures]
        const index = manualFigures.findIndex((entry) =>
          figure.manualId
            ? entry.id === figure.manualId
            : figure.detectionSource === 'manual' && overlapRatio(entry.bbox, figure.bbox) > 0.5,
        )
        if (index >= 0) {
          manualFigures[index] = { ...manualFigures[index], bbox: box }
        } else {
          manualFigures.push({
            id: `m-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
            bbox: box,
            replaces: figure.bbox,
          })
        }
        return { ...previous, manualFigures }
      })
      setRegionEdit(null)
      notify(tt(isEquation ? 'equation.saved' : 'figure.saved'))
    },
    [commitPageOverrides, notify, pageModel, regionEdit, tt],
  )

  const restoreFigure = useCallback(
    (figure) => {
      commitPageOverrides((previous) => ({
        ...previous,
        manualFigures: previous.manualFigures.filter((entry) =>
          figure.manualId
            ? entry.id !== figure.manualId
            : overlapRatio(entry.bbox, figure.bbox) <= 0.3,
        ),
        figures: previous.figures.filter((box) => overlapRatio(box, figure.bbox) <= 0.3),
      }))
      notify(tt('equation.reset'))
    },
    [commitPageOverrides, notify, tt],
  )

  const resetPageEquations = useCallback(() => {
    commitPageOverrides(() => ({
      added: [],
      removed: [],
      figures: [],
      manualFigures: [],
    }))
    notify(tt('equation.reset'))
  }, [commitPageOverrides, notify, tt])

  const beginEquationSelection = useCallback(() => {
    if (equationSelectMode) {
      setEquationSelectMode(false)
      setEquationRect(null)
      equationDragRef.current = null
      return
    }
    setEquationSelectMode(true)
    setFigureSelectMode(false)
    setFigureRect(null)
    setRegionEdit(null)
    setActiveEquation(null)
    setActiveParagraph(null)
    clearTextSelection()
    notify(tt('equation.selectHint'))
  }, [clearTextSelection, equationSelectMode, notify, tt])

  const beginFigureSelection = useCallback(() => {
    if (figureSelectMode) {
      setFigureSelectMode(false)
      setFigureRect(null)
      figureDragRef.current = null
      return
    }
    setFigureSelectMode(true)
    setFigureRect(null)
    setEquationSelectMode(false)
    setEquationRect(null)
    setRegionEdit(null)
    setActiveEquation(null)
    setActiveParagraph(null)
    clearTextSelection()
    notify(tt('figure.selectHint'))
  }, [clearTextSelection, figureSelectMode, notify, tt])

  /**
   * Pointer position in page points. The page box is laid out in display pixels
   * while the canonical model keeps page-point boxes, so the conversion lives in
   * one place for every pointer-driven selection.
   */
  const pagePointFromEvent = useCallback(
    (event) => {
      const rect = event.currentTarget.getBoundingClientRect()
      const scale = currentScale > 0 ? currentScale : 1
      const width = pageSize !== null ? pageSize.width / scale : 612
      const height = pageSize !== null ? pageSize.height / scale : 792
      return {
        x: clamp((event.clientX - rect.left) / scale, 0, width),
        y: clamp((event.clientY - rect.top) / scale, 0, height),
      }
    },
    [currentScale, pageSize],
  )

  const onEquationPointerDown = useCallback(
    (event) => {
      if (!equationSelectMode || pageModel === null) return
      if (event.button !== 0) return
      event.preventDefault()
      const point = pagePointFromEvent(event)
      equationDragRef.current = { x0: point.x, y0: point.y }
      setEquationRect({ x0: point.x, y0: point.y, x1: point.x, y1: point.y })
      event.currentTarget.setPointerCapture?.(event.pointerId)
    },
    [equationSelectMode, pageModel, pagePointFromEvent],
  )

  const onEquationPointerMove = useCallback(
    (event) => {
      const drag = equationDragRef.current
      if (drag === null || pageModel === null) return
      const point = pagePointFromEvent(event)
      setEquationRect({ x0: drag.x0, y0: drag.y0, x1: point.x, y1: point.y })
    },
    [pageModel, pagePointFromEvent],
  )

  const onEquationPointerUp = useCallback(
    (event) => {
      const drag = equationDragRef.current
      if (drag === null || pageModel === null) return
      equationDragRef.current = null
      const point = pagePointFromEvent(event)
      const box = [
        Math.min(drag.x0, point.x),
        Math.min(drag.y0, point.y),
        Math.max(drag.x0, point.x),
        Math.max(drag.y0, point.y),
      ]
      setEquationRect(null)
      if (box[2] - box[0] < 6 || box[3] - box[1] < 4) {
        notify(tt('equation.tooSmall'), 'error')
        return
      }
      setEquationSelectMode(false)
      addManualEquation(box)
    },
    [addManualEquation, notify, pageModel, pagePointFromEvent, tt],
  )

  const autoScrollViewer = useCallback((clientX, clientY) => {
    const viewer = viewerRef.current
    if (viewer === null) return
    const rect = viewer.getBoundingClientRect()
    const margin = 38
    if (clientY < rect.top + margin) viewer.scrollTop -= 14
    else if (clientY > rect.bottom - margin) viewer.scrollTop += 14
    if (clientX < rect.left + margin) viewer.scrollLeft -= 14
    else if (clientX > rect.right - margin) viewer.scrollLeft += 14
  }, [])

  const onFigurePointerDown = useCallback(
    (event) => {
      if (!figureSelectMode || pageModel === null) return
      if (event.button !== 0) return
      event.preventDefault()
      const point = pagePointFromEvent(event)
      figureDragRef.current = { x0: point.x, y0: point.y }
      setFigureRect({ x0: point.x, y0: point.y, x1: point.x, y1: point.y })
      event.currentTarget.setPointerCapture?.(event.pointerId)
    },
    [figureSelectMode, pageModel, pagePointFromEvent],
  )

  const onFigurePointerMove = useCallback(
    (event) => {
      const drag = figureDragRef.current
      if (drag === null || pageModel === null) return
      const point = pagePointFromEvent(event)
      setFigureRect({ x0: drag.x0, y0: drag.y0, x1: point.x, y1: point.y })
      autoScrollViewer(event.clientX, event.clientY)
    },
    [autoScrollViewer, pageModel, pagePointFromEvent],
  )

  const onFigurePointerUp = useCallback(
    (event) => {
      const drag = figureDragRef.current
      if (drag === null || pageModel === null) return
      figureDragRef.current = null
      const point = pagePointFromEvent(event)
      const box = [
        Math.min(drag.x0, point.x),
        Math.min(drag.y0, point.y),
        Math.max(drag.x0, point.x),
        Math.max(drag.y0, point.y),
      ]
      setFigureRect(null)
      if (box[2] - box[0] < 8 || box[3] - box[1] < 8) {
        notify(tt('figure.tooSmall'), 'error')
        return
      }
      setFigureSelectMode(false)
      addManualFigure(box)
    },
    [addManualFigure, notify, pageModel, pagePointFromEvent, tt],
  )

  const handleTextMouseUp = useCallback(
    (event) => {
      const rect = event.currentTarget.getBoundingClientRect()
      const x = event.clientX - rect.left
      const y = event.clientY - rect.top
      const line = lineAtPoint(x, y)
      window.setTimeout(() => {
        const selected = window.getSelection()
        if (selected === null) return
        const text = selected.toString().replace(/\s+/g, ' ').trim()
        if (text !== '') {
          setSelection(text)
          setSelectionResult(null)
          if (line !== undefined) setActiveParagraph(line.paragraphId)
        }
      }, 0)
    },
    [lineAtPoint],
  )

  const handleTextClick = useCallback(
    (event) => {
      if ((window.getSelection()?.toString().trim() ?? '') !== '') return
      const rect = event.currentTarget.getBoundingClientRect()
      const x = (event.clientX - rect.left) / currentScale
      const y = (event.clientY - rect.top) / currentScale
      const equation = equationAtPoint(x, y)
      if (equation !== undefined) {
        setActiveParagraph(null)
        setActiveEquation((previous) => (previous === equation.id ? null : equation.id))
        return
      }
      const figure = figureAtPoint(x, y)
      if (figure !== undefined) {
        setActiveParagraph(null)
        setActiveEquation((previous) => (previous === figure.id ? null : figure.id))
        return
      }
      const line = lineAtPoint(event.clientX - rect.left, event.clientY - rect.top)
      if (line === undefined) {
        setActiveParagraph(null)
        setActiveEquation(null)
        return
      }
      setActiveEquation(null)
      if (activeParagraph === line.paragraphId) {
        setActiveParagraph(null)
        clearTextSelection()
      } else {
        setActiveParagraph(line.paragraphId)
      }
    },
    [activeParagraph, clearTextSelection, currentScale, equationAtPoint, figureAtPoint, lineAtPoint],
  )

  const saveNote = useCallback(() => {
    const text = noteText.trim()
    if (docFingerprint === '' || currentParagraph === undefined || text === '') {
      notify(tt('notes.selectFirst'), 'error')
      return
    }
    const note = {
      id: existingNote?.id ?? newNoteId(),
      doc: docFingerprint,
      pageIndex,
      paragraphId: currentParagraph.id,
      source: currentParagraph.text,
      sourceSnippet: currentParagraph.text.replace(/\s+/g, ' ').trim().slice(0, 180),
      // Canonical page points; older notes carry no unit and stored display pixels.
      anchorTop: currentParagraph.lines[0]?.top ?? null,
      anchorUnit: 'pt',
      text,
      updatedAt: Date.now(),
    }
    setNotes((previous) => {
      const index = previous.findIndex((entry) => entry.id === note.id)
      if (index < 0) return [...previous, note]
      const next = [...previous]
      next[index] = note
      return next
    })
    notify(tt('notes.saved'))
  }, [currentParagraph, docFingerprint, existingNote, noteText, notify, pageIndex, tt])

  const deleteNote = useCallback(
    (id, event) => {
      event?.stopPropagation?.()
      setNotes((previous) => previous.filter((note) => note.id !== id))
    },
    [],
  )

  const saveNotesToFile = useCallback(async () => {
    const meta = docRef.current
    if (meta === null) return
    if (docNotes.length === 0) {
      notify(tt('notes.noNotes'), 'error')
      return
    }
    const lines = [`# ${meta.name}`, '', `> ${tt('notes.title')} · ${new Date().toLocaleString()}`, '']
    for (const note of [...docNotes].sort((left, right) => left.pageIndex - right.pageIndex)) {
      lines.push(`## ${tt('page.short', { page: note.pageIndex + 1 })}`, '')
      if (note.source) lines.push(`> ${note.source.replace(/\s+/g, ' ')}`, '')
      lines.push(note.text, '')
    }
    try {
      const response = await saveNotes({
        directory: settings.saveDir,
        fileName: meta.name,
        markdown: lines.join('\n'),
      })
      notify(tt('notes.savedTo', { path: response.path }))
    } catch (error) {
      notify(`${tt('notes.saveFailed')}: ${error?.message ?? ''}`, 'error')
    }
  }, [docNotes, notify, settings.saveDir, tt])

  const scrollToOffset = useCallback(
    (top, model = pageModel, behavior = 'smooth') => {
      const root = viewerRef.current
      if (root === null || model === null) return
      const pageElement = root.querySelector('.pmr-page')
      if (pageElement === null) return
      const rootRect = root.getBoundingClientRect()
      const pageRect = pageElement.getBoundingClientRect()
      const target =
        root.scrollTop + (pageRect.top - rootRect.top) + top - root.clientHeight / 3
      root.scrollTo({ top: Math.max(0, target), behavior })
    },
    [pageModel],
  )

  /** Center one search rectangle (page points) in the viewer. */
  const scrollToPageRect = useCallback(
    (rect) => {
      const root = viewerRef.current
      if (root === null || rect === null || rect === undefined) return
      const pageElement = root.querySelector('.pmr-page')
      if (pageElement === null) return
      const rootRect = root.getBoundingClientRect()
      const pageRect = pageElement.getBoundingClientRect()
      const scale = currentScale > 0 ? currentScale : 1
      const target =
        root.scrollTop +
        (pageRect.top - rootRect.top) +
        rect.top * scale +
        (rect.height * scale) / 2 -
        root.clientHeight / 2
      const hitLeft = root.scrollLeft + pageRect.left - rootRect.left - root.clientLeft + rect.x * scale
      const left = searchScrollLeft(root.scrollLeft, root.clientWidth, hitLeft, rect.width * scale)
      root.scrollTo({ top: Math.max(0, target), left, behavior: 'smooth' })
    },
    [currentScale],
  )

  const jumpToSearchHit = useCallback(
    (page, hitIndex) => {
      const hit = page?.hits?.[hitIndex] ?? page?.hits?.[0]
      if (hit === undefined) return
      const highlightRects = Array.isArray(page.highlightRects)
        ? page.highlightRects
        : page.hits.map((entry) => entry.rects)
      setSearchHighlight({ pageIndex: page.pageIndex, focus: hitIndex, rects: highlightRects })
      const rect = hit.rects[0] ?? null
      if (page.pageIndex === pageIndex) {
        if (rect !== null) window.requestAnimationFrame(() => scrollToPageRect(rect))
        return
      }
      pendingSearchScrollRef.current = { pageIndex: page.pageIndex, rect }
      startPerfAction('page', page.pageIndex)
      setPageIndex(page.pageIndex)
    },
    [pageIndex, scrollToPageRect, startPerfAction],
  )

  // Landing on the target page is asynchronous (cached model or fresh render),
  // so the jump is completed once that page's model is on screen.
  useEffect(() => {
    const pending = pendingSearchScrollRef.current
    if (pending === null) return
    if (pageModel === null || pageModel.pageIndex !== pageIndex) return
    if (pending.pageIndex !== pageIndex) {
      pendingSearchScrollRef.current = null
      return
    }
    pendingSearchScrollRef.current = null
    if (pending.rect !== null) window.requestAnimationFrame(() => scrollToPageRect(pending.rect))
  }, [pageIndex, pageModel, scrollToPageRect])

  const clearReadingHistory = useCallback(async () => {
    const cleared = await clearReadingPositions()
    notify(
      cleared ? tt('settings.positionsCleared') : tt('settings.positionsClearFailed'),
      cleared ? 'info' : 'error',
    )
  }, [notify, tt])

  const focusNote = useCallback(
    (note) => {
      clearTextSelection()
      const root = viewerRef.current
      setReturnTarget({
        documentId: note.doc,
        pageIndex,
        scrollTop: root?.scrollTop ?? 0,
        paragraphId: activeParagraph,
      })
      const requestId = focusRequestIdRef.current + 1
      focusRequestIdRef.current = requestId
      const request = {
        documentId: note.doc,
        pageIndex: note.pageIndex,
        paragraphId: note.paragraphId,
        sourceSnippet: note.sourceSnippet ?? note.source ?? '',
        anchorTop: Number.isFinite(note.anchorTop) ? note.anchorTop : null,
        // Notes saved before the canonical model stored display pixels; newer ones
        // store page points. The unit decides whether the anchor needs scaling.
        anchorUnit: note.anchorUnit === 'pt' ? 'pt' : 'px',
        requestId,
      }
      pendingFocusRef.current = request
      pendingScrollRef.current = null
      setFocusRequest(request)
      if (note.pageIndex !== pageIndex) {
        setActiveParagraph(null)
        startPerfAction('page', note.pageIndex)
        setPageIndex(note.pageIndex)
      }
    },
    [activeParagraph, clearTextSelection, pageIndex, startPerfAction],
  )

  const applyReturnScroll = useCallback((target) => {
    const root = viewerRef.current
    if (root === null) return
    window.requestAnimationFrame(() => {
      root.scrollTo({ top: target.scrollTop, behavior: 'auto' })
      setActiveParagraph(target.paragraphId ?? null)
    })
  }, [])

  const returnToPrevious = useCallback(() => {
    const target = returnTarget
    if (target === null) return
    setReturnTarget(null)
    pendingFocusRef.current = null
    setFocusRequest(null)
    if (target.pageIndex === pageIndex) {
      pendingScrollRef.current = null
      applyReturnScroll(target)
    } else {
      pendingScrollRef.current = target
      setActiveParagraph(null)
      startPerfAction('page', target.pageIndex)
      setPageIndex(target.pageIndex)
    }
  }, [applyReturnScroll, pageIndex, returnTarget, startPerfAction])

  useEffect(() => {
    const request = pendingFocusRef.current
    if (request === null || pageModel === null || doc === null) return
    if (
      request.documentId !== pageModel.documentId ||
      request.pageIndex !== pageModel.pageIndex ||
      request.documentId !== doc.fingerprint ||
      request.pageIndex !== pageIndex
    ) {
      return
    }
    const paragraph = findParagraphByAnchor(
      pageModel.paragraphs,
      request.paragraphId,
      request.sourceSnippet,
    )
    if (paragraph !== undefined) {
      setActiveParagraph(paragraph.id)
      window.requestAnimationFrame(() => {
        if (pendingFocusRef.current?.requestId !== request.requestId) return
        scrollToParagraph(paragraph.id, pageModel)
        pendingFocusRef.current = null
        setFocusRequest(null)
      })
      return
    }
    // A page-point anchor needs the display scale; a legacy anchor was already
    // saved in display pixels and must be used as it is.
    if (request.anchorTop !== null) {
      const anchorTop = request.anchorUnit === 'pt' ? request.anchorTop * currentScale : request.anchorTop
      scrollToOffset(anchorTop, pageModel)
    }
    if (pendingFocusRef.current?.requestId === request.requestId) {
      pendingFocusRef.current = null
      setFocusRequest(null)
      notify(tt('notes.notFound'), 'error')
    }
  }, [
    currentScale,
    doc,
    focusRequest,
    notify,
    pageIndex,
    pageModel,
    scrollToOffset,
    scrollToParagraph,
    tt,
  ])

  useEffect(() => {
    const target = pendingScrollRef.current
    if (target === null || pageModel === null || doc === null) return
    if (
      target.documentId !== pageModel.documentId ||
      target.pageIndex !== pageModel.pageIndex ||
      target.documentId !== doc.fingerprint
    ) {
      return
    }
    pendingScrollRef.current = null
    applyReturnScroll(target)
  }, [applyReturnScroll, doc, pageModel])

  useEffect(() => {
    setReturnTarget(null)
  }, [docFingerprint])

  const setTranslationFor = useCallback((targetPage, entry, value) => {
    const { id, paragraph } = entry
    const parts =
      paragraph.block?.paragraph?.emphasizedText === undefined
        ? undefined
        : readBoldText(value).map((part) => ({
            ...part,
            text: restorePlaceholders(part.text, paragraph.placeholders),
          }))
    const text =
      parts === undefined
        ? restorePlaceholders(value, paragraph.placeholders)
        : parts.map((part) => part.text).join('')
    setTranslations((previous) => ({
      ...previous,
      [targetPage]: {
        ...(previous[targetPage] ?? {}),
        [id]: { text, parts },
      },
    }))
    setTranslationErrors((previous) => {
      const page = previous[targetPage]
      if (page === undefined || page[id] === undefined) return previous
      const nextPage = { ...page }
      delete nextPage[id]
      const next = { ...previous, [targetPage]: nextPage }
      if (Object.keys(nextPage).length === 0) delete next[targetPage]
      return next
    })
  }, [])

  const setTranslationError = useCallback((targetPage, id, message) => {
    setTranslationErrors((previous) => ({
      ...previous,
      [targetPage]: { ...(previous[targetPage] ?? {}), [id]: message },
    }))
  }, [])

  const clearTranslationError = useCallback((targetPage, id) => {
    setTranslationErrors((previous) => {
      const page = previous[targetPage]
      if (page === undefined || page[id] === undefined) return previous
      const nextPage = { ...page }
      delete nextPage[id]
      const next = { ...previous, [targetPage]: nextPage }
      if (Object.keys(nextPage).length === 0) delete next[targetPage]
      return next
    })
  }, [])

  const translatePageInternal = useCallback(
    async (targetPage, targetParagraphs, options = {}) => {
      const signal = options.signal
      const force = options.force === true
      const epoch = translationEpochRef.current
      const targetLanguage = settings.targetLanguage
      const selectionKey = translationSelectionKey ?? 'default'
      const usable = targetParagraphs.filter((paragraph) => paragraph.text.trim() !== '')
      if (epoch !== translationEpochRef.current) return false
      if (usable.length === 0) {
        setPageTranslationState((previous) => ({
          ...previous,
          [targetPage]: { status: 'empty' },
        }))
        return false
      }
      if (signal?.aborted) return false
      setBusyPages((previous) => ({ ...previous, [targetPage]: true }))
      setPageTranslationState((previous) => ({
        ...previous,
        [targetPage]: { status: 'loading' },
      }))
      let applied = 0
      let failed = 0
      try {
        const entries = usable.map((paragraph) => ({
          id: paragraph.id,
          text: paragraph.translateText || paragraph.text,
          paragraph,
        }))
        const batches = makeBatches(entries, 5, 3800)
        for (const batch of batches) {
          if (signal?.aborted || epoch !== translationEpochRef.current) {
            throw new DOMException('Aborted', 'AbortError')
          }
          const pending = []
          for (const entry of batch) {
            const key = `${targetLanguage}\u0000${selectionKey}\u0000${glossaryKeyValue}\u0000${entry.text}`
            if (!force) {
              const cached = translationCacheRef.current.get(key)
              if (cached !== undefined) {
                setTranslationFor(targetPage, entry, cached)
                applied += 1
                continue
              }
            }
            pending.push({ entry, key })
          }
          if (pending.length === 0) continue
          const response = await translateSegments(
            {
              targetLanguage,
              sourceLanguage: 'auto',
              glossary,
              segments: pending.map(({ entry }) => ({ id: entry.id, text: entry.text })),
              modelSelection: settings.translationSelection,
              refresh: force,
            },
            signal,
          )
          if (epoch !== translationEpochRef.current) return false
          const byId = new Map(
            (Array.isArray(response.translations) ? response.translations : []).map((item) => [
              item.id,
              item,
            ]),
          )
          for (const { entry, key } of pending) {
            const item = byId.get(entry.id)
            if (item === undefined || item.error === 'placeholder') {
              failed += 1
              setTranslationError(
                targetPage,
                entry.id,
                tt('error.placeholder'),
              )
              continue
            }
            const text = typeof item.text === 'string' ? item.text : entry.text
            translationCacheRef.current.set(key, text)
            setTranslationFor(targetPage, entry, text)
            applied += 1
          }
        }
        if (epoch !== translationEpochRef.current) return false
        setPageTranslationState((previous) => ({
          ...previous,
          [targetPage]:
            failed > 0
              ? { status: 'error', error: tt('panel.placeholderFailed', { count: failed }) }
              : { status: 'done' },
        }))
        return failed === 0
      } catch (error) {
        if (epoch !== translationEpochRef.current) return false
        if (signal?.aborted || isAbort(error)) {
          setPageTranslationState((previous) => ({
            ...previous,
            [targetPage]: { status: applied > 0 ? 'done' : 'idle' },
          }))
          return false
        }
        setPageTranslationState((previous) => ({
          ...previous,
          [targetPage]: { status: 'error', error: error?.message ?? tt('error.translate') },
        }))
        throw error
      } finally {
        if (epoch === translationEpochRef.current) {
          setBusyPages((previous) => {
            const next = { ...previous }
            delete next[targetPage]
            return next
          })
        }
      }
    },
    [
      glossary,
      glossaryKeyValue,
      setTranslationError,
      setTranslationFor,
      settings.targetLanguage,
      translationSelectionKey,
      tt,
    ],
  )

  const translateCurrentPage = useCallback(() => {
    if (!pageModel || readingUnits.length === 0 || pageBusy) return
    translationAbortRef.current?.abort()
    const controller = new AbortController()
    translationAbortRef.current = controller
    setProgress(null)
    translatePageInternal(pageIndex, readingUnits, {
      force: hasPageTranslation,
      signal: controller.signal,
    })
      .catch((error) => {
        if (!controller.signal.aborted && !isAbort(error)) {
          notify(`${tt('error.translate')}: ${error?.message ?? ''}`, 'error')
        }
      })
      .finally(() => {
        if (translationAbortRef.current === controller) translationAbortRef.current = null
      })
  }, [
    hasPageTranslation,
    notify,
    pageBusy,
    pageIndex,
    pageModel,
    readingUnits,
    translatePageInternal,
    tt,
  ])

  useEffect(() => {
    if (
      doc === null || pageBusy || paragraphs.length === 0 ||
      regionEdit !== null || figureSelectMode || equationSelectMode ||
      settingsOpen || exportOpen || skillsOpen || searchOverlayOpen
    ) return undefined

    const onKeyDown = (event) => {
      if (
        event.defaultPrevented || isEditableTarget(event.target) ||
        translationKeyFromEvent(event) !== settings.translationKey
      ) return
      event.preventDefault()
      translateCurrentPage()
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [
    doc, pageBusy, paragraphs.length, regionEdit, figureSelectMode, equationSelectMode,
    settingsOpen, exportOpen, skillsOpen, searchOverlayOpen, translateCurrentPage,
    settings.translationKey,
  ])

  const retryUnit = useCallback(
    (unit) => {
      if (!pageModel || pageBusy || unit === undefined) return
      translationAbortRef.current?.abort()
      const controller = new AbortController()
      translationAbortRef.current = controller
      clearTranslationError(pageIndex, unit.id)
      translatePageInternal(pageIndex, [unit], {
        force: true,
        signal: controller.signal,
      })
        .catch((error) => {
          if (!controller.signal.aborted && !isAbort(error)) {
            notify(`${tt('error.translate')}: ${error?.message ?? ''}`, 'error')
          }
        })
        .finally(() => {
          if (translationAbortRef.current === controller) translationAbortRef.current = null
        })
    },
    [
      clearTranslationError,
      notify,
      pageBusy,
      pageIndex,
      pageModel,
      translatePageInternal,
      tt,
    ],
  )

  const getPageModel = useCallback(async (targetPage) => {
    const meta = docRef.current
    if (meta === null) return { blocks: [], paragraphs: [] }
    const cached = readModel(meta, targetPage)
    if (cached !== undefined) return cached
    const page = await meta.pdf.getPage(targetPage + 1)
    const library = await loadPdfJs()
    const base = page.getViewport({ scale: 1 })
    // Same caches as the viewer: a page already parsed for display is reused here,
    // and a page parsed here is shown without a second extraction.
    const [textContent, figures] = await Promise.all([
      pageTextContent(meta, targetPage, page),
      pageFigureRegions(meta, targetPage, page, library, base),
    ])
    if (docRef.current !== meta) return { blocks: [], paragraphs: [] }
    const model = buildPageModel(library, textContent, base, {
      pageIndex: targetPage,
      figures,
      overrides: pageOverridesFor(
        equationOverridesRef.current,
        meta.fingerprint,
        targetPage,
      ),
    })
    model.documentId = meta.fingerprint
    model.pageIndex = targetPage
    writeModel(meta, targetPage, model)
    return model
  }, [])

  const stopTranslation = useCallback(() => {
    translationAbortRef.current?.abort()
    setProgress(null)
  }, [])

  const translateAll = useCallback(async () => {
    const meta = docRef.current
    if (meta === null || progress?.running) return
    translationAbortRef.current?.abort()
    const controller = new AbortController()
    translationAbortRef.current = controller
    const epoch = translationEpochRef.current
    setProgress({ running: true, done: 0, total: meta.numPages })
    try {
      for (let index = 0; index < meta.numPages; index += 1) {
        if (controller.signal.aborted || epoch !== translationEpochRef.current) break
        setProgress({ running: true, done: index, total: meta.numPages })
        const model = await getPageModel(index)
        if (controller.signal.aborted || epoch !== translationEpochRef.current) break
        const composed = composeReading(model)
        if (composed.units.length > 0) {
          await translatePageInternal(index, composed.units, { signal: controller.signal })
        }
        if (epoch !== translationEpochRef.current) break
        setProgress({ running: true, done: index + 1, total: meta.numPages })
      }
      if (controller.signal.aborted) notify(tt('toast.cancelled'))
    } catch (error) {
      if (!controller.signal.aborted && !isAbort(error)) {
        notify(`${tt('error.translate')}: ${error?.message ?? ''}`, 'error')
      }
    } finally {
      if (translationAbortRef.current === controller) translationAbortRef.current = null
      if (epoch === translationEpochRef.current) setProgress(null)
    }
  }, [getPageModel, notify, progress?.running, translatePageInternal, tt])

  const translateSelection = useCallback(async () => {
    const source = selection.trim()
    if (source === '') return
    const epoch = translationEpochRef.current
    const targetLanguage = settings.targetLanguage
    selectionAbortRef.current?.abort()
    const controller = new AbortController()
    selectionAbortRef.current = controller
    setSelectionResult({ status: 'loading', source })
    try {
      const response = await translateSegments(
        {
          targetLanguage,
          sourceLanguage: 'auto',
          glossary,
          segments: [{ id: 'selection', text: source }],
          modelSelection: settings.translationSelection,
          refresh: false,
        },
        controller.signal,
      )
      const text = response.translations?.[0]?.text ?? ''
      if (!controller.signal.aborted && epoch === translationEpochRef.current) {
        setSelectionResult({ status: 'done', source, text })
        setRightOpen(true)
      }
    } catch (error) {
      if (
        !controller.signal.aborted &&
        !isAbort(error) &&
        epoch === translationEpochRef.current
      ) {
        setSelectionResult({
          status: 'error',
          source,
          error: error?.message ?? tt('selection.failed'),
        })
      }
    } finally {
      if (selectionAbortRef.current === controller) selectionAbortRef.current = null
    }
  }, [glossary, selection, settings.targetLanguage, settings.translationSelection, tt])

  const copyText = useCallback(
    async (text) => {
      try {
        await navigator.clipboard.writeText(text)
        notify(tt('toast.copied'))
      } catch {
        window.prompt(tt('action.copy'), text)
      }
    },
    [notify, tt],
  )

  const copyPage = useCallback(
    (translatedOnly) => {
      const parts = []
      for (const block of readingBlocks) {
        if (block.type === 'authors') {
          const people = block.authors.map((author) => {
            const translatedAffiliation =
              translatedOnly && author.affiliationId
                ? pageTranslation[author.affiliationId]?.text
                : undefined
            return [
              `${author.name}${author.marks ? ` ${author.marks}` : ''}`,
              translatedAffiliation || author.affiliation,
              author.email,
            ]
              .filter(Boolean)
              .join(' · ')
          })
          if (people.length > 0) parts.push(people.join('\n'))
          continue
        }
        if (block.type === 'equation') {
          if (!translatedOnly && block.text) parts.push(block.text)
          continue
        }
        if (block.type === 'figure') continue
        const translated = block.translationId
          ? pageTranslation[block.translationId]?.text
          : undefined
        const value = translatedOnly ? translated : block.text ?? block.paragraph?.text
        if (value) parts.push(value)
      }
      if (parts.length === 0) {
        notify(tt(translatedOnly ? 'toast.noTranslation' : 'toast.noText'), 'error')
        return
      }
      copyText(parts.join('\n\n'))
    },
    [copyText, notify, pageTranslation, readingBlocks, tt],
  )

  const clearCache = useCallback(() => {
    translationCacheRef.current.clear()
    setTranslations({})
    setPageTranslationState({})
    setTranslationErrors({})
    notify(tt('toast.cacheCleared'))
  }, [notify, tt])

  const collectPages = useCallback(async () => {
    const meta = docRef.current
    if (meta === null) return []
    const pages = []
    for (let index = 0; index < meta.numPages; index += 1) {
      // One canonical model per page, with the same LRU bound as the viewer, so a
      // long document cannot pin every page in memory for chat or export.
      const model = await getPageModel(index)
      if (docRef.current !== meta) return []
      if ((model.blocks?.length ?? 0) > 0) {
        pages.push({ index, model, blocks: model.blocks, paragraphs: model.paragraphs })
      }
    }
    return pages
  }, [getPageModel])

  const buildChatContext = useCallback(
    async (scope) => {
      const meta = docRef.current
      if (meta === null) return { text: '', label: '' }
      const cacheKey = `${meta.fingerprint}:${scope}:${scope === 'page' ? pageIndex : 'all'}`
      const cached = chatContextCacheRef.current.get(cacheKey)
      if (cached !== undefined) return cached

      let pages = []
      let label = ''
      if (scope === 'document') {
        pages = await collectPages()
        label = '全文'
      } else {
        const indices = [pageIndex - 1, pageIndex, pageIndex + 1].filter(
          (index) => index >= 0 && index < meta.numPages,
        )
        for (const index of indices) {
          const model = await getPageModel(index)
          if ((model.blocks?.length ?? 0) > 0) {
            pages.push({ index, blocks: model.blocks, paragraphs: model.paragraphs })
          }
        }
        label = `第 ${pageIndex + 1} 页及相邻页`
      }

      const text = pages
        .map((page) => {
          const content = (page.blocks ?? []).map((block) =>
            block.type === 'equation'
              ? `[${tt('equation.context', { number: block.equationNumber ?? '' })}] ${block.text}`
              : block.text,
          )
          return `[Page ${page.index + 1}]\n${content.join('\n\n')}`
        })
        .join('\n\n')
      const clipped =
        text.length > 22000
          ? `${text.slice(0, 16000)}\n\n[... context truncated ...]\n\n${text.slice(-5600)}`
          : text
      const value = { text: clipped, label }
      chatContextCacheRef.current.set(cacheKey, value)
      return value
    },
    [collectPages, getPageModel, pageIndex, tt],
  )

  const sendChat = useCallback(
    async (suggestion) => {
      if (chatBusy || docRef.current === null) return
      const question = String(suggestion ?? chatInput).trim()
      if (question === '') return
      const history = chatMessages
        .filter((message) => message.error !== true)
        .slice(-8)
        .map((message) => ({ role: message.role, content: message.content }))
      chatAbortRef.current?.abort()
      const controller = new AbortController()
      chatAbortRef.current = controller
      setChatError('')
      setChatInput('')
      setChatMessages((previous) => [...previous, { role: 'user', content: question }])
      setChatBusy(true)
      setChatStatus('reading')
      try {
        const context = await buildChatContext(chatScope)
        if (controller.signal.aborted) return
        if (context.text.trim() === '') {
          throw new Error(tt('reading.noContext'))
        }
        setChatStatus('thinking')
        const response = await chatWithPaper(
          {
            question,
            history,
            context: context.text,
            contextLabel: context.label,
            skill: skill === null ? undefined : { name: skill.name, content: skill.content },
            modelSelection: settings.chatSelection,
            maxTokens: settings.chatMaxTokens,
          },
          controller.signal,
        )
        if (controller.signal.aborted) return
        setChatMessages((previous) => [
          ...previous,
          { role: 'assistant', content: response.answer, truncated: response.truncated === true },
        ])
      } catch (error) {
        if (!controller.signal.aborted && !isAbort(error)) {
          setChatError(error?.message ?? tt('reading.failed'))
        }
      } finally {
        if (chatAbortRef.current === controller) chatAbortRef.current = null
        setChatBusy(false)
        setChatStatus('')
      }
    },
    [
      buildChatContext,
      chatBusy,
      chatInput,
      chatMessages,
      chatScope,
      settings.chatSelection,
      settings.chatMaxTokens,
      skill,
      tt,
    ],
  )

  const stopChat = useCallback(() => {
    chatAbortRef.current?.abort()
    setChatBusy(false)
    setChatStatus('')
  }, [])

  const clearChat = useCallback(() => {
    chatAbortRef.current?.abort()
    chatAbortRef.current = null
    setChatMessages([])
    setChatError('')
    setChatBusy(false)
    setChatStatus('')
  }, [])

  const openSkillPicker = useCallback(async () => {
    setSkillsOpen(true)
    setSkillError('')
    if (skillList.length > 0 || skillsLoading) return
    setSkillsLoading(true)
    try {
      const payload = await listSkills()
      setSkillList(Array.isArray(payload.skills) ? payload.skills : [])
    } catch (error) {
      setSkillError(error?.message ?? tt('skills.failed'))
    } finally {
      setSkillsLoading(false)
    }
  }, [skillList.length, skillsLoading, tt])

  const chooseSkill = useCallback(
    async (name) => {
      if (chatBusy) return
      setSkillError('')
      try {
        const payload = await loadSkill(name)
        setSkill({
          name: payload.name,
          description: payload.description ?? '',
          content: payload.content ?? '',
        })
        setSkillsOpen(false)
      } catch (error) {
        setSkillError(error?.message ?? tt('skills.failed'))
      }
    },
    [chatBusy, tt],
  )

  const importSkillFile = useCallback(
    async (event) => {
      const file = event.target.files?.[0]
      event.target.value = ''
      if (file === undefined) return
      try {
        const content = (await file.text()).trim()
        if (content === '') throw new Error(tt('skills.emptyFile'))
        setSkill({
          name: file.name.replace(/\.(md|txt|markdown)$/i, ''),
          description: tt('skills.localFile'),
          content: content.slice(0, 20000),
        })
        setSkillsOpen(false)
        setSkillError('')
      } catch (error) {
        setSkillError(error?.message ?? tt('skills.failed'))
      }
    },
    [tt],
  )

  const removeSkill = useCallback(() => {
    setSkill(null)
    setSkillError('')
  }, [])

  useEffect(() => {
    if (rightTab !== 'reading') return
    chatEndRef.current?.scrollIntoView({ block: 'end', behavior: 'smooth' })
  }, [chatBusy, chatMessages, rightTab])

  const renderExportImages = useCallback(async (meta, pages) => {
    const images = new Map()
    for (const page of pages) {
      const pageBlocks = (page.blocks ?? []).filter(
        (block) => block.type === 'equation' || block.type === 'figure',
      )
      if (pageBlocks.length === 0) continue
      let pdfPage
      try {
        pdfPage = await meta.pdf.getPage(page.index + 1)
      } catch {
        continue
      }
      for (const block of pageBlocks) {
        try {
          const cropBox = regionCropBox(block)
          const result = await renderEquationCrop(pdfPage, cropBox, {
            displayWidth: Math.min(
              1400,
              Math.max(320, (cropBox[2] - cropBox[0]) * 3),
            ),
            devicePixelRatio: 2,
            maxPixels: 8000000,
            maxScale: 6,
          })
          images.set(`${page.index}:${block.id}`, result)
        } catch {
          // The text fallback keeps the export complete when a crop fails.
        }
      }
    }
    return images
  }, [])

  const exportMarkdown = useCallback(async () => {
    const meta = docRef.current
    if (meta === null) return
    setExportOpen(false)
    const pages = await collectPages()
    if (pages.length === 0) {
      notify(tt('error.exportEmpty'), 'error')
      return
    }
    const lines = [
      `# ${meta.name}`,
      '',
      `> ${tt('export.generated')} · ${new Date().toLocaleString()} · ${settings.targetLanguage}`,
      '',
    ]
    for (const page of pages) {
      lines.push(`## ${tt('page.short', { page: page.index + 1 })}`, '')
      const reading = page.model ? composeReading(page.model) : { blocks: page.blocks ?? [] }
      for (const block of reading.blocks) {
        if (block.type === 'title') {
          lines.push(`### ${block.text}`, '')
          const translated = translations[page.index]?.[block.translationId]?.text
          if (translated) lines.push(translated, '')
          continue
        }
        if (block.type === 'authors') {
          lines.push(`**${tt('reading.authors')}**`, '')
          lines.push(
            block.authors
              .map((author) => exportAuthorLine(author, translations[page.index]))
              .join('  \n'),
            '',
          )
          continue
        }
        if (block.type === 'abstract' || block.type === 'keywords') {
          const label =
            block.type === 'abstract' ? tt('reading.abstract') : tt('reading.keywords')
          if (block.showLabel !== false) lines.push(`**${label}**`, '')
          lines.push(`> ${block.text}`, '')
          const translated = translations[page.index]?.[block.translationId]?.text
          if (translated) lines.push(translated, '')
          continue
        }
        if (block.type === 'equation') {
          if (block.equationNumber) {
            lines.push(`**${tt('equation.label')} ${block.equationNumber}**`, '')
          }
          lines.push('```', block.text, '```', '')
          continue
        }
        if (block.type === 'figure') {
          const isTable = block.kind === 'table'
          const label = isTable
            ? block.tableNumber
              ? tt('table.numbered', { number: block.tableNumber })
              : tt('table.unnumbered')
            : block.figureNumber
              ? tt('figure.numbered', { number: block.figureNumber })
              : tt('figure.unnumbered')
          lines.push(`**${label}**`, '')
          const labels = (block.labels ?? [])
            .map((line) => line.text)
            .filter((text) => text !== '')
          if (labels.length > 0) {
            lines.push(
              `${tt(isTable ? 'table.labelsInline' : 'figure.labelsInline')}`,
              '',
              ...labels.map((text) => `- ${text}`),
              '',
            )
          }
          continue
        }
        const paragraph = block.paragraph
        if (paragraph === undefined) continue
        const translated = translations[page.index]?.[block.translationId ?? paragraph.id]?.text
        lines.push(`> ${paragraph.text.replace(/\s+/g, ' ')}`, '')
        if (translated) lines.push(translated, '')
      }
    }
    const filename = `${baseName(meta.name)}-bilingual.md`
    downloadBlob(lines.join('\n'), filename, 'text/markdown;charset=utf-8')
    notify(tt('toast.exported', { name: filename }))
  }, [collectPages, notify, settings.targetLanguage, translations, tt])

  const exportBundle = useCallback(async () => {
    const meta = docRef.current
    if (meta === null) return
    setExportOpen(false)
    notify(tt('toast.exporting'))
    const pages = await collectPages()
    if (pages.length === 0) {
      notify(tt('error.exportEmpty'), 'error')
      return
    }
    const images = await renderExportImages(meta, pages)
    const lines = [
      `# ${meta.name}`,
      '',
      `> ${tt('export.generated')} · ${new Date().toLocaleString()} · ${settings.targetLanguage}`,
      '',
    ]
    const files = []
    for (const page of pages) {
      lines.push(`## ${tt('page.short', { page: page.index + 1 })}`, '')
      const reading = page.model ? composeReading(page.model) : { blocks: page.blocks ?? [] }
      for (const block of reading.blocks) {
        if (block.type === 'title') {
          lines.push(`### ${block.text}`, '')
          const translated = translations[page.index]?.[block.translationId]?.text
          if (translated) lines.push(translated, '')
          continue
        }
        if (block.type === 'authors') {
          lines.push(`**${tt('reading.authors')}**`, '')
          lines.push(
            block.authors
              .map((author) => exportAuthorLine(author, translations[page.index]))
              .join('  \n'),
            '',
          )
          continue
        }
        if (block.type === 'abstract' || block.type === 'keywords') {
          const label =
            block.type === 'abstract' ? tt('reading.abstract') : tt('reading.keywords')
          if (block.showLabel !== false) lines.push(`**${label}**`, '')
          lines.push(`> ${block.text}`, '')
          const translated = translations[page.index]?.[block.translationId]?.text
          if (translated) lines.push(translated, '')
          continue
        }
        if (block.type === 'equation') {
          const image = images.get(`${page.index}:${block.id}`)
          const label = block.equationNumber
            ? `${tt('equation.label')} ${block.equationNumber}`
            : tt('equation.unnumbered')
          if (image !== undefined) {
            const name = `equations/${block.id}.png`
            files.push({ name, data: dataUrlToBytes(image.dataUrl) })
            lines.push(`![${label}](${name})`, '')
          } else {
            lines.push(`**${label}**`, '', '```', block.text, '```', '')
          }
          continue
        }
        if (block.type === 'figure') {
          const image = images.get(`${page.index}:${block.id}`)
          const isTable = block.kind === 'table'
          const label = isTable
            ? block.tableNumber
              ? tt('table.numbered', { number: block.tableNumber })
              : tt('table.unnumbered')
            : block.figureNumber
              ? tt('figure.numbered', { number: block.figureNumber })
              : tt('figure.unnumbered')
          if (image !== undefined) {
            const name = `figures/${block.id}.png`
            files.push({ name, data: dataUrlToBytes(image.dataUrl) })
            lines.push(`![${label}](${name})`, '')
          }
          const labels = (block.labels ?? [])
            .map((line) => line.text)
            .filter((text) => text !== '')
          if (labels.length > 0) {
            lines.push(
              `${tt(isTable ? 'table.labelsInline' : 'figure.labelsInline')}`,
              '',
              ...labels.map((text) => `- ${text}`),
              '',
            )
          }
          continue
        }
        const paragraph = block.paragraph
        if (paragraph === undefined) continue
        const translated = translations[page.index]?.[block.translationId ?? paragraph.id]?.text
        lines.push(`> ${paragraph.text.replace(/\s+/g, ' ')}`, '')
        if (translated) lines.push(translated, '')
      }
    }
    const markdown = lines.join('\n')
    files.unshift({ name: `${baseName(meta.name)}-bilingual.md`, data: markdown })
    const zip = createZip(files)
    const filename = `${baseName(meta.name)}-bilingual.zip`
    downloadBlob(new Blob([zip], { type: 'application/zip' }), filename, 'application/zip')
    notify(tt('toast.exported', { name: filename }))
  }, [collectPages, notify, renderExportImages, settings.targetLanguage, translations, tt])

  const exportHtml = useCallback(async () => {
    const meta = docRef.current
    if (meta === null) return
    setExportOpen(false)
    notify(tt('toast.exporting'))
    const pages = await collectPages()
    if (pages.length === 0) {
      notify(tt('error.exportEmpty'), 'error')
      return
    }
    const images = await renderExportImages(meta, pages)
    const body = pages
      .map((page) => {
        const reading = page.model ? composeReading(page.model) : { blocks: page.blocks ?? [] }
        const content = reading.blocks
          .map((block) => {
            if (block.type === 'title') {
              const translated = translations[page.index]?.[block.translationId]?.text
              return `<div class="paper-title"><div class="src">${escapeHtml(block.text)}</div>${
                translated ? `<div class="tr">${escapeHtml(translated)}</div>` : ''
              }</div>`
            }
            if (block.type === 'authors') {
              const people = block.authors
                .map((author) => {
                  const translated = author.affiliationId
                    ? translations[page.index]?.[author.affiliationId]?.text
                    : undefined
                  const showTranslation =
                    typeof translated === 'string' &&
                    translated.trim() !== '' &&
                    translated !== author.affiliation
                  return [
                    `${escapeHtml(author.name)}${
                      author.marks !== ''
                        ? `<sup>${escapeHtml(author.marks)}</sup>`
                        : ''
                    }`,
                    escapeHtml(author.affiliation),
                    showTranslation
                      ? `<span class="aff-tr">${escapeHtml(translated)}</span>`
                      : '',
                    escapeHtml(author.email),
                  ]
                    .filter(Boolean)
                    .join(' · ')
                })
                .join(' · ')
              return `<div class="authors"><strong>${escapeHtml(
                tt('reading.authors'),
              )}</strong><div>${people}</div></div>`
            }
            if (block.type === 'abstract' || block.type === 'keywords') {
              const label =
                block.type === 'abstract'
                  ? tt('reading.abstract')
                  : tt('reading.keywords')
              const translated = translations[page.index]?.[block.translationId]?.text
              return `<div class="card">${
                block.showLabel !== false ? `<strong>${escapeHtml(label)}</strong>` : ''
              }<div class="src">${escapeHtml(block.text)}</div>${
                translated ? `<div class="tr">${escapeHtml(translated)}</div>` : ''
              }</div>`
            }
            if (block.type === 'equation') {
              const image = images.get(`${page.index}:${block.id}`)
              const label = block.equationNumber
                ? `${tt('equation.label')} ${block.equationNumber}`
                : tt('equation.unnumbered')
              const preview =
                image !== undefined
                  ? `<img src="${image.dataUrl}" alt="${escapeHtml(label)}">`
                  : `<pre>${escapeHtml(block.text)}</pre>`
              return `<figure class="equation">${preview}<figcaption>${escapeHtml(label)}</figcaption></figure>`
            }
            if (block.type === 'figure') {
              const image = images.get(`${page.index}:${block.id}`)
              const isTable = block.kind === 'table'
              const label = isTable
                ? block.tableNumber
                  ? tt('table.numbered', { number: block.tableNumber })
                  : tt('table.unnumbered')
                : block.figureNumber
                  ? tt('figure.numbered', { number: block.figureNumber })
                  : tt('figure.unnumbered')
              const preview =
                image !== undefined
                  ? `<img src="${image.dataUrl}" alt="${escapeHtml(label)}">`
                  : ''
              const labels = (block.labels ?? [])
                .map((line) => `<li>${escapeHtml(line.text)}</li>`)
                .join('')
              return `<figure class="figure">${preview}<figcaption>${escapeHtml(
                label,
              )}</figcaption>${
                labels !== ''
                  ? `<details><summary>${escapeHtml(
                      tt(isTable ? 'table.labels' : 'figure.labels', {
                        count: (block.labels ?? []).length,
                      }),
                    )}</summary><ul>${labels}</ul></details>`
                  : ''
              }</figure>`
            }
            const paragraph = block.paragraph
            if (paragraph === undefined) return ''
            const translated = translations[page.index]?.[block.translationId ?? paragraph.id]?.text
            return `<div class="card"><div class="src">${escapeHtml(paragraph.text)}</div>${
              translated ? `<div class="tr">${escapeHtml(translated)}</div>` : ''
            }</div>`
          })
          .join('\n')
        return `<section><h2>${escapeHtml(tt('page.short', { page: page.index + 1 }))}</h2>${content}</section>`
      })
      .join('\n')
    const html = `<!doctype html>
<html lang="${escapeHtml(settings.targetLanguage)}">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(meta.name)} · ${escapeHtml(tt('page.title'))}</title>
<style>
:root { color-scheme: light dark; }
body { max-width: 860px; margin: 40px auto; padding: 0 22px 60px; font: 15px/1.65 "Segoe UI", "Microsoft YaHei", system-ui, sans-serif; color: #1f2937; background: #fff; }
h1 { font-size: 26px; line-height: 1.25; margin-bottom: 6px; }
.meta { color: #6b7280; font-size: 12px; margin-bottom: 30px; }
section { margin-top: 34px; }
h2 { font-size: 13px; letter-spacing: .06em; text-transform: uppercase; color: #6b7280; border-bottom: 1px solid #e5e7eb; padding-bottom: 6px; }
.card { padding: 14px 0 16px; border-bottom: 1px dashed #e5e7eb; }
.paper-title { margin: 10px 0 14px; padding-bottom: 12px; border-bottom: 1px solid #e5e7eb; }
.paper-title .src { font-size: 25px; font-weight: 700; line-height: 1.3; color: #111827; }
.paper-title .tr { margin-top: 8px; font-size: 23px; font-weight: 650; line-height: 1.38; }
.authors { padding: 4px 0 18px; font-size: 13px; color: #374151; line-height: 1.6; }
.authors .aff-tr { color: #6b7280; }
.authors strong { display: block; margin-bottom: 4px; color: #6b7280; font-size: 11px; letter-spacing: .1em; text-transform: uppercase; }
.src { color: #4b5563; font-size: 13.5px; }
.tr { margin-top: 7px; font-size: 15px; }
figure.equation { margin: 18px 0; padding: 12px; border: 1px solid #e5e7eb; border-radius: 8px; text-align: center; background: #fff; }
figure.equation img { max-width: 100%; height: auto; }
figure.equation pre { margin: 0; white-space: pre-wrap; text-align: left; font-size: 12px; }
figure.equation figcaption { margin-top: 8px; color: #6b7280; font-size: 12px; }
figure.figure { margin: 18px 0; padding: 12px; border: 1px solid #e5e7eb; border-radius: 8px; background: #fff; }
figure.figure img { display: block; max-width: 100%; height: auto; margin: 0 auto; }
figure.figure figcaption { margin-top: 8px; color: #6b7280; font-size: 12px; }
figure.figure details { margin-top: 8px; }
figure.figure summary { cursor: pointer; color: #6b7280; font-size: 12px; }
figure.figure ul { margin: 6px 0 0; padding-left: 18px; color: #4b5563; font-size: 12px; }
@media print { body { max-width: none; margin: 0; padding: 0; } section { break-inside: avoid-page; } .card, figure.equation, figure.figure { break-inside: avoid; } }
@media (prefers-color-scheme: dark) { body { color: #e5e7eb; background: #111827; } .src { color: #9ca3af; } h2 { color: #9ca3af; border-color: #374151; } .card, figure.equation, figure.figure { border-color: #374151; } figure.equation, figure.figure { background: #fff; } .meta { color: #9ca3af; } }
</style>
</head>
<body>
<h1>${escapeHtml(meta.name)}</h1>
<div class="meta">${escapeHtml(tt('export.generated'))} · ${escapeHtml(new Date().toLocaleString())} · ${escapeHtml(settings.targetLanguage)}</div>
${body}
</body>
</html>`
    const filename = `${baseName(meta.name)}-reading.html`
    downloadBlob(html, filename, 'text/html;charset=utf-8')
    notify(tt('toast.exported', { name: filename }))
  }, [collectPages, notify, renderExportImages, settings.targetLanguage, translations, tt])

  const onDragEnter = useCallback((event) => {
    event.preventDefault()
    dragDepthRef.current += 1
    if (event.dataTransfer?.types?.includes('Files')) setDragging(true)
  }, [])
  const onDragOver = useCallback((event) => {
    event.preventDefault()
    if (event.dataTransfer !== null) event.dataTransfer.dropEffect = 'copy'
  }, [])
  const onDragLeave = useCallback((event) => {
    event.preventDefault()
    dragDepthRef.current = Math.max(0, dragDepthRef.current - 1)
    if (dragDepthRef.current === 0) setDragging(false)
  }, [])
  const onDrop = useCallback(
    (event) => {
      event.preventDefault()
      dragDepthRef.current = 0
      setDragging(false)
      const file = event.dataTransfer?.files?.[0]
      if (file !== undefined) openFile(file)
    },
    [openFile],
  )

  const updateSettings = useCallback(
    (patch) => {
      if (
        patch.targetLanguage !== undefined &&
        patch.targetLanguage !== settings.targetLanguage
      ) {
        translationEpochRef.current += 1
        translationAbortRef.current?.abort()
        translationAbortRef.current = null
        selectionAbortRef.current?.abort()
        setBusyPages({})
        setProgress(null)
        setTranslations({})
        setPageTranslationState({})
        setTranslationErrors({})
        setSelectionResult(null)
        setSelection('')
      }
      if (
        patch.translationSelection !== undefined &&
        JSON.stringify(patch.translationSelection) !==
          JSON.stringify(settings.translationSelection)
      ) {
        // A model switch changes the meaning of "current translation": stop the
        // in-flight request but keep completed text until the user retranslates.
        translationEpochRef.current += 1
        translationAbortRef.current?.abort()
        translationAbortRef.current = null
        // The selection request belongs to the same epoch: abort it. The
        // loading card is cleared by the selection-key effect once the new
        // model is committed, so completed results stay visible.
        selectionAbortRef.current?.abort()
        selectionAbortRef.current = null
        setBusyPages({})
        setProgress(null)
      }
      setSettings((previous) => ({ ...previous, ...patch }))
    },
    [settings.targetLanguage, settings.translationSelection],
  )

  const startResize = useCallback(
    (side, event) => {
      if (event.button !== 0) return
      event.preventDefault()
      const startX = event.clientX
      const startWidth = side === 'rail' ? settings.railWidth : settings.translationWidth
      setResizing(true)
      document.body.style.cursor = 'col-resize'
      document.body.style.userSelect = 'none'
      const move = (moveEvent) => {
        const delta = moveEvent.clientX - startX
        if (side === 'rail') {
          updateSettings({ railWidth: clamp(startWidth + delta, 160, 380) })
        } else {
          updateSettings({ translationWidth: clamp(startWidth - delta, 300, 640) })
        }
      }
      const stop = () => {
        setResizing(false)
        document.body.style.cursor = ''
        document.body.style.userSelect = ''
        window.removeEventListener('pointermove', move)
        window.removeEventListener('pointerup', stop)
        window.removeEventListener('pointercancel', stop)
      }
      window.addEventListener('pointermove', move)
      window.addEventListener('pointerup', stop)
      window.addEventListener('pointercancel', stop)
    },
    [settings.railWidth, settings.translationWidth, updateSettings],
  )

  const changeViewMode = useCallback(
    (mode) => {
      setViewMode(mode)
      updateSettings({ viewMode: mode })
    },
    [updateSettings],
  )

  const changeFontSize = useCallback(
    (delta) => {
      updateSettings({
        readingFontSize: clamp(settings.readingFontSize + delta, 13, 22),
      })
    },
    [settings.readingFontSize, updateSettings],
  )

  const modeButtons = [
    ['bilingual', tt('view.bilingual'), 'columns'],
    ['translation', tt('view.translation'), 'languages'],
    ['source', tt('view.source'), 'file'],
  ]

  const pageProgress = progress?.running
    ? Math.round((progress.done / Math.max(1, progress.total)) * 100)
    : 0

  // Switching the translation model cancels in-flight selection work. Drop a
  // stalled "translation in progress" card on the next paint so Retry is
  // usable at once, while completed results stay visible.
  useEffect(() => {
    if (translationSelectionKey === null) return
    setSelectionResult((previous) => (previous?.status === 'loading' ? null : previous))
  }, [translationSelectionKey])

  return (
    <section
      className={`pmr-root ${dragging ? 'is-dragging' : ''} ${resizing ? 'is-resizing' : ''}`}
      aria-label={tt('page.title')}
      onDragEnter={onDragEnter}
      onDragOver={onDragOver}
      onDragLeave={onDragLeave}
      onDrop={onDrop}
    >
      <input
        ref={fileInputRef}
        type="file"
        accept="application/pdf,.pdf"
        style={{ display: 'none' }}
        onChange={onFileInput}
      />

      <header className="pmr-topbar">
        <div className="pmr-brand">
          <img
            className="pmr-brand-mark"
            src={PANEL_ICON}
            alt=""
            aria-hidden="true"
            draggable={false}
          />
          <div className="pmr-brand-text">
            <div className="pmr-brand-title">{tt('page.title')}</div>
            <div className="pmr-brand-sub">{tt('page.subtitle')}</div>
          </div>
        </div>

        {doc !== null && (
          <div className="pmr-doc-title" title={doc.name}>
            {doc.name}
          </div>
        )}

        <div className="pmr-toolbar">
          {doc === null ? (
            <button type="button" className="pmr-btn pmr-btn-primary" onClick={pickFile}>
              <Icon name="folder" size={15} />
              {tt('empty.open')}
            </button>
          ) : (
            <>
              <button
                type="button"
                className="pmr-iconbtn"
                onClick={pickFile}
                title={tt('action.open')}
                aria-label={tt('action.open')}
              >
                <Icon name="folder" size={16} />
              </button>
              <button
                type="button"
                className={`pmr-iconbtn ${
                  searchOverlayOpen || (!narrowLayout && railTab === 'search' && leftOpen)
                    ? 'is-active'
                    : ''
                }`}
                onClick={openSearch}
                title={tt('search.open')}
                aria-label={tt('search.open')}
              >
                <Icon name="search" size={16} />
              </button>
              <div className="pmr-group">
                <button
                  type="button"
                  className="pmr-iconbtn"
                  onClick={() => goToPage(pageIndex - 1)}
                  disabled={pageIndex === 0}
                  title={tt('action.prev')}
                  aria-label={tt('action.prev')}
                >
                  <Icon name="left" size={15} />
                </button>
                <input
                  className="pmr-input"
                  value={pageDraft}
                  inputMode="numeric"
                  aria-label={tt('page.short', { page: pageIndex + 1 })}
                  onChange={(event) => setPageDraft(event.target.value.replace(/[^\d]/g, ''))}
                  onBlur={commitPageDraft}
                  onKeyDown={(event) => {
                    if (event.key === 'Enter') {
                      event.preventDefault()
                      commitPageDraft()
                    }
                  }}
                />
                <span style={{ fontSize: 10.5, color: 'var(--dsw-alias-label-secondary)', padding: '0 2px' }}>
                  / {pageCount}
                </span>
                <button
                  type="button"
                  className="pmr-iconbtn"
                  onClick={() => goToPage(pageIndex + 1)}
                  disabled={pageIndex >= pageCount - 1}
                  title={tt('action.next')}
                  aria-label={tt('action.next')}
                >
                  <Icon name="right" size={15} />
                </button>
              </div>

              <div className="pmr-group">
                <button
                  type="button"
                  className="pmr-iconbtn"
                  onClick={() => zoomStep(1 / 1.12)}
                  title={tt('action.zoomOut')}
                  aria-label={tt('action.zoomOut')}
                >
                  <Icon name="minus" size={15} />
                </button>
                <button
                  type="button"
                  className="pmr-btn"
                  style={{ height: 26, padding: '0 6px', fontSize: 10.5, fontVariantNumeric: 'tabular-nums' }}
                  onClick={fitView}
                  title={tt('action.fit')}
                >
                  {Math.round(currentScale * 100)}%
                </button>
                <button
                  type="button"
                  className="pmr-iconbtn"
                  onClick={() => zoomStep(1.12)}
                  title={tt('action.zoomIn')}
                  aria-label={tt('action.zoomIn')}
                >
                  <Icon name="plus" size={15} />
                </button>
              </div>

              <div className="pmr-divider" />
              <select
                className="pmr-select"
                value={settings.targetLanguage}
                onChange={(event) => updateSettings({ targetLanguage: event.target.value })}
                aria-label={tt('settings.target')}
                title={tt('settings.target')}
              >
                {LANGUAGES.map((language) => (
                  <option key={language.id} value={language.id}>
                    {language.label}
                  </option>
                ))}
              </select>

              <button
                type="button"
                className="pmr-btn pmr-btn-primary"
                onClick={translateCurrentPage}
                aria-keyshortcuts={settings.translationKey}
                title={`${hasPageTranslation ? tt('action.retranslatePage') : tt('action.translatePage')} (${settings.translationKey})`}
                disabled={paragraphs.length === 0 || pageBusy || progress?.running}
              >
                {pageBusy ? <span className="pmr-spinner" /> : <Icon name="languages" size={14} />}
                {hasPageTranslation ? tt('action.retranslatePage') : tt('action.translatePage')}
              </button>
              <button
                type="button"
                className={`pmr-btn ${progress?.running ? 'pmr-btn-danger' : 'pmr-btn-ghost'}`}
                onClick={progress?.running ? stopTranslation : translateAll}
                disabled={pageCount === 0}
              >
                {progress?.running ? <Icon name="stop" size={13} /> : <Icon name="sparkle" size={14} />}
                {progress?.running ? tt('action.stop') : tt('action.translateAll')}
              </button>

              <button
                type="button"
                className={`pmr-btn pmr-eq-select-btn ${
                  equationSelectMode || regionEdit?.block.type === 'equation'
                    ? 'pmr-btn-primary' : 'pmr-btn-ghost'
                }`}
                onClick={beginEquationSelection}
                title={tt('equation.select')}
                disabled={pageModel === null}
              >
                <Icon name="crop" size={14} />
                <span className="pmr-eq-select-text">{tt('equation.select')}</span>
              </button>

              <button
                type="button"
                className={`pmr-btn pmr-eq-select-btn ${
                  figureSelectMode || regionEdit?.block.type === 'figure'
                    ? 'pmr-btn-primary' : 'pmr-btn-ghost'
                }`}
                onClick={beginFigureSelection}
                title={tt('figure.select')}
                disabled={pageModel === null}
              >
                <Icon name="table" size={14} />
                <span className="pmr-eq-select-text">{tt('figure.select')}</span>
              </button>

              <div style={{ position: 'relative' }}>
                <button
                  type="button"
                  className="pmr-iconbtn"
                  onClick={() => {
                    setExportOpen((open) => !open)
                    setSettingsOpen(false)
                  }}
                  title={tt('action.export')}
                  aria-label={tt('action.export')}
                >
                  <Icon name="download" size={16} />
                </button>
                {exportOpen && (
                  <div className="pmr-menu">
                    <button type="button" onClick={exportMarkdown}>
                      <Icon name="download" size={13} />
                      {tt('action.exportMarkdown')}
                    </button>
                    <button type="button" onClick={exportBundle}>
                      <Icon name="file" size={13} />
                      {tt('action.exportBundle')}
                    </button>
                    <button type="button" onClick={exportHtml}>
                      <Icon name="file" size={13} />
                      {tt('action.exportHtml')}
                    </button>
                  </div>
                )}
              </div>

              <button
                type="button"
                className="pmr-iconbtn"
                onClick={closeDocument}
                title={tt('action.close')}
                aria-label={tt('action.close')}
              >
                <Icon name="close" size={16} />
              </button>
            </>
          )}

          <button
            type="button"
            className="pmr-iconbtn"
            onClick={() => {
              setSettingsOpen((open) => !open)
              setExportOpen(false)
            }}
            title={tt('action.settings')}
            aria-label={tt('action.settings')}
          >
            <Icon name="settings" size={16} />
          </button>
        </div>
      </header>

      {doc !== null && (
        <div className="pmr-body">
          {leftOpen && (
            <>
              <aside
                className="pmr-rail"
                aria-label={tt('rail.outline')}
                style={{ flexBasis: settings.railWidth, width: settings.railWidth }}
              >
              <div className="pmr-rail-head">
                <button
                  type="button"
                  className={`pmr-tabbtn ${railTab === 'outline' ? 'is-active' : ''}`}
                  onClick={() => setRailTab('outline')}
                >
                  {tt('rail.outline')}
                </button>
                <button
                  type="button"
                  className={`pmr-tabbtn ${railTab === 'pages' ? 'is-active' : ''}`}
                  onClick={() => setRailTab('pages')}
                >
                  {tt('rail.pages')}
                </button>
                <button
                  type="button"
                  className={`pmr-tabbtn ${railTab === 'search' ? 'is-active' : ''}`}
                  onClick={openSearch}
                  title={tt('search.open')}
                >
                  {tt('rail.search')}
                </button>
                {references.entries.length > 0 && (
                  <button
                    type="button"
                    className={`pmr-tabbtn ${railTab === 'references' ? 'is-active' : ''}`}
                    onClick={() => setRailTab('references')}
                    title={tt('rail.referenceCount', { count: references.entries.length })}
                  >
                    {settings.railWidth >= 200
                      ? tt('rail.references')
                      : tt('rail.referencesShort')}
                  </button>
                )}
                <button
                  type="button"
                  className="pmr-iconbtn"
                  style={{ marginLeft: 'auto', width: 24, height: 24 }}
                  onClick={() => setLeftOpen(false)}
                  title={tt('action.close')}
                  aria-label={tt('action.close')}
                >
                  <Icon name="close" size={13} />
                </button>
              </div>
              <div className="pmr-rail-scroll">
                {railTab === 'search' ? (
                  narrowLayout || searchOverlayOpen ? null : (
                    <SearchPanel
                      tt={tt}
                      query={searchQuery}
                      inputRef={searchInputRef}
                      state={searchState}
                      onChange={setSearchQuery}
                      onSubmit={() => runSearch(searchQuery)}
                      onClear={clearSearch}
                      onJump={jumpToSearchHit}
                    />
                  )
                ) : railTab === 'outline' ? (
                  outlineState.status === 'loading' || outlineState.sessionId !== doc.sessionId ? (
                    <div className="pmr-empty-note">{tt('rail.loadingOutline')}</div>
                  ) : outlineState.status === 'error' ? (
                    <div className="pmr-empty-note">{tt('rail.outlineFailed')}</div>
                  ) : outlineState.entries.length > 0 ? (
                    outlineState.entries.map((entry) => (
                      <button
                        key={entry.id}
                        type="button"
                        className={`pmr-outline-row ${entry.pageIndex === pageIndex ? 'is-current' : ''}`}
                        style={{ paddingLeft: 7 + Math.min(6, entry.depth) * 11 }}
                        disabled={entry.pageIndex === undefined}
                        onClick={() => {
                          if (entry.pageIndex !== undefined) goToPage(entry.pageIndex)
                        }}
                      >
                        <span className="pmr-outline-num">
                          {entry.pageIndex === undefined ? '·' : entry.pageIndex + 1}
                        </span>
                        <span className="pmr-outline-title">{entry.title}</span>
                      </button>
                    ))
                  ) : (
                    <div className="pmr-empty-note">{tt('rail.noOutline')}</div>
                  )
                ) : railTab === 'pages' ? (
                  <div className="pmr-thumbs">
                    {Array.from({ length: pageCount }, (_, index) => (
                      <PageThumbnail
                        key={index}
                        pdf={doc.pdf}
                        pageNumber={index + 1}
                        label={tt('rail.page', { page: index + 1 })}
                        active={index === pageIndex}
                        width={Math.round(
                          clamp((settings.railWidth - 34) / 2, 78, 168) *
                            Math.min(window.devicePixelRatio || 1, 2),
                        )}
                        cacheKey={`${doc.fingerprint}:${index + 1}`}
                        onClick={() => goToPage(index)}
                      />
                    ))}
                  </div>
                ) : (
                  <div className="pmr-reference-list">
                    <div className="pmr-reference-head">
                      <span>{tt('rail.referenceCount', { count: references.entries.length })}</span>
                      <button
                        type="button"
                        className="pmr-reference-copyall"
                        title={tt('action.copyReferences')}
                        aria-label={tt('action.copyReferences')}
                        onClick={() =>
                          copyText(references.entries.map((entry) => entry.text).join('\n'))
                        }
                      >
                        <Icon name="copy" size={12} />
                      </button>
                    </div>
                    {references.entries.map((entry, index) => (
                      <div className="pmr-reference-row" key={entry.id} title={entry.text}>
                        <span className="pmr-reference-num">
                          {entry.label === '' ? index + 1 : entry.label}
                        </span>
                        <span className="pmr-reference-text">{entry.text}</span>
                        <CopyButton
                          tt={tt}
                          text={entry.text}
                          label={tt('action.copy')}
                          onCopy={copyText}
                          className="pmr-reference-copy"
                        />
                      </div>
                    ))}
                  </div>
                )}
              </div>
              </aside>
              <div
                className="pmr-resizer"
                role="separator"
                aria-orientation="vertical"
                aria-label={tt('rail.outline')}
                onPointerDown={(event) => startResize('rail', event)}
              />
            </>
          )}

          <main className="pmr-viewer">
            <div className="pmr-viewer-scroll" ref={viewerRef}>
              {settings.edgePageTurn && pageSize !== null && !figureSelectMode &&
                !equationSelectMode && regionEdit === null && (
                  <div
                    className="pmr-page-turns"
                    style={{
                      maxWidth: pageSize.width,
                      top: `min(50%, ${22 + pageSize.height / 2}px)`,
                    }}
                  >
                    {pageIndex > 0 && (
                      <button
                        type="button"
                        className="pmr-page-turn pmr-page-prev"
                        aria-label={tt('action.prev')}
                        title={tt('action.prev')}
                        onClick={() => goToPage(pageIndex - 1)}
                      >
                        <Icon name="left" size={64} strokeWidth={1.3} />
                      </button>
                    )}
                    {pageIndex < pageCount - 1 && (
                      <button
                        type="button"
                        className="pmr-page-turn pmr-page-next"
                        aria-label={tt('action.next')}
                        title={tt('action.next')}
                        onClick={() => goToPage(pageIndex + 1)}
                      >
                        <Icon name="right" size={64} strokeWidth={1.3} />
                      </button>
                    )}
                  </div>
                )}
              <div className="pmr-stage">
                <div
                  className="pmr-page"
                  style={
                    pageSize !== null
                      ? { width: pageSize.width, height: pageSize.height }
                      : { width: 620, height: 800 }
                  }
                >
                  <canvas ref={canvasRef} className="pmr-canvas" />
                  <div className="pmr-highlights" aria-hidden="true">
                    {renderState !== 'ready' ? null : (
                      <>
                        {noteLines.map((line, index) => (
                          <div
                            key={`note-${line.id}-${index}`}
                            className="pmr-hl pmr-note-hl"
                            style={{
                              left: line.x * currentScale,
                              top: line.top * currentScale,
                              width: line.width * currentScale,
                              height: line.height * currentScale,
                            }}
                          />
                        ))}
                        {activeLines.map((line) => (
                          <div
                            key={line.id}
                            className="pmr-hl"
                            style={{
                              left: line.x * currentScale,
                              top: line.top * currentScale,
                              width: line.width * currentScale,
                              height: line.height * currentScale,
                            }}
                          />
                        ))}
                        {searchHighlight !== null &&
                          searchHighlight.pageIndex === pageIndex &&
                          searchHighlight.rects.flatMap((rects, hitIndex) =>
                            rects.map((rect, rectIndex) => (
                              <div
                                key={`search-${hitIndex}-${rectIndex}`}
                                className={`pmr-hl pmr-search-hl ${
                                  hitIndex === searchHighlight.focus ? 'is-current' : ''
                                }`}
                                style={{
                                  left: rect.x * currentScale,
                                  top: rect.top * currentScale,
                                  width: rect.width * currentScale,
                                  height: rect.height * currentScale,
                                }}
                              />
                            )),
                          )}
                        {activeOverlayBlock !== undefined && regionEdit === null && (
                          <div
                            className="pmr-hl pmr-eq-hl"
                            style={{
                              left: activeOverlayBlock.bbox[0] * currentScale,
                              top: activeOverlayBlock.bbox[1] * currentScale,
                              width:
                                (activeOverlayBlock.bbox[2] - activeOverlayBlock.bbox[0]) *
                                currentScale,
                              height:
                                (activeOverlayBlock.bbox[3] - activeOverlayBlock.bbox[1]) *
                                currentScale,
                            }}
                          />
                        )}
                      </>
                    )}
                  </div>
                  <div
                    key={textLayerKey}
                    className="pmr-textlayer"
                    ref={textLayerRef}
                    onMouseUp={handleTextMouseUp}
                    onClick={handleTextClick}
                  />
                  {equationSelectMode && (
                    <div
                      className="pmr-eq-selector"
                      onPointerDown={onEquationPointerDown}
                      onPointerMove={onEquationPointerMove}
                      onPointerUp={onEquationPointerUp}
                      onPointerCancel={() => {
                        equationDragRef.current = null
                        setEquationRect(null)
                      }}
                    >
                      {equationRect !== null && (
                        <div
                          className="pmr-eq-box"
                          style={{
                            left:
                              Math.min(equationRect.x0, equationRect.x1) * currentScale,
                            top:
                              Math.min(equationRect.y0, equationRect.y1) * currentScale,
                            width:
                              Math.abs(equationRect.x1 - equationRect.x0) * currentScale,
                            height:
                              Math.abs(equationRect.y1 - equationRect.y0) * currentScale,
                          }}
                        />
                      )}
                    </div>
                  )}
                  {figureSelectMode && (
                    <div
                      className="pmr-eq-selector"
                      onPointerDown={onFigurePointerDown}
                      onPointerMove={onFigurePointerMove}
                      onPointerUp={onFigurePointerUp}
                      onPointerCancel={() => {
                        figureDragRef.current = null
                        setFigureRect(null)
                      }}
                    >
                      {figureRect !== null && (
                        <div
                          className="pmr-eq-box"
                          style={{
                            left: Math.min(figureRect.x0, figureRect.x1) * currentScale,
                            top: Math.min(figureRect.y0, figureRect.y1) * currentScale,
                            width: Math.abs(figureRect.x1 - figureRect.x0) * currentScale,
                            height: Math.abs(figureRect.y1 - figureRect.y0) * currentScale,
                          }}
                        />
                      )}
                    </div>
                  )}
                  {regionEdit !== null && pageSize !== null && (
                    <RegionBoundsEditor
                      key={regionEdit.block.id}
                      tt={tt}
                      box={regionEdit.box}
                      scale={currentScale}
                      pageWidth={pageSize.width / currentScale}
                      pageHeight={pageSize.height / currentScale}
                      kind={regionEdit.block.type}
                      viewerRef={viewerRef}
                      autoScroll={autoScrollViewer}
                      onSave={saveRegionEdit}
                      onCancel={() => setRegionEdit(null)}
                    />
                  )}
                  {renderState === 'loading' && (
                    <div className="pmr-page-loading">
                      <span style={{ display: 'inline-flex', alignItems: 'center', gap: 7 }}>
                        <span className="pmr-spinner" />
                        {tt('status.rendering')}
                      </span>
                    </div>
                  )}
                  {renderState === 'error' && (
                    <div className="pmr-page-loading" style={{ background: 'rgba(255,255,255,.92)' }}>
                      <div style={{ textAlign: 'center', maxWidth: 320, padding: 18 }}>
                        <div style={{ color: 'var(--dsw-alias-state-error-primary)', fontWeight: 600 }}>
                          {tt('error.render')}
                        </div>
                        <div style={{ marginTop: 6, fontSize: 11, color: '#475569' }}>{renderError}</div>
                        <button
                          type="button"
                          className="pmr-btn pmr-btn-ghost"
                          style={{ marginTop: 10 }}
                          onClick={retryRender}
                        >
                          {tt('action.retry')}
                        </button>
                      </div>
                    </div>
                  )}
                </div>
              </div>
            </div>

            {!leftOpen && (
              <button
                type="button"
                className="pmr-iconbtn"
                style={{ position: 'absolute', left: 8, top: 8, zIndex: 5, background: 'var(--dsw-alias-bg-overlay)' }}
                onClick={() => setLeftOpen(true)}
                title={tt('rail.outline')}
                aria-label={tt('rail.outline')}
              >
                <Icon name="panelLeft" size={15} />
              </button>
            )}
            {!rightOpen && (
              <button
                type="button"
                className="pmr-iconbtn"
                style={{ position: 'absolute', right: 8, top: 8, zIndex: 5, background: 'var(--dsw-alias-bg-overlay)' }}
                onClick={() => setRightOpen(true)}
                title={tt('panel.translation')}
                aria-label={tt('panel.translation')}
              >
                <Icon name="panelRight" size={15} />
              </button>
            )}

            {progress?.running && (
              <div className="pmr-progress">
                <div className="pmr-progress-bar" style={{ width: `${pageProgress}%` }} />
                <div className="pmr-progress-label">
                  {tt('progress.page', { page: Math.min(progress.total, progress.done + 1), total: progress.total })}
                </div>
              </div>
            )}
          </main>

          {rightOpen && (
            <>
              <div
                className="pmr-resizer"
                role="separator"
                aria-orientation="vertical"
                aria-label={tt('panel.translation')}
                onPointerDown={(event) => startResize('translation', event)}
              />
              <aside
                className="pmr-translation"
                aria-label={tt('panel.translation')}
                style={{
                  flexBasis: settings.translationWidth,
                  width: settings.translationWidth,
                  '--pmr-reading-size': `${settings.readingFontSize}px`,
                }}
              >
              <div className="pmr-tr-head">
                <div className="pmr-tr-tabs">
                  <button
                    type="button"
                    className={`pmr-rtab ${rightTab === 'translation' ? 'is-active' : ''}`}
                    onClick={() => setRightTab('translation')}
                  >
                    <Icon name="languages" size={13} />
                    {tt('tab.translation')}
                  </button>
                  <button
                    type="button"
                    className={`pmr-rtab ${rightTab === 'notes' ? 'is-active' : ''}`}
                    onClick={() => setRightTab('notes')}
                  >
                    <Icon name="quote" size={13} />
                    {tt('tab.notes')}
                    {docNotes.length > 0 && <span className="pmr-tab-badge">{docNotes.length}</span>}
                  </button>
                  <button
                    type="button"
                    className={`pmr-rtab ${rightTab === 'reading' ? 'is-active' : ''}`}
                    onClick={() => setRightTab('reading')}
                  >
                    <Icon name="sparkle" size={13} />
                    {tt('tab.reading')}
                  </button>
                  <button
                    type="button"
                    className="pmr-iconbtn"
                    style={{ width: 24, height: 24, marginLeft: 'auto' }}
                    onClick={() => setRightOpen(false)}
                    title={tt('action.close')}
                    aria-label={tt('action.close')}
                  >
                    <Icon name="close" size={12} />
                  </button>
                </div>
                {rightTab === 'translation' && (
                  <>
                    <div className="pmr-tr-headrow" style={{ marginTop: 7 }}>
                      <span className="pmr-tr-pageno">{tt('panel.page', { page: pageIndex + 1 })}</span>
                      <div className="pmr-tr-actions">
                        <button
                          type="button"
                          className="pmr-iconbtn"
                          style={{ width: 24, height: 24 }}
                          onClick={() => copyPage(false)}
                          title={tt('action.copyPageSource')}
                          aria-label={tt('action.copyPageSource')}
                        >
                          <Icon name="copy" size={12} />
                        </button>
                        <button
                          type="button"
                          className="pmr-iconbtn"
                          style={{ width: 24, height: 24 }}
                          onClick={() => copyPage(true)}
                          title={tt('action.copyPageTranslation')}
                          aria-label={tt('action.copyPageTranslation')}
                        >
                          <Icon name="languages" size={12} />
                        </button>
                        <div
                          className="pmr-fontctl"
                          role="group"
                          aria-label={tt('view.fontSize')}
                        >
                          <button
                            type="button"
                            onClick={() => changeFontSize(-1)}
                            disabled={settings.readingFontSize <= 13}
                            title={tt('view.fontSmaller')}
                            aria-label={tt('view.fontSmaller')}
                          >
                            A−
                          </button>
                          <span className="pmr-fontctl-value">{settings.readingFontSize}</span>
                          <button
                            type="button"
                            onClick={() => changeFontSize(1)}
                            disabled={settings.readingFontSize >= 22}
                            title={tt('view.fontLarger')}
                            aria-label={tt('view.fontLarger')}
                          >
                            A+
                          </button>
                        </div>
                      </div>
                    </div>
                    <div className="pmr-viewswitch" role="group" aria-label={tt('view.mode')}>
                      {modeButtons.map(([mode, label, icon]) => (
                        <button
                          key={mode}
                          type="button"
                          className={viewMode === mode ? 'is-active' : ''}
                          aria-pressed={viewMode === mode}
                          onClick={() => changeViewMode(mode)}
                        >
                          <Icon name={icon} size={13} />
                          <span>{label}</span>
                        </button>
                      ))}
                    </div>
                    <ModelControls
                      tt={tt}
                      catalog={catalog}
                      value={settings.translationSelection}
                      disabled={pageBusy}
                      fallback={health}
                      onChange={(selection) =>
                        updateSettings({ translationSelection: selection })
                      }
                    />
                    <div className="pmr-tr-hint">
                      <Icon name="sparkle" size={11} />
                      <span>{tt('panel.formulas')}</span>
                      {(equations.length > 0 || figures.length > 0) && (
                        <span className="pmr-count-badges">
                          {equations.length > 0 && (
                            <span className="pmr-eq-count-badge">
                              {tt('panel.equationCount', { count: equations.length })}
                            </span>
                          )}
                          {figures.length > 0 && (
                            <span className="pmr-eq-count-badge">
                              {tt('panel.figureCount', { count: figures.length })}
                            </span>
                          )}
                        </span>
                      )}
                    </div>
                  </>
                )}
                {rightTab === 'notes' && (
                  <div className="pmr-tr-hint">
                    <Icon name="quote" size={11} />
                    {tt('notes.hint')}
                  </div>
                )}
              </div>

              {rightTab === 'translation' && (
                <>
              <div className="pmr-tr-scroll" data-mode={viewMode} ref={rightScrollRef}>
                {progress?.running && (
                  <div className="pmr-tr-hint" style={{ marginTop: 0, marginBottom: 8 }}>
                    <span className="pmr-spinner" />
                    {tt('progress.page', {
                      page: Math.min(progress.total, progress.done + 1),
                      total: progress.total,
                    })}
                  </div>
                )}
                {readingBlocks.length === 0 ? (
                  <div className="pmr-tr-empty">
                    <Icon name="file" size={22} />
                    <strong>{tt('panel.empty')}</strong>
                  </div>
                ) : (
                  <>
                    {waitingForTranslation && (
                      <div className="pmr-tr-empty pmr-tr-waiting">
                        <Icon name="languages" size={22} />
                        <strong>{tt('panel.waiting')}</strong>
                        <p>{tt('panel.waitingAll')}</p>
                        <button
                          type="button"
                          className="pmr-btn pmr-btn-primary"
                          onClick={translateCurrentPage}
                          disabled={pageBusy || progress?.running}
                        >
                          <Icon name="languages" size={14} />
                          {tt('action.translatePage')}
                        </button>
                      </div>
                    )}
                    {pageStatus === 'error' && (
                      <div className="pmr-inline-error" role="alert">
                        <Icon name="alert" size={14} />
                        <span>
                          {tt('panel.failed')}
                          {pageError ? `: ${pageError}` : ''}
                        </span>
                        <button type="button" className="pmr-btn pmr-btn-ghost" onClick={translateCurrentPage}>
                          {tt('action.retry')}
                        </button>
                      </div>
                    )}
                    {(waitingForTranslation
                      ? railBlocks.filter(
                          (block) => block.type === 'equation' || block.type === 'figure',
                        )
                      : railBlocks
                    ).map((block) => {
                      if (block.type === 'equation') {
                        return (
                          <EquationBlock
                            key={block.id}
                            tt={tt}
                            equation={block}
                            pdf={doc.pdf}
                            documentName={doc.name}
                            documentId={doc.fingerprint}
                            sessionId={doc.sessionId}
                            pageIndex={pageIndex}
                            pageWidth={pageModel.pageWidth}
                            pageHeight={pageModel.pageHeight}
                            previewCache={previewCacheRef.current}
                            previewTasks={previewTasksRef.current}
                            sourceCanvasRef={canvasRef}
                            sourceToken={sourceToken}
                            cacheVersion={modelRevision}
                            active={activeEquation === block.id}
                            onLocate={focusEquation}
                            onRemove={removeEquation}
                            onAdjust={beginRegionEdit}
                            onCopy={copyText}
                            onNotify={notify}
                            onPreviewReady={handlePreviewReady}
                            onPreviewUpgrade={handlePreviewUpgrade}
                            onPreviewError={handlePreviewError}
                            onPresence={handlePreviewPresence}
                            saveOrdinal={saveOrdinals.get(block.id) ?? 0}
                          />
                        )
                      }
                      if (block.type === 'figure') {
                        return (
                          <FigureBlock
                            key={block.id}
                            tt={tt}
                            figure={block}
                            pdf={doc.pdf}
                            documentName={doc.name}
                            documentId={doc.fingerprint}
                            sessionId={doc.sessionId}
                            pageIndex={pageIndex}
                            pageWidth={pageModel.pageWidth}
                            pageHeight={pageModel.pageHeight}
                            previewCache={previewCacheRef.current}
                            previewTasks={previewTasksRef.current}
                            sourceCanvasRef={canvasRef}
                            sourceToken={sourceToken}
                            cacheVersion={modelRevision}
                            active={activeEquation === block.id}
                            onLocate={focusEquation}
                            onRemove={removeFigure}
                            onAdjust={beginRegionEdit}
                            onRestore={restoreFigure}
                            onCopy={copyText}
                            onNotify={notify}
                            onPreviewReady={handlePreviewReady}
                            onPreviewUpgrade={handlePreviewUpgrade}
                            onPreviewError={handlePreviewError}
                            onPresence={handlePreviewPresence}
                            saveOrdinal={saveOrdinals.get(block.id) ?? 0}
                          />
                        )
                      }
                      const translationId = block.translationId ?? block.paragraphId
                      const translation = pageTranslation[translationId]
                      const error = translationErrors[pageIndex]?.[translationId]
                      const unit = unitById.get(translationId)
                      const common = {
                        tt,
                        block,
                        status: pageStatus,
                        mode: viewMode,
                        active: activeParagraph === block.paragraphId,
                        error,
                        onRetry: unit === undefined ? undefined : () => retryUnit(unit),
                        onClick: () => focusParagraph(block.paragraphId),
                        onCopy: copyText,
                      }
                      if (block.type === 'title') {
                        return <TitleBlock key={block.id} translation={translation} {...common} />
                      }
                      if (block.type === 'authors') {
                        return (
                          <AuthorBlock
                            key={block.id}
                            pageTranslation={pageTranslation}
                            {...common}
                          />
                        )
                      }
                      if (block.type === 'abstract') {
                        return (
                          <AbstractBlock key={block.id} translation={translation} {...common} />
                        )
                      }
                      if (block.type === 'keywords') {
                        return (
                          <KeywordsBlock key={block.id} translation={translation} {...common} />
                        )
                      }
                      return <SegmentCard key={block.id} translation={translation} {...common} />
                    })}
                    {hasPageOverrides && (
                      <div className="pmr-eq-reset">
                        <button type="button" className="pmr-btn pmr-btn-ghost" onClick={resetPageEquations}>
                          <Icon name="refresh" size={12} />
                          {tt('equation.restore')}
                        </button>
                      </div>
                    )}
                  </>
                )}
              </div>

              {selection !== '' && (
                <SelectionCard
                  tt={tt}
                  selection={selection}
                  result={selectionResult}
                  onTranslate={translateSelection}
                  onCopy={copyText}
                  onClose={() => {
                    setSelection('')
                    setSelectionResult(null)
                    clearTextSelection()
                  }}
                />
              )}
                </>
              )}

              {rightTab === 'notes' && (
                <div className="pmr-notes-pane">
                  {returnTarget !== null && (
                    <div className="pmr-return-row">
                      <button type="button" className="pmr-btn pmr-btn-ghost" onClick={returnToPrevious}>
                        <Icon name="left" size={12} />
                        {tt('notes.return')}
                      </button>
                    </div>
                  )}
                  <div className="pmr-notes-toolbar">
                    <span>{tt('notes.count', { count: docNotes.length })}</span>
                    <button
                      type="button"
                      className="pmr-btn pmr-btn-ghost"
                      onClick={saveNotesToFile}
                      disabled={docNotes.length === 0}
                    >
                      <Icon name="download" size={12} />
                      {tt('notes.saveToFile')}
                    </button>
                  </div>
                  <div className="pmr-note-compose">
                    {currentParagraph !== undefined ? (
                      <>
                        <div className="pmr-note-target">
                          <span className="pmr-tag">P{pageIndex + 1}</span>
                          <span className="pmr-note-quote">{currentParagraph.text}</span>
                        </div>
                        <textarea
                          className="pmr-textarea pmr-note-textarea"
                          value={noteText}
                          placeholder={tt('notes.placeholder')}
                          onChange={(event) => setNoteText(event.target.value)}
                          aria-label={tt('notes.title')}
                        />
                        <div className="pmr-note-actions">
                          <span className="pmr-note-mode">
                            {existingNote ? tt('notes.update') : tt('notes.current')}
                          </span>
                          <button
                            type="button"
                            className="pmr-btn pmr-btn-primary"
                            onClick={saveNote}
                            disabled={noteText.trim() === ''}
                          >
                            <Icon name="quote" size={13} />
                            {existingNote ? tt('notes.update') : tt('notes.save')}
                          </button>
                        </div>
                      </>
                    ) : (
                      <div className="pmr-tr-empty" style={{ minHeight: 110 }}>
                        <Icon name="quote" size={20} />
                        <strong>{tt('notes.selectFirst')}</strong>
                      </div>
                    )}
                  </div>
                  <div className="pmr-note-list">
                    {docNotes.length === 0 ? (
                      <div className="pmr-tr-empty">
                        <Icon name="quote" size={20} />
                        <strong>{tt('notes.empty')}</strong>
                      </div>
                    ) : (
                      [...docNotes]
                        .sort(
                          (left, right) =>
                            left.pageIndex - right.pageIndex || left.updatedAt - right.updatedAt,
                        )
                        .map((note) => (
                          <article
                            key={note.id}
                            className="pmr-note-card"
                            role="button"
                            tabIndex={0}
                            onClick={() => focusNote(note)}
                            onKeyDown={(event) => {
                              if (event.key === 'Enter' || event.key === ' ') {
                                event.preventDefault()
                                focusNote(note)
                              }
                            }}
                          >
                            <div className="pmr-note-meta">
                              <span className="pmr-tag">P{note.pageIndex + 1}</span>
                              <span className="pmr-note-count">
                                {new Date(note.updatedAt).toLocaleDateString()}
                              </span>
                              <CopyButton
                                tt={tt}
                                text={note.text}
                                label={tt('action.copy')}
                                onCopy={copyText}
                                className="pmr-note-copy"
                              />
                              <button
                                type="button"
                                className="pmr-note-delete"
                                onClick={(event) => deleteNote(note.id, event)}
                                aria-label={tt('notes.delete')}
                                title={tt('notes.delete')}
                              >
                                <Icon name="close" size={11} />
                              </button>
                            </div>
                            {note.source ? <div className="pmr-note-source">{note.source}</div> : null}
                            <div className="pmr-note-body">{note.text}</div>
                          </article>
                        ))
                    )}
                  </div>
                </div>
              )}

              {rightTab === 'reading' && (
                <div className="pmr-chat-pane">
                  <div className="pmr-chat-toolbar">
                    <div className="pmr-seg">
                      <button
                        type="button"
                        className={chatScope === 'page' ? 'is-active' : ''}
                        onClick={() => setChatScope('page')}
                      >
                        {tt('reading.scope.page')}
                      </button>
                      <button
                        type="button"
                        className={chatScope === 'document' ? 'is-active' : ''}
                        onClick={() => setChatScope('document')}
                      >
                        {tt('reading.scope.document')}
                      </button>
                    </div>
                    <button
                      type="button"
                      className="pmr-btn pmr-btn-ghost"
                      onClick={clearChat}
                      disabled={chatMessages.length === 0 && !chatBusy}
                    >
                      {tt('reading.clear')}
                    </button>
                  </div>
                  <ModelControls
                    tt={tt}
                    catalog={catalog}
                    value={settings.chatSelection}
                    disabled={chatBusy}
                    fallback={health}
                    onChange={(selection) => updateSettings({ chatSelection: selection })}
                  />
                  <div className="pmr-skill-row">
                    <button
                      type="button"
                      className={`pmr-skill-chip ${skill !== null ? 'has-skill' : ''}`}
                      onClick={() => {
                        if (skillsOpen) setSkillsOpen(false)
                        else openSkillPicker()
                      }}
                      disabled={chatBusy}
                      title={skill?.description ?? tt('skills.import')}
                    >
                      <Icon name="sparkle" size={12} />
                      <span>{skill === null ? tt('skills.import') : skill.name}</span>
                    </button>
                    {skill !== null && (
                      <button
                        type="button"
                        className="pmr-skill-remove"
                        onClick={removeSkill}
                        aria-label={tt('skills.clear')}
                        title={tt('skills.clear')}
                      >
                        <Icon name="close" size={11} />
                      </button>
                    )}
                  </div>
                  {skillsOpen && (
                    <div className="pmr-skill-panel">
                      <div className="pmr-skill-panel-head">
                        <span>{tt('skills.title')}</span>
                        <button
                          type="button"
                          className="pmr-iconbtn"
                          style={{ width: 22, height: 22, marginLeft: 'auto' }}
                          onClick={() => setSkillsOpen(false)}
                          aria-label={tt('common.cancel')}
                        >
                          <Icon name="close" size={11} />
                        </button>
                      </div>
                      {skillsLoading ? (
                        <div className="pmr-skill-state">
                          <span className="pmr-spinner" />
                          {tt('skills.loading')}
                        </div>
                      ) : (
                        <>
                          {skillError !== '' && <div className="pmr-skill-state is-error">{skillError}</div>}
                          {skillList.length === 0 && skillError === '' ? (
                            <div className="pmr-skill-state">{tt('skills.empty')}</div>
                          ) : (
                            <div className="pmr-skill-list">
                              {skillList.map((entry) => (
                                <button
                                  key={entry.name}
                                  type="button"
                                  className="pmr-skill-item"
                                  onClick={() => chooseSkill(entry.name)}
                                  title={entry.whenToUse || entry.description}
                                >
                                  <span className="pmr-skill-name">{entry.name}</span>
                                  <span className="pmr-skill-desc">{entry.description}</span>
                                </button>
                              ))}
                            </div>
                          )}
                        </>
                      )}
                      <div className="pmr-skill-file">
                        <input
                          ref={skillFileRef}
                          type="file"
                          accept=".md,.txt,.markdown"
                          style={{ display: 'none' }}
                          onChange={importSkillFile}
                        />
                        <button
                          type="button"
                          className="pmr-btn pmr-btn-ghost"
                          onClick={() => skillFileRef.current?.click()}
                        >
                          {tt('skills.fromFile')}
                        </button>
                        <span>{tt('skills.fileHint')}</span>
                      </div>
                    </div>
                  )}
                  <div className="pmr-chat-scroll" ref={chatScrollRef}>
                    {chatMessages.length === 0 ? (
                      <div className="pmr-tr-empty pmr-chat-empty">
                        <Icon name="sparkle" size={22} />
                        <strong>{tt('reading.empty')}</strong>
                        <div className="pmr-chat-examples">
                          {['reading.example1', 'reading.example2', 'reading.example3'].map((key) => (
                            <button
                              key={key}
                              type="button"
                              onClick={() => sendChat(tt(key))}
                              disabled={chatBusy}
                            >
                              {tt(key)}
                            </button>
                          ))}
                        </div>
                      </div>
                    ) : (
                      chatMessages.map((message, index) => (
                        <div
                          key={`${message.role}-${index}`}
                          className={`pmr-msg ${message.role === 'user' ? 'is-user' : 'is-assistant'}`}
                        >
                          <div className="pmr-msg-role">
                            {message.role === 'user' ? 'You' : 'AI'}
                          </div>
                          {message.role === 'assistant' ? (
                            <AssistantMessage content={message.content} />
                          ) : (
                            <div className="pmr-msg-body">{message.content}</div>
                          )}
                          {message.truncated && (
                            <div className="pmr-help" role="status">
                              {tt('reading.truncated')}
                              {index === chatMessages.length - 1 && (
                                <button type="button" className="pmr-btn pmr-btn-ghost" disabled={chatBusy}
                                  onClick={() => sendChat(tt('reading.continuePrompt'))}>
                                  {tt('reading.continue')}
                                </button>
                              )}
                            </div>
                          )}
                          <CopyButton
                            tt={tt}
                            text={message.content}
                            label={tt('action.copy')}
                            onCopy={copyText}
                            className="pmr-msg-copy"
                          />
                        </div>
                      ))
                    )}
                    {chatBusy && (
                      <div className="pmr-msg is-assistant">
                        <div className="pmr-msg-role">AI</div>
                        <div className="pmr-msg-body pmr-msg-loading">
                          <span className="pmr-spinner" />
                          {chatStatus === 'reading' ? tt('reading.reading') : tt('reading.thinking')}
                        </div>
                      </div>
                    )}
                    {chatError !== '' && (
                      <div className="pmr-inline-error" role="alert">
                        <Icon name="alert" size={14} />
                        <span>{chatError}</span>
                      </div>
                    )}
                    <div ref={chatEndRef} />
                  </div>
                  <div className="pmr-chat-compose">
                    <textarea
                      className="pmr-textarea"
                      value={chatInput}
                      placeholder={tt('reading.placeholder')}
                      onChange={(event) => setChatInput(event.target.value)}
                      onKeyDown={(event) => {
                        if (event.key === 'Enter' && !event.shiftKey) {
                          event.preventDefault()
                          sendChat()
                        }
                      }}
                      aria-label={tt('reading.placeholder')}
                    />
                    <button
                      type="button"
                      className="pmr-btn pmr-btn-primary"
                      onClick={chatBusy ? stopChat : () => sendChat()}
                      disabled={!chatBusy && chatInput.trim() === ''}
                    >
                      {chatBusy ? <Icon name="stop" size={13} /> : <Icon name="sparkle" size={13} />}
                      {chatBusy ? tt('action.stop') : tt('reading.send')}
                    </button>
                  </div>
                  <div className="pmr-chat-foot">
                    {tt('reading.context', {
                      scope:
                        chatScope === 'document'
                          ? tt('reading.scope.document')
                          : tt('reading.scope.page'),
                    })}
                    <span> · {tt('reading.disclaimer')}</span>
                  </div>
                </div>
              )}
              </aside>
            </>
          )}
        </div>
      )}

      {doc !== null && narrowLayout && searchOverlayOpen && (
        <div
          className="pmr-search-overlay"
          role="dialog"
          aria-label={tt('search.open')}
        >
          <SearchPanel
            tt={tt}
            query={searchQuery}
            inputRef={searchInputRef}
            state={searchState}
            onChange={setSearchQuery}
            onSubmit={() => runSearch(searchQuery)}
            onClear={clearSearch}
            onJump={(page, hitIndex) => {
              jumpToSearchHit(page, hitIndex)
              // The floating panel covers most of a narrow reader; get out of
              // the way once the target is selected.
              setSearchOverlayOpen(false)
            }}
            onClose={() => setSearchOverlayOpen(false)}
          />
        </div>
      )}

      {doc === null && (
        <EmptyState tt={tt} onPick={pickFile} error={openError} opening={opening} />
      )}

      <footer className="pmr-footer">
        <span
          className={`pmr-status-dot ${
            health.status === 'ready'
              ? 'is-ok'
              : health.status === 'error' || health.status === 'unavailable'
                ? 'is-error'
                : 'is-busy'
          }`}
        />
        <span className="pmr-foot-item">
          {health.status === 'ready'
            ? tt('status.model', { provider: health.provider, model: health.model })
            : health.status === 'unavailable'
              ? tt('status.unavailable')
              : health.status === 'error'
                ? `${tt('status.unavailable')}${health.message ? `: ${health.message}` : ''}`
                : tt('status.loading')}
        </span>
        <span className="pmr-foot-spacer" />
        {doc !== null && (
          <span className="pmr-foot-item">
            {tt('status.page', { page: pageIndex + 1, total: pageCount })}
          </span>
        )}
        {doc !== null && (
          <span className="pmr-foot-item">{tt('status.zoom', { percent: Math.round(currentScale * 100) })}</span>
        )}
        {doc !== null && (
          <span className="pmr-foot-item">
            {settings.keyboardPageTurn && tt('status.pageKeys')}
            {tt('status.shortcuts', { key: settings.translationKey })}
          </span>
        )}
        <span className="pmr-foot-item">{doc !== null ? 'PDF.js · local' : 'PDFMathTranslate-inspired'}</span>
      </footer>

      {settingsOpen && (
        <>
          <div className="pmr-scrim" onClick={() => setSettingsOpen(false)} />
          <SettingsPanel
            tt={tt}
            settings={settings}
            health={health}
            onChange={updateSettings}
            onClose={() => setSettingsOpen(false)}
            onClearCache={clearCache}
            onClearPositions={clearReadingHistory}
          />
        </>
      )}

      {toast !== null && (
        <div className={`pmr-toast ${toast.kind === 'error' ? 'is-error' : ''}`} role="status">
          <Icon name={toast.kind === 'error' ? 'alert' : 'check'} size={14} />
          <span>{toast.message}</span>
          <button
            type="button"
            className="pmr-toast-close"
            onClick={() => setToast(null)}
            aria-label={tt('common.cancel')}
          >
            <Icon name="close" size={12} />
          </button>
        </div>
      )}

      {dragging && <div className="pmr-drop-overlay">{tt('empty.drop')}</div>}
    </section>
  )
}

export function PdfReaderIcon({ size = 20, active }) {
  const px = Math.max(14, size)
  return (
    <span
      style={{
        display: 'inline-flex',
        width: px,
        height: px,
        flex: 'none',
        overflow: 'hidden',
        borderRadius: Math.round(px * 0.26),
        userSelect: 'none',
        boxShadow: active ? '0 0 0 1.5px var(--dsw-alias-brand-primary)' : 'none',
      }}
    >
      <img
        src={PANEL_ICON}
        alt=""
        aria-hidden="true"
        draggable={false}
        width={px}
        height={px}
        style={{ display: 'block', width: '100%', height: '100%', objectFit: 'cover' }}
      />
    </span>
  )
}

export const inject = ['slots', 'locale']

export function apply(ctx) {
  ctx.effect(() => ctx.locale.register('pdfReader', { zh, en }), 'pdf-math-reader: locale')
  const t = ctx.locale.bind('pdfReader')

  ctx.slots.inject('sidebar.panellist', () =>
    ctx.slots.register(
      {
        name: 'sidebar.panellist',
        id: PANEL_ID,
        order: 20,
        locale: 'pdfReader',
        label: () => t('panel.title'),
      },
      PdfReaderIcon,
    ),
  )

  ctx.slots.inject('main', () =>
    ctx.slots.register(
      {
        name: 'main',
        key: PANEL_ID,
        locale: 'pdfReader',
      },
      PdfReaderPanel,
    ),
  )
}
