import React, { useEffect, useRef, useState } from "react";

export default function ThumbnailStatus() {
  const [status, setStatus] = useState(null);
  const [error, setError] = useState(null);
  const [busy, setBusy] = useState(false);
  const mounted = useRef(false);
  const version = useRef(0);
  useEffect(() => {
    mounted.current = true;
    let cancelled = false;
    const accept = next => { if (!cancelled && next) { version.current++; setStatus(next); setError(null); } };
    const off = window.electron.ipcRenderer.on("thumbnail-status", accept);
    const fetch = async () => {
      const currentVersion = version.current;
      try {
        const next = await window.electron.ipcRenderer.invoke("thumbnail-status");
        if (!cancelled && version.current === currentVersion) accept(next);
      } catch (failure) { if (!cancelled) setError(failure.message); }
    };
    fetch();
    const timer = setInterval(fetch, 4000);
    return () => { cancelled = true; mounted.current = false; off?.(); clearInterval(timer); };
  }, []);
  const act = async channel => {
    if (busy) return;
    version.current++; setBusy(true); setError(null);
    try {
      const next = await window.electron.ipcRenderer.invoke(channel);
      if (mounted.current && next) { version.current++; setStatus(next); }
    } catch (failure) { if (mounted.current) setError(failure.message); }
    finally { if (mounted.current) setBusy(false); }
  };
  const total = status?.total || 0;
  const ready = status?.done || 0;
  const percentage = total ? Math.min(100, Math.round(ready / total * 100)) : 0;
  const failed = status?.failed || 0;
  const unavailable = status?.unavailable || 0;
  const unsupported = status?.unsupported || 0;
  const label = error || status?.error ? "Error" : !status ? "Checking…" : status.paused ? "Paused" :
    status.state === "source-waiting" ? "Waiting for source" : status.state === "generating" || status.backfilling ? `Indexing in background… ${percentage}%` :
    failed ? "Finished with errors" : "Ready";
  const color = status?.error || error ? "var(--color-danger)" :
    label === "Ready" ? "var(--color-text-secondary)" : "var(--color-text-muted)";
  return <section className="smart-search-status-panel" aria-label="Thumbnails">
    <div className="smart-search-status-header">
      <span className="smart-search-status-title">Thumbnails</span>
      <span className="smart-search-status-badge" style={{ color }} role="status">{label}</span>
    </div>
    <div className="smart-search-status-bar-track" role="progressbar" aria-label="Thumbnail progress"
      aria-valuenow={percentage} aria-valuemin={0} aria-valuemax={100}>
      <div className="smart-search-status-bar-fill" style={{ width: `${percentage}%`,
        backgroundColor: "var(--color-info)" }} />
    </div>
    <div className="smart-search-status-counts-row">
      <div className="smart-search-status-counts">
        {ready.toLocaleString()} / {total.toLocaleString()} images
      </div>
      <button className="smart-search-status-button" disabled={!status || busy}
        onClick={() => act(status?.paused ? "thumbnail-resume" : "thumbnail-pause")}>{status?.paused ? "Resume" : "Pause"}</button>
    </div>
    {(failed > 0 || unsupported > 0 || unavailable > 0) && <div className="smart-search-status-counts">
      {[failed > 0 && `${failed.toLocaleString()} failed`, unsupported > 0 && `${unsupported.toLocaleString()} unsupported`,
        unavailable > 0 && `${unavailable.toLocaleString()} unavailable`].filter(Boolean).join(" · ")}
    </div>}
    {(error || status?.error) && <div className="smart-search-status-error" role="alert">{error || status.error}</div>}
  </section>;
}
