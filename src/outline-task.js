/**
 * Read and resolve a document outline without hiding read errors (R5).
 *
 * `getOutline()` naturally resolves to `null` for a PDF without an outline;
 * that case becomes an empty list and lets reference scanning continue. A
 * rejected `getOutline()` promise is a real read failure and is propagated so
 * the caller can show the failure state instead of "no outline".
 */

function abortError() {
  try {
    return new DOMException('Aborted', 'AbortError')
  } catch {
    const error = new Error('Aborted')
    error.name = 'AbortError'
    return error
  }
}

export async function loadOutlineEntries(pdf, resolve, options = {}) {
  const signal = options.signal
  if (signal?.aborted === true) {
    signal.throwIfAborted?.()
    throw abortError()
  }
  const raw = await pdf.getOutline()
  if (signal?.aborted === true) {
    signal.throwIfAborted?.()
    throw abortError()
  }
  return await resolve(pdf, raw, options)
}

/** Return the outline state used by the reader without conflating failures. */
export async function loadOutlineState(pdf, resolve, options = {}) {
  try {
    const entries = await loadOutlineEntries(pdf, resolve, options)
    return { status: 'ready', entries }
  } catch (error) {
    if (
      options.signal?.aborted === true ||
      error?.name === 'AbortError' ||
      error?.name === 'RenderingCancelledException'
    ) {
      throw error
    }
    return { status: 'error', entries: [] }
  }
}
