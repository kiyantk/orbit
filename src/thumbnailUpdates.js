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
  for (const [id] of records) {
    if (records.size <= MAX_RECORDS) break;
    if (!fileListeners.has(id)) records.delete(id);
  }
  for (const file of changed) fileListeners.get(file.id)?.forEach(listener => listener());
  if (changed.length) batchListeners.forEach(listener => listener(changed));
}

function retainConnection() {
  users++;
  if (!disconnect) {
    const ipc = window.electron?.ipcRenderer;
    const offReady = ipc?.on?.("thumbnails-ready", publishThumbnailUpdates);
    const offRemoved = ipc?.on?.("item-removed", ({ ids = [] }) => {
      for (const id of ids) { records.delete(id); requested.delete(id); pending.delete(id); }
    });
    disconnect = () => { offReady?.(); offRemoved?.(); };
  }
  return () => {
    if (--users) return;
    disconnect?.(); disconnect = null;
    clearTimeout(priorityTimer); priorityTimer = null;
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
  try {
    const result = await window.electron?.ipcRenderer.invoke("thumbnail-prioritize", ids);
    if (users) publishThumbnailUpdates(result?.files);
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
  if (!update && typeof file !== "number" && !file?.thumbnail_path) return null;
  const small = overview && (!update || update.overviewReady);
  const revision = update?.revision || file?.thumbnail_revision;
  return `orbit://thumbs/${id}_thumb${small ? "_64" : ""}.jpg${revision ? `?v=${encodeURIComponent(revision)}` : ""}`;
}

export function useThumbnailSource(file, overview = false) {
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
  useEffect(() => { if (!update || (overview && !update.overviewReady)) prioritizeThumbnail(id); }, [id, update, overview]);
  return thumbnailSource(file, overview);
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
