/**
 * Commit an asynchronous ImageBitmap snapshot to the page raster cache.
 *
 * The bitmap remains functional even if performance tracing was reset while
 * the snapshot was in flight; only the cacheBytes gauge is attributed to the
 * session captured when the render task started (R3-B).
 */
import { releaseRaster, writeRaster } from './cache.js'
import { perfSessionId } from './perf.js'

export function storeRasterSnapshot({
  snapshot,
  meta,
  pageIndex,
  docRef,
  perfEpoch,
  scale,
  ratio,
  version,
  shouldKeep,
}) {
  if (snapshot === null || snapshot === undefined) return
  const sessionEpoch = perfEpoch ?? perfSessionId()
  snapshot
    .then((bitmap) => {
      if (bitmap === null || bitmap === undefined) return
      if (docRef.current !== meta) {
        releaseRaster({ bitmap })
        return
      }
      if (typeof shouldKeep === 'function' && !shouldKeep()) {
        releaseRaster({ bitmap })
        return
      }
      writeRaster(
        meta,
        pageIndex,
        {
          bitmap,
          bytes: bitmap.width * bitmap.height * 4,
          ratio,
          scale,
          version,
        },
        { perfEpoch: sessionEpoch },
      )
    })
    .catch(() => {
      // Losing a snapshot only costs the next visit a re-render.
    })
}
