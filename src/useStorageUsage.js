import { useCallback, useEffect, useRef, useState } from "react";

const EMPTY_STATE = {
  data: null, refreshing: false, updatedAt: null, lastAttemptAt: null,
  error: null, warnings: [], revision: -1,
};

export default function useStorageUsage() {
  const [state, setState] = useState(EMPTY_STATE);
  const [loading, setLoading] = useState(true);
  const [requesting, setRequesting] = useState(false);
  const [requestError, setRequestError] = useState(null);
  const sessionRef = useRef(null);

  useEffect(() => {
    // Each effect owns its own session, including React StrictMode remounts.
    // An older request must never update a later mounted subscription.
    const session = { active: true, revision: -1, current: null, pending: false, readId: 0 };
    sessionRef.current = session;
    setLoading(true);
    setRequesting(false);
    setRequestError(null);
    const ipc = window.electron.ipcRenderer;
    const accept = (next) => {
      if (!session.active || !Number.isSafeInteger(next?.revision) || next.revision < session.revision) return;
      session.revision = next.revision;
      session.current = next;
      setState(next);
      setLoading(false);
      setRequestError(null);
    };
    session.read = async () => {
      const revision = session.revision;
      const readId = ++session.readId;
      try {
        const next = await ipc.invoke("get-storage-usage-state");
        if (!Number.isSafeInteger(next?.revision)) throw new Error("Storage usage is temporarily unavailable.");
        accept(next);
      } catch (error) {
        if (session.active && session.readId === readId && session.revision === revision) {
          setRequestError(error.message || "Unable to read storage usage.");
          setLoading(false);
        }
      }
    };
    // Subscribe before reading so a newer event wins over a delayed response.
    const unsubscribe = ipc.on("storage-usage-updated", accept);
    session.read();
    return () => {
      session.active = false;
      unsubscribe?.();
      if (sessionRef.current === session) sessionRef.current = null;
    };
  }, []);

  const refresh = useCallback(async () => {
    const session = sessionRef.current;
    if (!session?.active || session.pending || session.current?.refreshing) return;
    session.pending = true; // Guard repeated clicks before React paints disabled.
    setRequesting(true);
    setRequestError(null);
    const revision = session.revision;
    try {
      let failure;
      try {
        const result = await window.electron.ipcRenderer.invoke("get-storage-usage");
        if (!result) failure = new Error("Unable to refresh storage usage. Please try again.");
      } catch (error) { failure = error; }
      if (!session.active) return;
      // The manual response has no revision. Use authoritative state, unless
      // its completion event has already arrived, to avoid replacing newer data.
      if (session.revision <= revision || session.current?.refreshing) await session.read();
      if (session.active && failure && (session.revision <= revision || session.current?.refreshing)) {
        setRequestError(failure.message || "Unable to refresh storage usage.");
      }
    } finally {
      if (session.active) {
        session.pending = false;
        setRequesting(false);
      }
    }
  }, []);

  return { ...state, loading, busy: requesting || state.refreshing,
    error: requestError || state.error, refresh };
}
