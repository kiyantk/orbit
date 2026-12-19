import React, { useEffect, useRef, useState } from "react";

export default function StartupSetting() {
  const [state, setState] = useState({ supported: false, openOnStartup: false });
  const [busy, setBusy] = useState(true);
  const [error, setError] = useState(null);
  const active = useRef(false);

  useEffect(() => {
    let cancelled = false;
    active.current = true;
    window.electron.ipcRenderer.invoke("get-startup-settings").then((result) => {
      if (!cancelled) {
        setState(result);
        setError(result.error ?? null);
      }
    }).catch((err) => {
      if (!cancelled) setError(err.message);
    }).finally(() => {
      if (!cancelled) setBusy(false);
    });
    return () => { cancelled = true; active.current = false; };
  }, []);

  const toggle = async (event) => {
    const enabled = event.target.checked;
    setBusy(true);
    setError(null);
    try {
      const result = await window.electron.ipcRenderer.invoke("set-open-on-startup", enabled);
      if (!result.success) throw new Error(result.error);
      if (active.current) setState(result);
    } catch (err) {
      if (active.current) setError(err.message);
    } finally {
      if (active.current) setBusy(false);
    }
  };

  return (
    <>
      <div className="settings-content-item">
        <label htmlFor="open-on-startup">Open on startup</label>
        <input id="open-on-startup" type="checkbox" checked={state.openOnStartup}
          disabled={busy || !state.supported} onChange={toggle}
          aria-describedby="startup-setting-hint" />
        {!error && <span id="startup-setting-hint" className="settings-hint">
          {state.reason ?? "Open Orbit when you sign in to your computer."}
        </span>}
        {error && <div role="alert" style={{ color: "var(--color-danger)" }}>{error}</div>}
      </div>
    </>
  );
}
