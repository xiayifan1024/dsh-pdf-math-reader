export const DEFAULT_TRANSLATION_KEY = 'T'

const NAVIGATION_KEYS = new Set(['Home', 'End', 'PageUp', 'PageDown', 'Insert', 'Delete'])

/** Returns the display key, or null for reserved or unsupported shortcuts. */
export function normalizeTranslationKey(key) {
  if (NAVIGATION_KEYS.has(key)) return key
  if (typeof key !== 'string' || !/^[!-~]$/.test(key)) return null
  const normalized = key.toUpperCase()
  return normalized === 'A' || normalized === 'D' ? null : normalized
}

/** Use the same key rules for recording and invoking the shortcut. */
export function translationKeyFromEvent(event) {
  if (event.repeat || event.isComposing || event.metaKey || event.ctrlKey ||
      event.altKey || event.shiftKey) return null
  return normalizeTranslationKey(event.key)
}
