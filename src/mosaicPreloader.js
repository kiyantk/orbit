import { readyOverviewSource, retainOverviewThumbnail, subscribeThumbnailBatches } from "./thumbnailUpdates";

export const MOSAIC_PREFETCH_LIMIT = 512;

// Detached images warm Chromium's versioned-image cache without mounting more
// tiles. Both the target window and retained decoded images have fixed caps.
export function createMosaicPreloader({ createImage = () => new Image(), concurrency = 8,
  cacheLimit = MOSAIC_PREFETCH_LIMIT } = {}) {
  if (!Number.isInteger(concurrency) || concurrency < 1 || concurrency > 8 ||
      !Number.isInteger(cacheLimit) || cacheLimit < 1 || cacheLimit > MOSAIC_PREFETCH_LIMIT) {
    throw new RangeError("Invalid mosaic preload limits");
  }
  let closed = false;
  let targets = new Map();
  let queue = new Map();
  const active = new Map();
  const cache = new Map();
  const failed = new Map();

  function finish(job, success) {
    if (active.get(job.source) !== job) return;
    active.delete(job.source);
    job.image.onload = null;
    job.image.onerror = null;
    if (success && !closed && targets.has(job.id) && readyOverviewSource(job.id) === job.source) {
      cache.delete(job.source);
      cache.set(job.source, job.image);
      while (cache.size > cacheLimit) cache.delete(cache.keys().next().value);
    } else if (!success && targets.has(job.id) && readyOverviewSource(job.id) === job.source) {
      failed.set(job.id, job.source);
    }
    pump();
  }

  function pump() {
    if (closed) return;
    while (active.size < concurrency && queue.size) {
      const [source, id] = queue.entries().next().value;
      queue.delete(source);
      if (!targets.has(id) || readyOverviewSource(id) !== source || cache.has(source) || active.has(source)) continue;
      const image = createImage();
      const job = { source, id, image };
      active.set(source, job);
      image.decoding = "async";
      image.loading = "eager";
      image.fetchPriority = "low";
      image.onerror = () => finish(job, false);
      image.onload = () => {
        // A successful network load is useful even if an optional decode hint
        // rejects. Visible tiles still own error/fallback/repair behavior.
        if (typeof image.decode === "function") {
          Promise.resolve().then(() => image.decode()).then(() => finish(job, true), () => finish(job, true));
        } else finish(job, true);
      };
      image.src = source;
    }
  }

  function refresh() {
    queue = new Map();
    for (const id of targets.keys()) {
      const source = readyOverviewSource(id);
      if (!source || active.has(source) || failed.get(id) === source) continue;
      if (cache.has(source)) {
        const image = cache.get(source);
        cache.delete(source); cache.set(source, image);
      } else queue.set(source, id);
    }
    pump();
  }

  function cancel(job) {
    active.delete(job.source);
    job.image.onload = null; job.image.onerror = null;
    job.image.src = "";
  }

  const unsubscribe = subscribeThumbnailBatches(files => {
    if (files.some(file => targets.has(file.id))) refresh();
  });
  return {
    update(items) {
      if (closed) return;
      const next = new Map();
      for (const item of items) {
        const id = typeof item === "number" ? item : item?.id;
        if (!Number.isSafeInteger(id) || id <= 0 || next.has(id)) continue;
        next.set(id, targets.get(id) || retainOverviewThumbnail(id, "prefetch"));
        if (next.size === MOSAIC_PREFETCH_LIMIT) break;
      }
      for (const [id, release] of targets) if (!next.has(id)) release();
      targets = next;
      for (const id of failed.keys()) if (!targets.has(id)) failed.delete(id);
      for (const job of active.values()) {
        if (!targets.has(job.id) || readyOverviewSource(job.id) !== job.source) cancel(job);
      }
      refresh();
    },
    dispose() {
      if (closed) return;
      closed = true;
      queue.clear();
      for (const release of targets.values()) release();
      targets.clear();
      for (const job of active.values()) cancel(job);
      cache.clear(); failed.clear();
      unsubscribe();
    },
  };
}
