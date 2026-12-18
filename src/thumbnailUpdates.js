import { useCallback, useEffect, useRef, useSyncExternalStore } from "react";

const MAX_RECORDS = 4096;
const records = new Map();
const fileListeners = new Map();
const batchListeners = new Set();
const requested = new Map();
const pending = new Set();
let disconnect = null;
let users = 0;
let priorityTimer = null;
let requesting = false;
const overviewUsers = new Map();
let readinessTimer = null;
let readingReadiness = false;
let connectionEpoch = 0;

function trimRecords() {
  for (const [id] of records) {
    if (records.size <= MAX_RECORDS) break;
    if (!fileListeners.has(id) && !overviewUsers.has(id)) records.delete(id);
  }
}

function scheduleReadiness() {
  if (readinessTimer == null && !readingReadiness && overviewUsers.size && users) {
    readinessTimer = setTimeout(readReadiness, 0);
  }
}

async function readReadiness() {
  readinessTimer = null;
  // The mounted-interest map supplies backpressure: retain only one bounded
  // request, and rescan remaining mounted IDs rather than dropping a backlog.
  const ids = [];
  for (const priority of ["visible", "nearby", "prefetch"]) {
    for (const [id, interest] of overviewUsers) {
      const current = interest.visible ? "visible" : interest.nearby ? "nearby" : "prefetch";
      if (current === priority && !records.has(id)) ids.push(id);
      if (ids.length === 128) break;
    }
    if (ids.length === 128) break;
  }
  if (!ids.length || !users) return;
  readingReadiness = true;
  const epoch = connectionEpoch;
  const interests = new Map(ids.map(id => [id, overviewUsers.get(id)]));
  try {
    const result = await window.electron?.ipcRenderer.invoke("thumbnail-readiness", ids);
    if (epoch !== connectionEpoch || !users) return;
    // A live publication may have arrived while this snapshot was in flight.
    const wanted = new Set(ids.filter(id => overviewUsers.get(id) === interests.get(id) && !records.has(id)));
    publishThumbnailUpdates(result?.files?.filter(file => wanted.has(file.id)));
    for (const id of wanted) if (!records.has(id)) {
      records.set(id, { id, checked: true });
      fileListeners.get(id)?.forEach(listener => listener());
    }
    trimRecords();
  } catch {
    // Allow existing/legacy URLs and generation repair after an IPC failure;
    // avoid a tight retry loop against a failed or unavailable backend.
    if (epoch === connectionEpoch && users) for (const id of ids) {
      if (overviewUsers.get(id) !== interests.get(id) || records.has(id)) continue;
      records.set(id, { id, checked: true });
      fileListeners.get(id)?.forEach(listener => listener());
    }
    trimRecords();
  } finally {
    readingReadiness = false;
    scheduleReadiness();
  }
}

function validId(id) { return Number.isSafeInteger(id) && id > 0; }

export function publishThumbnailUpdates(files) {
  if (!Array.isArray(files)) return;
  const changed = [];
  for (const file of files.slice(0, 128)) {
    if (!validId(file?.id) || typeof file.revision !== "string") continue;
    const previous = records.get(file.id);
    if (previous?.revision === file.revision && previous?.overviewReady === file.overviewReady) continue;
    records.delete(file.id);
    records.set(file.id, file);
    changed.push(file);
  }
  trimRecords();
  for (const file of changed) fileListeners.get(file.id)?.forEach(listener => listener());
  if (changed.length) batchListeners.forEach(listener => listener(changed));
}

function retainConnection() {
  users++;
  if (!disconnect) {
    const ipc = window.electron?.ipcRenderer;
    const offReady = ipc?.on?.("thumbnails-ready", publishThumbnailUpdates);
    const offRemoved = ipc?.on?.("item-removed", ({ ids = [] }) => {
      for (const id of ids) { records.delete(id); requested.delete(id); pending.delete(id); overviewUsers.delete(id); }
    });
    disconnect = () => { offReady?.(); offRemoved?.(); };
  }
  return () => {
    if (--users) return;
    disconnect?.(); disconnect = null;
    clearTimeout(priorityTimer); priorityTimer = null;
    clearTimeout(readinessTimer); readinessTimer = null;
    connectionEpoch++;
    overviewUsers.clear();
    records.clear(); requested.clear(); pending.clear();
  };
}

export function subscribeThumbnailBatches(listener) {
  batchListeners.add(listener);
  const release = retainConnection();
  return () => { batchListeners.delete(listener); release(); };
}

// App keeps the bounded readiness cache warm across view changes.
export function useThumbnailEvents() {
  useEffect(() => retainConnection(), []);
}

async function sendPriorities() {
  priorityTimer = null;
  if (requesting || !pending.size || !users) return;
  const ids = [...pending].slice(0, 128);
  ids.forEach(id => pending.delete(id));
  requesting = true;
  const epoch = connectionEpoch;
  const before = new Map(ids.map(id => [id, records.get(id)]));
  try {
    const result = await window.electron?.ipcRenderer.invoke("thumbnail-prioritize", ids);
    if (users && epoch === connectionEpoch) {
      publishThumbnailUpdates(result?.files?.filter(file => {
        const current = records.get(file.id), previous = before.get(file.id);
        return current?.revision === previous?.revision && current?.overviewReady === previous?.overviewReady;
      }));
    }
  } catch { /* Publication events and the next mounted request can retry. */ }
  finally {
    requesting = false;
    if (pending.size && users) priorityTimer = setTimeout(sendPriorities, 200);
  }
}

export function prioritizeThumbnail(id) {
  if (!validId(id) || Date.now() - (requested.get(id) || 0) < 10_000) return;
  requested.delete(id); requested.set(id, Date.now());
  if (requested.size > 512) requested.delete(requested.keys().next().value);
  if (pending.size >= 512) pending.delete(pending.values().next().value);
  pending.add(id);
  if (!priorityTimer && !requesting) priorityTimer = setTimeout(sendPriorities, 200);
}

export function thumbnailSource(file, overview = false) {
  const id = typeof file === "number" ? file : file?.id;
  if (!validId(id)) return null;
  const update = records.get(id);
  if (!update?.revision && typeof file !== "number" && !file?.thumbnail_path) return null;
  // Wait for a bounded readiness snapshot before issuing an unversioned
  // overview request. Known revisions and legacy snapshots can load directly.
  if (overview && !update && !file?.thumbnail_revision) return null;
  const small = overview && update?.overviewReady !== false;
  const revision = update?.revision || file?.thumbnail_revision;
  return `orbit://thumbs/${id}_thumb${small ? "_64" : ""}.jpg${revision ? `?v=${encodeURIComponent(revision)}` : ""}`;
}

export function retainOverviewThumbnail(id, priority = "visible") {
  if (!validId(id)) return () => {};
  const interest = overviewUsers.get(id) || { count: 0, visible: 0, nearby: 0 };
  interest.count++;
  if (priority !== "prefetch") interest[priority === "visible" ? "visible" : "nearby"]++;
  overviewUsers.set(id, interest);
  scheduleReadiness();
  return () => {
    if (overviewUsers.get(id) !== interest) return;
    interest.count--;
    if (priority !== "prefetch") interest[priority === "visible" ? "visible" : "nearby"]--;
    if (!interest.count) overviewUsers.delete(id);
  };
}

export function readyOverviewSource(id) {
  const update = records.get(id);
  return update?.revision && update.overviewReady === true ? thumbnailSource(id, true) : null;
}

export function useThumbnailSources(file, overview = false, priority = "visible") {
  const id = typeof file === "number" ? file : file?.id;
  const subscribe = useCallback(listener => {
    if (!validId(id)) return () => {};
    let listeners = fileListeners.get(id);
    if (!listeners) fileListeners.set(id, listeners = new Set());
    listeners.add(listener);
    const release = retainConnection();
    return () => {
      listeners.delete(listener);
      if (!listeners.size) fileListeners.delete(id);
      release();
    };
  }, [id]);
  const snapshot = useCallback(() => records.get(id), [id]);
  const update = useSyncExternalStore(subscribe, snapshot, snapshot);
  useEffect(() => {
    if (!overview || !validId(id)) return;
    return retainOverviewThumbnail(id, priority);
  }, [id, overview, priority]);
  useEffect(() => {
    if (overview && !update) return;
    if (!update?.revision || (overview && update.overviewReady === false)) prioritizeThumbnail(id);
  }, [id, update, overview]);
  return { source: thumbnailSource(file, overview), base: thumbnailSource(file) };
}

export function useThumbnailSource(file, overview = false) {
  return useThumbnailSources(file, overview).source;
}

// Aggregate views also need fresh selections when their earlier thumbnail list
// was empty. Throttle refreshes during long scans without postponing forever.
export function useThumbnailRefresh(callback, delay = 2000) {
  const latest = useRef(callback);
  latest.current = callback;
  useEffect(() => {
    let timer;
    let running = false;
    let dirty = false;
    let disposed = false;
    const schedule = () => {
      dirty = true;
      if (timer || running || disposed) return;
      timer = setTimeout(async () => {
        timer = null; running = true; dirty = false;
        try { await latest.current(); } catch { /* The view retains its current data. */ }
        finally { running = false; if (dirty && !disposed) schedule(); }
      }, delay);
    };
    const unsubscribe = subscribeThumbnailBatches(schedule);
    return () => { disposed = true; clearTimeout(timer); unsubscribe(); };
  }, [delay]);
}
