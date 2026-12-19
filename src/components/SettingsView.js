// SettingsView.jsx
import React, { useState, useEffect, useCallback } from "react";
import { FontAwesomeIcon } from "@fortawesome/react-fontawesome";
import {
  faArrowDown,
  faArrowLeft,
  faArrowRight,
  faArrowUp,
  faHardDrive,
  faKeyboard,
  faPanorama,
  faPhotoFilm,
  faTableCells,
  faToolbox,
  faUser,
  faLocationDot,
  faMap,
  faChartSimple,
  faIdCard,
  faIdCardClip,
} from "@fortawesome/free-solid-svg-icons";
import FolderList from "./FolderList";
import ThumbnailStatus from "./ThumbnailStatus";
import Popup from "./Popup";
import ConfirmPopup from "./ConfirmPopup";
import useStorageUsage from "../useStorageUsage";
import StartupSetting from "./StartupSetting";
import {
  DEFAULT_PREVIEW_METADATA_FIELDS,
  PREVIEW_METADATA_FIELDS,
} from "./previewMetadata";

const TABS = [
  "User",
  "Media",
  "Explorer",
  "Map",
  "Stats",
  "Memories",
  "Places",
  "People",
  "Storage",
  "Controls",
  "App",
];

const TAB_ICONS = {
  User: faIdCardClip,
  Media: faPhotoFilm,
  Explorer: faTableCells,
  Map: faMap,
  Stats: faChartSimple,
  Memories: faPanorama,
  Places: faLocationDot,
  People: faUser,
  Storage: faHardDrive,
  Controls: faKeyboard,
  App: faToolbox,
};

const THEME_COLORS = {
  muted: "var(--color-text-muted)",
  secondary: "var(--color-text-secondary)",
  success: "var(--color-success)",
  warning: "var(--color-warning)",
  danger: "var(--color-danger)",
  info: "var(--color-info)",
};

function formatBytes(bytes, decimals = 2) {
  if (!+bytes) return "0 Bytes";
  const k = 1024;
  const dm = Math.max(0, decimals);
  const sizes = [
    "Bytes",
    "KiB",
    "MiB",
    "GiB",
    "TiB",
    "PiB",
    "EiB",
    "ZiB",
    "YiB",
  ];
  const i = Math.floor(Math.log(bytes) / Math.log(k));
  return `${parseFloat((bytes / Math.pow(k, i)).toFixed(dm))} ${sizes[i]}`;
}

function normalizePath(path) {
  if (!path) return "";
  let p = path.trim().replace(/[/\\]+$/, "");
  if (navigator.platform.startsWith("Win")) p = p.toLowerCase();
  return p;
}

export function resolvePathWithDriveMap(filePath, driveLetterMap) {
  if (!filePath || !driveLetterMap || Object.keys(driveLetterMap).length === 0)
    return filePath;
  for (const [originalFolder, customLetter] of Object.entries(driveLetterMap)) {
    const originalDrive = originalFolder
      .match(/^([A-Za-z]:)/)?.[1]
      ?.toUpperCase();
    if (!originalDrive || !customLetter) continue;
    const normalizedCustom = customLetter.replace(/:?$/, ":").toUpperCase();
    if (filePath.toUpperCase().startsWith(originalDrive)) {
      return normalizedCustom + filePath.slice(originalDrive.length);
    }
  }
  return filePath;
}

const ShortcutKey = ({ children }) => (
  <span className="settings-shortcut-key">{children}</span>
);

const SettingsRow = ({ children }) => (
  <div className="settings-content-item">{children}</div>
);

// ─── Backup Popup ─────────────────────────────────────────────────────────
const BackupPopup = ({
  preview,
  filename,
  onFilenameChange,
  onCreate,
  onClose,
  isCreating,
  status,
}) => (
  <Popup
    title="Create Backup"
    width={480}
    actions={[
      {
        label: "Close",
        kind: "secondary",
        onClick: onClose,
        disabled: isCreating,
      },
      {
        label: isCreating ? "Creating…" : "Create Backup",
        kind: "primary",
        onClick: onCreate,
        disabled: isCreating || !filename.trim(),
      },
    ]}
  >
    <SettingsRow>
      <span>Filename:</span>
      <input
        className="settings-content-input"
        type="text"
        value={filename}
        onChange={(e) => onFilenameChange(e.target.value)}
        disabled={isCreating}
      />
    </SettingsRow>
    <SettingsRow>
      <span>Uncompressed size:</span>
      <span>
        {preview ? `~${formatBytes(preview.totalSize)}` : "Calculating…"}
      </span>
    </SettingsRow>
    <span className="settings-hint">
      Backs up config.json and orbit-index.db. Thumbnails are not included. The
      actual zip may be smaller due to compression.
    </span>
    {status && (
      <div
        style={{
          marginTop: 10,
          color: status.type === "error" ? THEME_COLORS.danger : THEME_COLORS.success,
        }}
      >
        {status.message}
      </div>
    )}
  </Popup>
);

// ─── Smart Search Status Panel ────────────────────────────────────────────────
const SmartSearchStatus = () => {
  const [status, setStatus] = useState({
    modelReady: false,
    initError: null,
    total: 0,
    done: 0,
    percentage: 0,
    paused: false,
    pausePending: false,
    resource: {
      id: "smart-search",
      state: "download-required",
      downloadSizeLabel: "107 MB",
    },
  });
  const [loading, setLoading] = useState(true);
  const [isToggling, setIsToggling] = useState(false);
  const [isRequestingDownload, setIsRequestingDownload] = useState(false);

  const fetchStatus = useCallback(async () => {
    try {
      const s = await window.electron.ipcRenderer.invoke(
        "embedding:get-status",
      );
      if (s) setStatus(s);
      return s;
    } catch {
      return null;
    } finally {
      setLoading(false);
    }
  }, []);

  const togglePaused = useCallback(async () => {
    if (isToggling || status.pausePending) return;
    setIsToggling(true);
    try {
      await window.electron.ipcRenderer.invoke(
        status.paused ? "embedding:resume" : "embedding:pause",
      );
      const nextStatus = await fetchStatus();
      if (!nextStatus?.pausePending) setIsToggling(false);
    } catch {
      setIsToggling(false);
    }
  }, [isToggling, status.paused, status.pausePending, fetchStatus]);

  const downloadResource = useCallback(async () => {
    if (isRequestingDownload) return;
    setIsRequestingDownload(true);
    try {
      await window.electron.ipcRenderer.invoke("resource:download", "smart-search");
      await fetchStatus();
    } finally {
      setIsRequestingDownload(false);
    }
  }, [fetchStatus, isRequestingDownload]);

  // Poll every 4 seconds
  useEffect(() => {
    fetchStatus();
    const interval = setInterval(fetchStatus, 4000);
    return () => clearInterval(interval);
  }, [fetchStatus]);

  // Also listen for push updates from the background service
  useEffect(() => {
    const handler = (data) => {
      if (data) {
        setStatus((current) => ({
          ...data,
          resource: data.resource ?? current.resource,
        }));
        if (!data.pausePending) setIsToggling(false);
      }
      setLoading(false);
    };
    return window.electron.ipcRenderer.on("embedding-progress", handler);
  }, []);

  useEffect(() => {
    const handler = (resource) => {
      if (resource?.id === "smart-search") {
        setStatus((current) => ({ ...current, resource }));
        setLoading(false);
      }
    };
    return window.electron.ipcRenderer.on("resource-status", handler);
  }, []);

  const isComplete = status.total > 0 && status.done >= status.total;
  const percentage =
    status.total > 0 ? Math.round((status.done / status.total) * 100) : 0;
  const resource = status.resource ?? {};
  const resourceState = resource.state ?? "download-required";
  const resourceBusy =
    resourceState === "downloading" || resourceState === "extracting";
  const resourceUnavailable =
    resourceState === "download-required" || resourceState === "download-failed";
  const showResourceProgress = resourceBusy;
  const displayPercentage = showResourceProgress
    ? resource.progressPercent ?? 0
    : percentage;

  // ── Determine status label & colour ──
  let statusLabel;
  let statusColor;

  if (loading) {
    statusLabel = "Checking…";
    statusColor = THEME_COLORS.muted;
  } else if (resourceState === "download-required") {
    statusLabel = "Download required";
    statusColor = THEME_COLORS.warning;
  } else if (resourceState === "downloading") {
    statusLabel = `Downloading ${resource.progressPercent ?? 0}%`;
    statusColor = THEME_COLORS.info;
  } else if (resourceState === "extracting") {
    statusLabel = "Extracting/installing...";
    statusColor = THEME_COLORS.info;
  } else if (resourceState === "download-failed") {
    statusLabel = "Download failed";
    statusColor = THEME_COLORS.danger;
  } else if (status.initError) {
    statusLabel = "Error loading model";
    statusColor = THEME_COLORS.danger;
  } else if (status.suspended) {
    statusLabel = "Paused while indexing files";
    statusColor = THEME_COLORS.muted;
  } else if (status.paused) {
    statusLabel = "Paused";
    statusColor = THEME_COLORS.muted;
  } else if (!status.modelReady) {
    statusLabel = "Loading CLIP model…";
    statusColor = THEME_COLORS.warning;
  } else if (isComplete) {
    statusLabel = "Ready";
    statusColor = THEME_COLORS.secondary;
  } else if (status.total === 0) {
    statusLabel = "Ready - no images indexed yet";
    statusColor = THEME_COLORS.muted;
  } else {
    statusLabel = `Indexing in background… ${percentage}%`;
    statusColor = THEME_COLORS.muted;
  }

  return (
    <div className="smart-search-status-panel">
      <div className="smart-search-status-header">
        <span className="smart-search-status-title">Embeddings</span>
        <span
          className="smart-search-status-badge"
          style={{ color: statusColor }}
        >
          {statusLabel}
        </span>
      </div>

      {/* Progress bar */}
      {(showResourceProgress || status.total > 0) && (
        <>
          <div className="smart-search-status-bar-track">
            <div
              className="smart-search-status-bar-fill"
              style={{
                width: `${displayPercentage}%`,
                backgroundColor: showResourceProgress
                  ? THEME_COLORS.info
                  : isComplete
                    ? THEME_COLORS.success
                    : THEME_COLORS.info,
              }}
            />
          </div>
        </>
      )}

      <div className="smart-search-status-counts-row">
        {showResourceProgress ? (
          <div className="smart-search-status-counts">
            {resource.downloadedBytes
              ? `${formatBytes(resource.downloadedBytes)} / ${formatBytes(resource.totalBytes)}`
              : "Preparing download..."}
          </div>
        ) : status.total > 0 ? (
          <div className="smart-search-status-counts">
            {status.done.toLocaleString()} / {status.total.toLocaleString()} images
          </div>
        ) : null}
        {resourceUnavailable ? (
          <button
            className="smart-search-status-button"
            onClick={downloadResource}
            disabled={isRequestingDownload}
          >
            Download ({resource.downloadSizeLabel ?? "107 MB"})
          </button>
        ) : resourceBusy ? (
          <button className="smart-search-status-button" disabled>
            {resourceState === "downloading"
              ? `Downloading ${resource.progressPercent ?? 0}%`
              : "Installing..."}
          </button>
        ) : (
          <button
            className="smart-search-status-button"
            onClick={togglePaused}
            disabled={isToggling || status.pausePending}
          >
            {status.paused ? "Resume" : "Pause"}
          </button>
        )}
      </div>

      {/* Error detail */}
      {(resource.error || status.initError) && (
        <div className="smart-search-status-error">
          {resource.error || status.initError}
        </div>
      )}

    </div>
  );
};

// ─── Component ────────────────────────────────────────────────────────────────
const OcrStatus = () => {
  const [status, setStatus] = useState({
    modelReady: false, initError: null, total: 0, done: 0, paused: false, pausePending: false,
    resource: { id: "ocr", state: "download-required", downloadSizeLabel: "25 MB" },
  });
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const fetchStatus = useCallback(async () => {
    try {
      const next = await window.electron.ipcRenderer.invoke("ocr:get-status");
      if (next) setStatus(next);
      return next;
    } finally { setLoading(false); }
  }, []);
  useEffect(() => {
    fetchStatus();
    const timer = setInterval(fetchStatus, 4000);
    return () => clearInterval(timer);
  }, [fetchStatus]);
  useEffect(() => window.electron.ipcRenderer.on("ocr-progress", (next) => {
    if (next) setStatus((current) => ({ ...next, resource: next.resource ?? current.resource }));
    setLoading(false);
    setBusy(false);
  }), []);
  useEffect(() => window.electron.ipcRenderer.on("resource-status", (resource) => {
    if (resource?.id === "ocr") setStatus((current) => ({ ...current, resource }));
  }), []);

  const resource = status.resource ?? {};
  const resourceState = resource.state ?? "download-required";
  const resourceBusy = resourceState === "downloading" || resourceState === "extracting";
  const unavailable = resourceState === "download-required" || resourceState === "download-failed";
  const complete = status.total > 0 && status.done >= status.total;
  const percentage = status.total > 0 ? Math.round(status.done / status.total * 100) : 0;
  let label = "Indexing in background… " + percentage + "%";
  let color = THEME_COLORS.muted;
  if (loading) { label = "Checking…"; color = THEME_COLORS.muted; }
  else if (resourceState === "download-required") { label = "Download required"; color = THEME_COLORS.warning; }
  else if (resourceState === "downloading") { label = "Downloading " + (resource.progressPercent ?? 0) + "%"; color = THEME_COLORS.info; }
  else if (resourceState === "extracting") { label = "Extracting/installing..."; color = THEME_COLORS.info; }
  else if (resourceState === "download-failed") { label = "Download failed"; color = THEME_COLORS.danger; }
  else if (status.initError) { label = "Error loading OCR model"; color = THEME_COLORS.danger; }
  else if (status.suspended) { label = "Paused while indexing files"; color = THEME_COLORS.muted; }
  else if (status.paused) { label = "Paused"; color = THEME_COLORS.muted; }
  else if (!status.modelReady) { label = "Loading OCR model…"; color = THEME_COLORS.warning; }
  else if (complete) { label = "Ready"; color = THEME_COLORS.secondary; }
  else if (!status.total) { label = "Ready - no images indexed yet"; color = THEME_COLORS.muted; }
  const download = async () => {
    setBusy(true);
    try { await window.electron.ipcRenderer.invoke("resource:download", "ocr"); await fetchStatus(); }
    finally { setBusy(false); }
  };
  const togglePause = async () => {
    setBusy(true);
    try { await window.electron.ipcRenderer.invoke(status.paused ? "ocr:resume" : "ocr:pause"); await fetchStatus(); }
    finally { setBusy(false); }
  };
  return (
    <div className="smart-search-status-panel">
      <div className="smart-search-status-header">
        <span className="smart-search-status-title">Text</span>
        <span className="smart-search-status-badge" style={{ color }}>{label}</span>
      </div>
      {(resourceBusy || status.total > 0) && <div className="smart-search-status-bar-track">
        <div className="smart-search-status-bar-fill" style={{
          width: String(resourceBusy ? resource.progressPercent ?? 0 : percentage) + "%",
          backgroundColor: resourceBusy ? THEME_COLORS.info : complete ? THEME_COLORS.success : THEME_COLORS.info,
        }} />
      </div>}
      <div className="smart-search-status-counts-row">
        {resourceBusy ? <div className="smart-search-status-counts">
          {resource.downloadedBytes ? formatBytes(resource.downloadedBytes) + " / " + formatBytes(resource.totalBytes) : "Preparing download..."}
        </div> : status.total > 0 ? <div className="smart-search-status-counts">
          {status.done.toLocaleString()} / {status.total.toLocaleString()} images
        </div> : null}
        {unavailable ? <button className="smart-search-status-button" onClick={download} disabled={busy}>
          Download ({resource.downloadSizeLabel ?? "25 MB"})
        </button> : resourceBusy ? <button className="smart-search-status-button" disabled>Installing...</button> :
          <button className="smart-search-status-button" onClick={togglePause} disabled={busy || status.pausePending}>
            {status.paused ? "Resume" : "Pause"}
          </button>}
      </div>
      {(resource.error || status.initError) && <div className="smart-search-status-error">{resource.error || status.initError}</div>}
    </div>
  );
};

const FacialRecognitionStatus = () => {
  const [status, setStatus] = useState({
    modelReady: false, initError: null, total: 0, done: 0, faces: 0, people: 0,
    paused: false, pausePending: false,
    resource: { id: "facial-recognition", state: "download-required", downloadSizeLabel: "236 MB" },
  });
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const fetchStatus = useCallback(async () => {
    try {
      const next = await window.electron.ipcRenderer.invoke("facial-recognition:get-status");
      if (next) setStatus(next);
      return next;
    } finally {
      setLoading(false);
    }
  }, []);
  useEffect(() => {
    fetchStatus();
    const timer = setInterval(fetchStatus, 4000);
    return () => clearInterval(timer);
  }, [fetchStatus]);
  useEffect(() => window.electron.ipcRenderer.on("facial-recognition-progress", (next) => {
    if (next) setStatus((current) => ({ ...next, resource: next.resource ?? current.resource }));
    setLoading(false);
    setBusy(false);
  }), []);
  useEffect(() => window.electron.ipcRenderer.on("resource-status", (resource) => {
    if (resource?.id === "facial-recognition") setStatus((current) => ({ ...current, resource }));
  }), []);

  const resource = status.resource ?? {};
  const resourceState = resource.state ?? "download-required";
  const resourceBusy = resourceState === "downloading" || resourceState === "extracting";
  const unavailable = resourceState === "download-required" || resourceState === "download-failed";
  const complete = status.total > 0 && status.done >= status.total;
  const percentage = status.total > 0 ? Math.round(status.done / status.total * 100) : 0;
  let label = "Indexing in background… " + percentage + "%";
  let color = THEME_COLORS.muted;
  if (loading) { label = "Checking…"; color = THEME_COLORS.muted; }
  else if (resourceState === "download-required") { label = "Download required"; color = THEME_COLORS.warning; }
  else if (resourceState === "downloading") { label = "Downloading " + (resource.progressPercent ?? 0) + "%"; color = THEME_COLORS.info; }
  else if (resourceState === "extracting") { label = "Extracting/installing..."; color = THEME_COLORS.info; }
  else if (resourceState === "download-failed") { label = "Download failed"; color = THEME_COLORS.danger; }
  else if (status.initError) { label = "Error loading face models"; color = THEME_COLORS.danger; }
  else if (status.suspended) { label = "Paused while indexing files"; color = THEME_COLORS.muted; }
  else if (status.paused) { label = "Paused"; color = THEME_COLORS.muted; }
  else if (!status.modelReady) { label = "Loading face models…"; color = THEME_COLORS.warning; }
  else if (complete) { label = "Ready"; color = THEME_COLORS.secondary; }
  else if (!status.total) { label = "Ready - no images indexed yet"; color = THEME_COLORS.muted; }

  const download = async () => {
    setBusy(true);
    try { await window.electron.ipcRenderer.invoke("resource:download", "facial-recognition"); await fetchStatus(); }
    finally { setBusy(false); }
  };
  const togglePause = async () => {
    setBusy(true);
    try { await window.electron.ipcRenderer.invoke(status.paused ? "facial-recognition:resume" : "facial-recognition:pause"); await fetchStatus(); }
    finally { setBusy(false); }
  };
  return (
    <div className="smart-search-status-panel">
      <div className="smart-search-status-header">
        <span className="smart-search-status-title">Faces</span>
        <span className="smart-search-status-badge" style={{ color }}>{label}</span>
      </div>
      {(resourceBusy || status.total > 0) && <div className="smart-search-status-bar-track">
        <div className="smart-search-status-bar-fill" style={{
          width: String(resourceBusy ? resource.progressPercent ?? 0 : percentage) + "%",
          backgroundColor: resourceBusy ? THEME_COLORS.info : complete ? THEME_COLORS.success : THEME_COLORS.info,
        }} />
      </div>}
      <div className="smart-search-status-counts-row">
        {resourceBusy ? <div className="smart-search-status-counts">
          {resource.downloadedBytes ? formatBytes(resource.downloadedBytes) + " / " + formatBytes(resource.totalBytes) : "Preparing download..."}
        </div> : status.total > 0 ? <div className="smart-search-status-counts">
          {status.done.toLocaleString()} / {status.total.toLocaleString()} images · {Number(status.people ?? 0).toLocaleString()} people
        </div> : null}
        {unavailable ? <button className="smart-search-status-button" onClick={download} disabled={busy}>
          Download ({resource.downloadSizeLabel ?? "236 MB"})
        </button> : resourceBusy ? <button className="smart-search-status-button" disabled>Installing...</button> :
          <button className="smart-search-status-button" onClick={togglePause} disabled={busy || status.pausePending}>
            {status.paused ? "Resume" : "Pause"}
          </button>}
      </div>
      {(resource.error || status.initError) && <div className="smart-search-status-error">{resource.error || status.initError}</div>}
    </div>
  );
};

const SettingsView = ({
  currentSettings,
  applySettings,
  folderStatuses,
  checkStatusses,
  newTab,
  enterRemoveMode,
  enterMetadataRefreshMode,
}) => {
  const [selectedTab, setSelectedTab] = useState("User");
  const [settings, setSettings] = useState({
    driveLetterMap: {},
    hiddenFolders: [],
    ...currentSettings,
  });
  const [isIndexing, setIsIndexing] = useState(false);
  const [indexingStatus, setIndexingStatus] = useState(null);
  const [showToolsPopup, setShowToolsPopup] = useState(false);
  const [showPreviewMetadataPopup, setShowPreviewMetadataPopup] =
    useState(false);
  const {
    data: storageUsage, busy: isFetchingUsage, loading: isLoadingUsage,
    updatedAt: storageUpdatedAt, error: storageError, warnings: storageWarnings,
    refresh: refreshStorageUsage,
  } = useStorageUsage();

  const [showBackupPopup, setShowBackupPopup] = useState(false);
  const [backupPreview, setBackupPreview] = useState(null);
  const [backupFilename, setBackupFilename] = useState("");
  const [isCreatingBackup, setIsCreatingBackup] = useState(false);
  const [backupStatus, setBackupStatus] = useState(null);

  const [confirmPopup, setConfirmPopup] = useState(null);

  const [locationStatus, setLocationStatus] = useState({
    total: 0,
    done: 0,
    percentage: 0,
    paused: false,
    pausePending: false,
    resource: {
      id: "places",
      state: "download-required",
      downloadSizeLabel: "541 MB",
    },
  });
  const [isTogglingLocation, setIsTogglingLocation] = useState(false);
  const [isRequestingLocationDownload, setIsRequestingLocationDownload] =
    useState(false);

  const ipc = useCallback(
    (channel, ...args) => window.electron.ipcRenderer.invoke(channel, ...args),
    [],
  );

  const fetchLocationStatus = useCallback(async () => {
    try {
      const status = await ipc("location:get-status");
      if (status) setLocationStatus(status);
      return status;
    } catch {
      return null;
    }
  }, [ipc]);

  const toggleLocationPaused = useCallback(async () => {
    if (isTogglingLocation || locationStatus.pausePending) return;
    setIsTogglingLocation(true);
    try {
      await ipc(locationStatus.paused ? "location:resume" : "location:pause");
      const nextStatus = await fetchLocationStatus();
      if (!nextStatus?.pausePending) setIsTogglingLocation(false);
    } catch {
      setIsTogglingLocation(false);
    }
  }, [
    isTogglingLocation,
    locationStatus.paused,
    locationStatus.pausePending,
    ipc,
    fetchLocationStatus,
  ]);

  const downloadLocationResource = useCallback(async () => {
    if (isRequestingLocationDownload) return;
    setIsRequestingLocationDownload(true);
    try {
      await ipc("resource:download", "places");
      await fetchLocationStatus();
    } finally {
      setIsRequestingLocationDownload(false);
    }
  }, [fetchLocationStatus, ipc, isRequestingLocationDownload]);

  const locationResource = locationStatus.resource ?? {};
  const locationResourceState = locationResource.state ?? "download-required";
  const locationResourceBusy =
    locationResourceState === "downloading" ||
    locationResourceState === "extracting";
  const locationResourceUnavailable =
    locationResourceState === "download-required" ||
    locationResourceState === "download-failed";
  const locationIndexPercentage =
    locationStatus.total > 0
      ? Math.round((locationStatus.done / locationStatus.total) * 100)
      : 0;
  const locationProgressPercentage = locationResourceBusy
    ? locationResource.progressPercent ?? 0
    : locationIndexPercentage;
  let locationStatusLabel = "Ready";
  let locationStatusColor = THEME_COLORS.muted;
  if (locationResourceState === "download-required") {
    locationStatusLabel = "Download required";
    locationStatusColor = THEME_COLORS.warning;
  } else if (locationResourceState === "downloading") {
    locationStatusLabel = `Downloading ${locationResource.progressPercent ?? 0}%`;
    locationStatusColor = THEME_COLORS.info;
  } else if (locationResourceState === "extracting") {
    locationStatusLabel = "Extracting/installing...";
    locationStatusColor = THEME_COLORS.info;
  } else if (locationResourceState === "download-failed") {
    locationStatusLabel = "Download failed";
    locationStatusColor = THEME_COLORS.danger;
  } else if (locationStatus.suspended) {
    locationStatusLabel = "Paused while indexing files";
  } else if (locationStatus.paused) {
    locationStatusLabel = "Paused";
  } else if (locationStatus.total > 0) {
    locationStatusLabel = `${locationIndexPercentage}%`;
  }

  const saveSettings = useCallback(
    async (next) => {
      applySettings(next);
      try {
        const res = await ipc("save-settings", next);
        if (!res.success) console.error("Failed to save settings:", res.error);
      } catch (err) {
        console.error("Error saving settings:", err);
      }
    },
    [applySettings, ipc],
  );

  const updateSettings = useCallback((patch) => {
    setSettings((prev) => ({ ...prev, ...patch }));
  }, []);

  const handleCheckbox = (key) => (e) =>
    updateSettings({ [key]: e.target.checked });
  const handleSelect = (key) => (e) =>
    updateSettings({ [key]: e.target.value });

  const handleUsernameChange = (e) => {
    const v = e.target.value;
    if (
      v !== "" &&
      (v.length > 32 ||
        /\s{2,}/.test(v) ||
        !/^[a-zA-Z0-9 _-]+$/.test(v) ||
        /^\s|\s$/.test(v))
    )
      return;
    updateSettings({ username: v });
  };

  const handleSetDriveLetter = useCallback((folder, customLetter) => {
    setSettings((prev) => {
      const next = { ...(prev.driveLetterMap || {}) };
      if (customLetter === null || customLetter === undefined) {
        delete next[folder];
      } else {
        next[folder] = customLetter;
      }
      return { ...prev, driveLetterMap: next };
    });
  }, []);

  const handleToggleFolderVisibility = useCallback((folder) => {
    setSettings((prev) => {
      const hiddenFolders = prev.hiddenFolders || [];
      return {
        ...prev,
        hiddenFolders: hiddenFolders.includes(folder)
          ? hiddenFolders.filter((path) => path !== folder)
          : [...hiddenFolders, folder],
      };
    });
  }, []);

  const togglePreviewMetadataField = useCallback((field) => {
    setSettings((prev) => {
      const visibleFields = Array.isArray(prev.previewMetadataFields)
        ? prev.previewMetadataFields
        : DEFAULT_PREVIEW_METADATA_FIELDS;
      return {
        ...prev,
        previewMetadataFields: visibleFields.includes(field)
          ? visibleFields.filter((id) => id !== field)
          : [...visibleFields, field],
      };
    });
  }, []);

  // ─── Effects ────────────────────────────────────────────────────────────────

  useEffect(() => {
    ipc("get-settings").then((loaded) => {
      if (loaded) setSettings({ driveLetterMap: {}, hiddenFolders: [], ...loaded });
    });
    new Image().src = `${process.env.PUBLIC_URL}/logo-v2-orbit-bright-white-shadow-small.png`;
  }, [ipc]);

  useEffect(() => {
    let interval;

    fetchLocationStatus();
    interval = setInterval(fetchLocationStatus, 4000);

    // optional: live updates if you later emit events
    const handler = (data) => {
      if (data) {
        setLocationStatus((current) => ({
          ...data,
          resource: data.resource ?? current.resource,
        }));
        if (!data.pausePending) setIsTogglingLocation(false);
      }
    };

    const unsubscribe = window.electron.ipcRenderer.on("location-progress", handler);
    const unsubscribeResource = window.electron.ipcRenderer.on(
      "resource-status",
      (resource) => {
        if (resource?.id === "places") {
          setLocationStatus((current) => ({ ...current, resource }));
        }
      },
    );

    return () => {
      clearInterval(interval);
      unsubscribe?.();
      unsubscribeResource?.();
    };
  }, [fetchLocationStatus]);

  useEffect(() => {
    if (newTab) setSelectedTab(newTab);
  }, [newTab]);

  useEffect(() => {
    saveSettings(settings);
  }, [settings]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    const handleProgress = (data) => {
      if (data && typeof data === "object") {
        const { filename, processed, total, percentage } = data;
        setIndexingStatus(
          total > 0
            ? `Indexing: ${processed}/${total} files (${percentage}%)`
            : filename
              ? `Indexing: ${filename}`
              : "Indexing files...",
        );
      } else {
        setIndexingStatus(data ? `Indexing: ${data}` : "Indexing files...");
      }
    };
    return window.electron.ipcRenderer.on("indexing-progress", handleProgress);
  }, []);

  // ─── Folder actions ──────────────────────────────────────────────────────────

  const startIndex = async (folders) => {
    if (!folders.length) {
      setIndexingStatus("Please select at least one folder to index");
      return;
    }
    setIsIndexing(true);
    setShowToolsPopup(false);
    try {
      const result = await ipc("index-files", folders);
      if (result.success) {
        setIndexingStatus(null);
      } else {
        setIndexingStatus(`Error: ${result.error}`);
      }
    } catch (err) {
      console.error("Error indexing files:", err);
      setIndexingStatus("Error occurred during indexing");
    }
    setIsIndexing(false);
  };

  const selectFolders = async () => {
    try {
      const folders = await ipc("select-folders");
      if (!folders.length) return;
      setSettings((prev) => {
        const existing = prev.indexedFolders.map(normalizePath);
        const unique = folders.filter(
          (f) => !existing.includes(normalizePath(f)),
        );
        startIndex(folders);
        return { ...prev, indexedFolders: [...prev.indexedFolders, ...unique] };
      });
    } catch (err) {
      console.error("Error selecting folders:", err);
    }
  };

  const doRemoveFolder = async (folderPath) => {
    setSettings((prev) => {
      const nextMap = { ...(prev.driveLetterMap || {}) };
      const nextHiddenFolders = (prev.hiddenFolders || []).filter(
        (folder) => folder !== folderPath,
      );
      delete nextMap[folderPath];
      return {
        ...prev,
        indexedFolders: prev.indexedFolders.filter((f) => f !== folderPath),
        driveLetterMap: nextMap,
        hiddenFolders: nextHiddenFolders,
      };
    });
    try {
      const res = await ipc("remove-folder-data", folderPath);
      if (!res.success)
        console.error("Failed to remove folder data:", res.error);
    } catch (err) {
      console.error("Error removing folder:", err);
    }
  };

  const removeFolder = (folderPath) => {
    setConfirmPopup({
      message: `Remove this source?`,
      subMessage: folderPath,
      onConfirm: () => {
        setConfirmPopup(null);
        doRemoveFolder(folderPath);
      },
    });
  };

  const doRemoveAll = async () => {
    for (const folder of settings.indexedFolders) {
      try {
        const res = await ipc("remove-folder-data", folder);
        if (!res.success)
          console.error("Failed to remove folder data:", res.error);
      } catch (err) {
        console.error("Error removing folder:", err);
      }
    }
    updateSettings({ indexedFolders: [], driveLetterMap: {}, hiddenFolders: [] });
  };

  const handleRemoveAll = () => {
    setConfirmPopup({
      message: "Remove ALL indexed sources?",
      subMessage:
        "This will delete all index data and thumbnails. This cannot be undone.",
      onConfirm: () => {
        setConfirmPopup(null);
        doRemoveAll();
      },
    });
  };

  // ─── Tool actions ────────────────────────────────────────────────────────────

  const runTool = useCallback(
    async (channel, label, after) => {
      setIndexingStatus(`${label}...`);
      setIsIndexing(true);
      setShowToolsPopup(false);

      try {
        const result = await ipc(channel);

        setIndexingStatus(
          result.success ? result.message : `Error: ${result.error}`,
        );

        if (result.success && after) {
          await after(result);
        }

        if (result.success) {
          setTimeout(() => setIndexingStatus(null), 5000);
        }
      } catch (err) {
        setIndexingStatus(`Error: ${err.message}`);
      }

      setIsIndexing(false);
    },
    [ipc],
  );

  const fixThumbnails = () => runTool("fix-thumbnails", "Queuing thumbnail verification");
  const retryFailedThumbnails = () => runTool("thumbnail-retry-failed", "Queuing failed thumbnails");
  const fixIDs = () => runTool("fix-media-ids", "Fixing media IDs");
  const detectScreenshots = () =>
    runTool("detect-screenshots", "Re-detecting capture types");
  const cleanupThumbnails = () =>
    runTool("cleanup-thumbnails", "Scanning for orphaned thumbnails");
  const cleanupOrphanedIndexData = () => {
    setShowToolsPopup(false);
    setConfirmPopup({
      message: "Clean up indexing data?",
      subMessage:
        "This removes Smart Search, Places, and Text Recognition data for files that are no longer indexed.",
      onConfirm: () => {
        setConfirmPopup(null);
        runTool("cleanup-orphaned-index-data", "Cleaning up indexing data");
      },
    });
  };

  const rebuildFacialRecognition = async () => {
    setShowToolsPopup(false);
    let status;
    try {
      status = await ipc("facial-recognition:get-status");
    } catch (error) {
      setIndexingStatus(`Error: ${error.message}`);
      return;
    }
    if (!status?.resource?.installed) {
      setIndexingStatus("Download Facial Recognition in Settings before rebuilding it.");
      return;
    }
    setConfirmPopup({
      message: "Rebuild facial recognition?",
      subMessage:
        "This clears detected faces and People groups, then scans your library again.",
      onConfirm: async () => {
        setConfirmPopup(null);
        setIndexingStatus("Rebuilding facial recognition...");
        setIsIndexing(true);
        try {
          const result = await ipc("facial-recognition:rebuild");
          setIndexingStatus(
            result?.ok
              ? "Facial recognition rebuild started."
              : `Error: ${result?.error || "Unable to start facial-recognition rebuild."}`,
          );
          if (result?.ok) setTimeout(() => setIndexingStatus(null), 5000);
        } catch (error) {
          setIndexingStatus(`Error: ${error.message}`);
        } finally {
          setIsIndexing(false);
        }
      },
    });
  };

  const openBackupPopup = async () => {
    setShowBackupPopup(true);
    setBackupStatus(null);
    setBackupPreview(null);
    try {
      const preview = await ipc("get-backup-preview");
      if (preview.success) {
        setBackupPreview(preview);
        setBackupFilename(preview.defaultFilename);
      } else {
        setBackupStatus({ type: "error", message: preview.error });
      }
    } catch (err) {
      console.error("Error fetching backup preview:", err);
      setBackupStatus({ type: "error", message: err.message });
    }
  };

  const handleCreateBackup = async () => {
    setIsCreatingBackup(true);
    setBackupStatus(null);
    try {
      const result = await ipc("create-backup", backupFilename);
      if (result.canceled) {
        // user dismissed the save dialog — leave popup open, no message
      } else if (result.success) {
        setBackupStatus({
          type: "success",
          message: `Backup saved to ${result.filePath}`,
        });
      } else {
        setBackupStatus({
          type: "error",
          message: result.error || "Failed to create backup",
        });
      }
    } catch (err) {
      setBackupStatus({ type: "error", message: err.message });
    }
    setIsCreatingBackup(false);
  };

  const openAppLocation = () => ipc("open-orbit-location");
  const openDataLocation = () => ipc("open-data-location");
  const openResourcesLocation = () => ipc("open-resources-location");
  const toggleFullscreen = () => ipc("toggle-fullscreen");

  // ─── Render ──────────────────────────────────────────────────────────────────

  return (
    <div className="settings-view">
      <div className="settings-main">
        <div className="settings-list">
          <h2>Settings</h2>
          <ul>
            {TABS.map((tab) => (
              <li
                key={tab}
                className={`settings-list-item ${selectedTab === tab ? "settings-list-active" : ""}`}
                onClick={() => setSelectedTab(tab)}
              >
                <FontAwesomeIcon icon={TAB_ICONS[tab]} />
                <span>{tab}</span>
              </li>
            ))}
          </ul>
        </div>

        <div className="settings-content">
          {selectedTab === "User" && (
            <div>
              <SettingsRow>
                <span>Username:</span>
                <input
                  className="settings-content-input"
                  type="text"
                  value={settings.username}
                  onChange={handleUsernameChange}
                />
              </SettingsRow>
              <SettingsRow>
                <span>Birthdate:</span>
                <input
                  className="settings-content-input"
                  type="date"
                  style={{ colorScheme: "var(--native-color-scheme)" }}
                  value={settings.birthDate}
                  onChange={handleSelect("birthDate")}
                />
              </SettingsRow>
            </div>
          )}

          {selectedTab === "Explorer" && (
            <div>
              <SettingsRow>
                <div className="slider-wrapper">
                  <label className="switch">
                    <input
                      type="checkbox"
                      checked={settings.adjustHeicColors ?? true}
                      onChange={handleCheckbox("adjustHeicColors")}
                    />
                    <div className="slider round"></div>
                  </label>
                </div>
                <span>Adjust HEIC colors</span>
                <span className="settings-hint">
                  Recommended. Improves color accuracy for HEIC photos.
                </span>
              </SettingsRow>
              <SettingsRow>
                <div className="slider-wrapper">
                  <label className="switch">
                    <input
                      type="checkbox"
                      checked={!!settings.hideScreenshotsAndScreenRecordings}
                      onChange={handleCheckbox(
                        "hideScreenshotsAndScreenRecordings",
                      )}
                    />
                    <div className="slider round"></div>
                  </label>
                </div>
                <span>Hide screenshots and screen recordings</span>
                <span className="settings-hint">
                  Experimental. Detection is not always accurate, so this may
                  hide some photos or videos that are not screen captures.
                </span>
              </SettingsRow>
              <SettingsRow>
                <div className="slider-wrapper">
                  <label className="switch">
                    <input
                      type="checkbox"
                      checked={!!settings.preloadHeic}
                      onChange={handleCheckbox("preloadHeic")}
                    />
                    <div className="slider round"></div>
                  </label>
                </div>
                <span>Preload HEIC on hover</span>
                <span className="settings-hint">
                  Experimental. Can significantly reduce loading times for HEIC
                  files by decoding them in the background while hovering.
                </span>
              </SettingsRow>
              <SettingsRow>
                <div className="slider-wrapper">
                  <label className="switch">
                    <input
                      type="checkbox"
                      checked={settings.showThumbnailWhileFullImageLoads ?? false}
                      onChange={handleCheckbox(
                        "showThumbnailWhileFullImageLoads",
                      )}
                    />
                    <div className="slider round"></div>
                  </label>
                </div>
                <span>Show thumbnail while full image loads</span>
              </SettingsRow>
              <SettingsRow>
                <span>Unavailable behaviour:</span>
                <select
                  value={settings.unavailableBehaviour ?? "overlay"}
                  onChange={handleSelect("unavailableBehaviour")}
                  className="settings-itemstyle-select"
                >
                  <option value="overlay">
                    Show overlay &amp; don't load (default)
                  </option>
                  <option value="thumbnail">Use thumbnail</option>
                </select>
              </SettingsRow>
              <SettingsRow>
                <span>Default sort:</span>
                <select
                  value={settings.defaultSort ?? "media_id"}
                  onChange={handleSelect("defaultSort")}
                  className="settings-itemstyle-select"
                >
                  <option value="media_id">ID (default)</option>
                  <option value="name">Name</option>
                  <option value="create_date">Date Taken</option>
                  <option value="created">Date Created</option>
                  <option value="size">File Size</option>
                  <option value="random">Random</option>
                </select>
              </SettingsRow>
              <SettingsRow>
                <label htmlFor="mosaic-layout">Mosaic layout (10-30% zoom)</label>
                <select
                  id="mosaic-layout"
                  value={settings.mosaicLayout ?? "mobile"}
                  onChange={handleSelect("mosaicLayout")}
                  className="settings-itemstyle-select"
                >
                  <option value="mobile">Mobile (default)</option>
                  <option value="wide">Wide</option>
                  <option value="full">Full</option>
                </select>
              </SettingsRow>
              <SettingsRow>
                <span>Preview metadata:</span>
                <button
                  className="settings-normal-button"
                  onClick={() => setShowPreviewMetadataPopup(true)}
                >
                  Manage fields
                </button>
              </SettingsRow>
              {/* <SettingsRow>
                <span>Explorer layout:</span>
                <select
                  value={settings.explorerLayout}
                  onChange={(e) => {
                    const val = e.target.value;
                    updateSettings({ explorerLayout: val, ...(val !== "grid" ? { noGutters: false } : {}) });
                  }}
                  className="settings-itemstyle-select"
                >
                  <option value="grid">Grid (default)</option>
                  <option value="justified">Justified (collage)</option>
                </select>
              </SettingsRow> */}
              <SettingsRow>
                <span
                  style={
                    settings.explorerLayout !== "grid" ? { opacity: 0.4 } : {}
                  }
                >
                  Item text:
                </span>
                <select
                  value={settings.itemText ?? "filename"}
                  onChange={handleSelect("itemText")}
                  className="settings-itemstyle-select"
                  disabled={settings.explorerLayout !== "grid"}
                  style={
                    settings.explorerLayout !== "grid"
                      ? { opacity: 0.4, cursor: "not-allowed" }
                      : {}
                  }
                >
                  <option value="filename">Filename (default)</option>
                  <option value="datetime">Date</option>
                  <option value="none">None</option>
                </select>
              </SettingsRow>
              <SettingsRow>
                <div className="slider-wrapper">
                  <label className="switch">
                    <input
                      type="checkbox"
                      checked={!!settings.noGutters}
                      onChange={handleCheckbox("noGutters")}
                      disabled={settings.explorerLayout !== "grid"}
                    />
                    <div className="slider round"></div>
                  </label>
                </div>
                <span
                  style={
                    settings.explorerLayout !== "grid" ? { opacity: 0.4 } : {}
                  }
                >
                  No gutters
                </span>
              </SettingsRow>
              <SettingsRow>
                <div className="slider-wrapper">
                  <label className="switch">
                    <input
                      type="checkbox"
                      checked={settings.explorerDateScroll ?? true}
                      onChange={handleCheckbox("explorerDateScroll")}
                    />
                    <div className="slider round"></div>
                  </label>
                </div>
                <span>Show timeline overlay</span>
              </SettingsRow>
              <SettingsRow>
                <span>Preset filter:</span>
                <select
                  value={settings.mediaFilter ?? "none"}
                  onChange={handleSelect("mediaFilter")}
                  className="settings-itemstyle-select"
                >
                  <option value="none">None (default)</option>
                  <option value="extra_contrast">Extra Contrast</option>
                  <option value="extra_bright">Extra Bright</option>
                  <option value="extra_contrast_extra_bright">
                    Extra Contrast + Extra Bright
                  </option>
                  <option value="extra_saturation">Extra Saturation</option>
                  <option value="inverted">Inverted</option>
                  <option value="inverted_pro">Inverted Pro</option>
                  <option value="inverted_pro_bright">
                    Inverted Pro Bright
                  </option>
                  <option value="inverted_extra_contrast">
                    Inverted + Extra Contrast
                  </option>
                  <option value="inverted_extra_bright">
                    Inverted + Extra Bright
                  </option>
                  <option value="inverted_extra_contrast_extra_bright">
                    Inverted + Extra Contrast + Extra Bright
                  </option>
                  <option value="grayscale">Grayscale</option>
                  <option value="grayscale_extra_contrast">
                    Grayscale + Extra Contrast
                  </option>
                  <option value="grayscale_extra_bright">
                    Grayscale + Extra Bright
                  </option>
                </select>
              </SettingsRow>
            </div>
          )}

          {selectedTab === "Map" && (
            <div>
              <SettingsRow>
                <span>Map style:</span>
                <select
                  value={settings.mapStyle ?? "default"}
                  onChange={handleSelect("mapStyle")}
                  className="settings-itemstyle-select"
                >
                  <option value="default">Default</option>
                  <option value="dark">Dark</option>
                  <option value="grayscale">Grayscale</option>
                </select>
              </SettingsRow>
            </div>
          )}

          {selectedTab === "Stats" && (
            <div>
              <SettingsRow>
                <span>Table style:</span>
                <select
                  value={settings.tableStyle ?? "comfortable"}
                  onChange={handleSelect("tableStyle")}
                  className="settings-itemstyle-select"
                >
                  <option value="dense">Dense</option>
                  <option value="compact">Compact</option>
                  <option value="comfortable">Comfortable (default)</option>
                  <option value="tall">Tall</option>
                </select>
              </SettingsRow>
              <SettingsRow>
                <div className="slider-wrapper">
                  <label className="switch">
                    <input
                      type="checkbox"
                      checked={!!settings.excludeScreenCapturesFromMilestones}
                      onChange={handleCheckbox("excludeScreenCapturesFromMilestones")}
                    />
                    <div className="slider round"></div>
                  </label>
                </div>
                <span>Exclude screenshots & screen recordings from Milestones</span>
              </SettingsRow>
            </div>
          )}

          {selectedTab === "Memories" && (
            <div>
              <SettingsRow>
                <span>Open memories in:</span>
                <select
                  value={settings.openMemoriesIn ?? "explorer"}
                  onChange={handleSelect("openMemoriesIn")}
                  className="settings-itemstyle-select"
                >
                  <option value="explorer">Explorer (default)</option>
                  <option value="shuffle">Shuffle</option>
                  <option value="map">Map</option>
                </select>
              </SettingsRow>
              <SettingsRow>
                <span>Memories layout:</span>
                <select
                  value={settings.memoriesLayout ?? "list"}
                  onChange={handleSelect("memoriesLayout")}
                  className="settings-itemstyle-select"
                >
                  <option value="list">List (default)</option>
                  <option value="grid">Grid</option>
                </select>
              </SettingsRow>
            </div>
          )}

          {selectedTab === "Places" && (
            <div>
              <SettingsRow>
                <span>Coordinate selection:</span>
                <select
                  value={settings.placesSelectionMode ?? "smart"}
                  onChange={handleSelect("placesSelectionMode")}
                  className="settings-itemstyle-select"
                >
                  <option value="smart">Smart (recommended)</option>
                  <option value="smallest">Smallest division</option>
                </select>
                <span className="settings-hint">
                  Changing this regenerates all location data.
                </span>
              </SettingsRow>

              <SettingsRow>
                <span>Country names:</span>
                <select
                  value={settings.placesCountryNames ?? "name"}
                  onChange={handleSelect("placesCountryNames")}
                  className="settings-itemstyle-select"
                >
                  <option value="name">Name</option>
                  <option value="code">Code</option>
                </select>
              </SettingsRow>

              <SettingsRow>
                <span>Region names:</span>
                <select
                  value={
                    settings.placesRegionNames === "local" ||
                    settings.placesRegionNames === "code"
                      ? settings.placesRegionNames
                      : "english"
                  }
                  onChange={handleSelect("placesRegionNames")}
                  className="settings-itemstyle-select"
                >
                  <option value="english">English name if available</option>
                  <option value="local">Local name</option>
                  <option value="code">Code</option>
                </select>
              </SettingsRow>

              <SettingsRow>
                <span>Place names:</span>
                <select
                  value={settings.placesNameDisplay ?? "english"}
                  onChange={handleSelect("placesNameDisplay")}
                  className="settings-itemstyle-select"
                >
                  <option value="english">English name if available</option>
                  <option value="local">Local name</option>
                </select>
              </SettingsRow>

              <SettingsRow>
                <div className="slider-wrapper">
                  <label className="switch">
                    <input
                      type="checkbox"
                      checked={!!settings.placesChronological}
                      onChange={handleCheckbox("placesChronological")}
                    />
                    <div className="slider round"></div>
                  </label>
                </div>
                <span>Chronological mode</span>
                <span className="settings-hint">
                  Shows each visit to a place separately.
                </span>
              </SettingsRow>

              <SettingsRow>
                <span>Sort places by:</span>
                <select
                  value={settings.placesSortBy ?? "count"}
                  onChange={handleSelect("placesSortBy")}
                  disabled={!!settings.placesChronological}
                  className="settings-itemstyle-select"
                >
                  <option value="count">Item count (default)</option>
                  <option value="last_visit">Last visit</option>
                  <option value="population">Population</option>
                  <option value="alphabetical">Alphabetical</option>
                </select>
              </SettingsRow>

              <SettingsRow>
                <span>Thumbnails:</span>
                <select
                  value={settings.placesThumbnails ?? "random"}
                  onChange={handleSelect("placesThumbnails")}
                  className="settings-itemstyle-select"
                >
                  <option value="random">Random (default)</option>
                  <option value="last_visit">Last visit</option>
                </select>
              </SettingsRow>

              <SettingsRow>
                <span>Subtitles:</span>
                <select
                  value={settings.placesSubtitles ?? "count"}
                  onChange={handleSelect("placesSubtitles")}
                  className="settings-itemstyle-select"
                >
                  <option value="count">Item count (default)</option>
                  <option value="last_visit">Last visit</option>
                </select>
              </SettingsRow>

              <SettingsRow>
                <span>Minimum item count:</span>
                <input
                  type="number"
                  min={1}
                  value={settings.placesMinCount ?? 1}
                  onChange={(e) =>
                    updateSettings({
                      placesMinCount: Math.max(1, Number(e.target.value) || 1),
                    })
                  }
                  className="settings-content-input"
                  style={{ width: 100 }}
                />
              </SettingsRow>

              <SettingsRow>
                <div className="slider-wrapper">
                  <label className="switch">
                    <input
                      type="checkbox"
                      checked={!!settings.placesExcludeFlights}
                      onChange={handleCheckbox("placesExcludeFlights")}
                    />
                    <div className="slider round"></div>
                  </label>
                </div>

                <span>Exclude flights</span>
                <span className="settings-hint">
                  Hides items with altitude higher than 9000 meters.
                </span>
              </SettingsRow>
            </div>
          )}

          {selectedTab === "People" && (
            <div>
              <SettingsRow>
                <div className="slider-wrapper">
                  <label className="switch">
                    <input
                      type="checkbox"
                      checked={!!settings.showHiddenPeople}
                      onChange={handleCheckbox("showHiddenPeople")}
                    />
                    <div className="slider round"></div>
                  </label>
                </div>
                <span>Show hidden people</span>
              </SettingsRow>

              <SettingsRow>
                <span>Minimum photos:</span>
                <input
                  type="number"
                  min={1}
                  max={1000}
                  step={1}
                  value={settings.peopleMinPhotos ?? 1}
                  onChange={(event) => {
                    const value = Number(event.target.value);
                    updateSettings({
                      peopleMinPhotos: Number.isFinite(value)
                        ? Math.min(1000, Math.max(1, Math.floor(value)))
                        : 1,
                    });
                  }}
                  className="settings-content-input"
                  style={{ width: 100 }}
                />
              </SettingsRow>
            </div>
          )}

          {selectedTab === "Media" && (
            <div>
              <h3>Indexed sources</h3>
              <FolderList
                folders={settings.indexedFolders}
                onRemoveFolder={removeFolder}
                folderStatuses={folderStatuses}
                driveLetterMap={settings.driveLetterMap || {}}
                onSetDriveLetter={handleSetDriveLetter}
                hiddenFolders={settings.hiddenFolders || []}
                onToggleFolderVisibility={handleToggleFolderVisibility}
              />
              <div className="settings-media-buttons">
                <button
                  className="welcome-popup-select-folders-btn"
                  onClick={selectFolders}
                  disabled={isIndexing}
                >
                  Add Source
                </button>
                <button
                  className="welcome-popup-select-folders-btn"
                  onClick={handleRemoveAll}
                  disabled={
                    isIndexing || (settings && !settings.indexedFolders.length)
                  }
                >
                  Remove All
                </button>
                <button
                  className="welcome-popup-select-folders-btn"
                  onClick={() => setShowToolsPopup(true)}
                  disabled={isIndexing}
                >
                  Tools
                </button>
              </div>
              {indexingStatus && (
                <div className="welcome-popup-status indexing-status">
                  <span>{indexingStatus}</span>
                  <br />
                  <span>Don't close the app</span>
                </div>
              )}
              <h3 style={{ marginTop: 18, paddingTop: 12, borderTop: "1px solid var(--color-border-subtle)" }}>Thumbnails</h3>
              <div style={{ marginTop: 10 }}><ThumbnailStatus /></div>
              <h3 style={{ marginTop: 18 }}>Smart Search</h3>
              {/* ── Smart Search Status ── */}
              <div style={{ marginTop: 10 }}>
                <SmartSearchStatus />
              </div>
              <h3 style={{ marginTop: 18 }}>Places</h3>

              <div
                className="smart-search-status-panel"
                style={{ marginTop: 10 }}
              >
                <div className="smart-search-status-header">
                  <span className="smart-search-status-title">Locations</span>

                  <span
                    className="smart-search-status-badge"
                    style={{ color: locationStatusColor }}
                  >
                    {locationStatusLabel}
                  </span>
                </div>

                {(locationResourceBusy || locationStatus.total > 0) && (
                  <>
                    <div className="smart-search-status-bar-track">
                      <div
                        className="smart-search-status-bar-fill"
                        style={{
                          width: `${locationProgressPercentage}%`,
                          backgroundColor: THEME_COLORS.info,
                        }}
                      />
                    </div>

                  </>
                )}
                <div className="smart-search-status-counts-row">
                  {locationResourceBusy ? (
                    <div className="smart-search-status-counts">
                      {locationResource.downloadedBytes
                        ? `${formatBytes(locationResource.downloadedBytes)} / ${formatBytes(locationResource.totalBytes)}`
                        : "Preparing download..."}
                    </div>
                  ) : locationStatus.total > 0 ? (
                    <div className="smart-search-status-counts">
                      {locationStatus.done.toLocaleString()} /{" "}
                      {locationStatus.total.toLocaleString()} locations
                    </div>
                  ) : null}
                  {locationResourceUnavailable ? (
                    <button
                      className="smart-search-status-button"
                      onClick={downloadLocationResource}
                      disabled={isRequestingLocationDownload}
                    >
                      Download ({locationResource.downloadSizeLabel ?? "541 MB"})
                    </button>
                  ) : locationResourceBusy ? (
                    <button className="smart-search-status-button" disabled>
                      {locationResourceState === "downloading"
                        ? `Downloading ${locationResource.progressPercent ?? 0}%`
                        : "Installing..."}
                    </button>
                  ) : (
                    <button
                      className="smart-search-status-button"
                      onClick={toggleLocationPaused}
                      disabled={isTogglingLocation || locationStatus.pausePending}
                    >
                      {locationStatus.paused ? "Resume" : "Pause"}
                    </button>
                  )}
                </div>
                {locationResource.error && (
                  <div className="smart-search-status-error">
                    {locationResource.error}
                  </div>
                )}
              </div>
              <h3 style={{ marginTop: 18 }}>Text Recognition</h3>
              <div style={{ marginTop: 10 }}>
                <OcrStatus />
              </div>
              <h3 style={{ marginTop: 18 }}>Facial Recognition</h3>
              <div style={{ marginTop: 10 }}>
                <FacialRecognitionStatus />
              </div>
            </div>
          )}

          {selectedTab === "Storage" && (
            <div>
              <SettingsRow>
                <button
                  className="settings-normal-button"
                  onClick={openAppLocation}
                >
                  Open app folder
                </button>
              </SettingsRow>
              <SettingsRow>
                <button
                  className="settings-normal-button"
                  onClick={openDataLocation}
                >
                  Open data folder
                </button>
              </SettingsRow>
              <SettingsRow>
                <button
                  className="settings-normal-button"
                  onClick={openResourcesLocation}
                >
                  Open resources folder
                </button>
              </SettingsRow>
              <SettingsRow>
                <button
                  className="settings-normal-button"
                  onClick={openBackupPopup}
                >
                  Create Backup
                </button>
              </SettingsRow>
              <SettingsRow>
                <span>Storage usage:</span>
                <button
                  aria-label="Refresh storage usage"
                  aria-describedby="storage-usage-status"
                  className="settings-normal-button storage-usage-refresh"
                  onClick={refreshStorageUsage}
                  disabled={isFetchingUsage}
                >
                  {isFetchingUsage ? "Refreshing..." : "Refresh"}
                </button>
              </SettingsRow>
              <div id="storage-usage-status" className="storage-usage-status" role="status">
                {isFetchingUsage && <span>{storageUsage ? "Refreshing storage usage..." : "Calculating storage usage..."}</span>}
                {!isFetchingUsage && isLoadingUsage && <span>Checking storage usage...</span>}
                {!isFetchingUsage && !isLoadingUsage && !storageUsage && !storageError && (
                  <span>Storage usage will be calculated shortly.</span>
                )}
                {storageUpdatedAt !== null && (
                  <span>Last updated: <time dateTime={new Date(storageUpdatedAt).toISOString()}>
                    {new Date(storageUpdatedAt).toLocaleString()}
                  </time></span>
                )}
              </div>
              {storageError && (
                <div className="storage-usage-error" role="alert">
                  Could not refresh storage usage: {storageError} Use Refresh to try again.
                </div>
              )}
              {storageWarnings.length > 0 && (
                <p className="storage-usage-warning">
                  Some database size details are unavailable. Storage totals are still shown.
                </p>
              )}

              {storageUsage &&
                (() => {
                  const {
                    appStorageUsed,
                    dbSize,
                    dbFileSize,
                    walSize = 0,
                    shmSize = 0,
                    thumbSize,
                    resourcesSize = 0,
                    tables = {},
                  } = storageUsage;

                  const tableDefs = [
                    { key: "files", label: "File Index", color: "#a78bfa" },
                    {
                      key: "embeddings",
                      label: "Smart Search",
                      color: "#60a5fa",
                    },
                    { key: "locations", label: "Places", color: "#f59e0b" },
                    {
                      key: "text_recognition",
                      label: "Text Recognition",
                      color: "rgb(109 124 131)",
                    },
                    {
                      key: "facial_recognition",
                      label: "Facial Recognition",
                      color: "rgb(225 251 113)",
                    },
                    { key: "memories", label: "Memories", color: "#f472b6" },
                    { key: "tags", label: "Tags", color: "#34d399" },
                    {
                      key: "removed_files",
                      label: "Removed",
                      color: "#fb523c",
                    },
                  ];

                  const dbOtherBytes = Math.max(
                    0,
                    dbSize -
                      tableDefs.reduce(
                        (s, d) => s + (tables[d.key]?.bytes ?? 0),
                        0,
                      ),
                  );

                  const databaseSegments = [
                    ...tableDefs.map((d) => ({
                      label: d.label,
                      color: d.color,
                      bytes: tables[d.key]?.bytes ?? 0,
                    })),
                    {
                      label: "DB overhead",
                      color: "#afafaf",
                      bytes: dbOtherBytes,
                    },
                  ].filter((s) => s.bytes > 0);

                  const storageSegments = [
                    { label: "Thumbnails", color: "#fbbf24", bytes: thumbSize },
                    { label: "Resources", color: "#22c55e", bytes: resourcesSize },
                    { label: "Database", color: "#afafaf", bytes: dbSize },
                  ].filter((s) => s.bytes > 0);

                  // The full distribution bar excludes App Total, which is the
                  // parent total rather than an additive segment.
                  const segments = [...databaseSegments, ...storageSegments.filter(segment => segment.label !== "Database")];
                  const total = dbSize + thumbSize + resourcesSize || 1;
                  const databaseTotal = dbSize || 1;

                  const topItems = [
                    {
                      color: "#7e30fa",
                      label: "App Total",
                      val: appStorageUsed,
                    },
                  ];

                  const storageItems = [
                    { color: "#fbbf24", label: "Thumbnails", val: thumbSize },
                    { color: "#22c55e", label: "Resources", val: resourcesSize },
                    { color: "#afafaf", label: "Database", val: dbSize },
                  ];

                  const tableItems = tableDefs.map((d) => ({
                    color: d.color,
                    label: d.label,
                    val: tables[d.key]?.bytes ?? 0,
                    rows: tables[d.key]?.rows ?? 0,
                  }));

                  const dot = (color) => (
                    <div
                      style={{
                        width: 10,
                        height: 10,
                        borderRadius: "50%",
                        backgroundColor: color,
                        flexShrink: 0,
                      }}
                    />
                  );

                  const renderBar = (barSegments, barTotal, marginTop = 8) => (
                    <div
                      style={{
                        display: "flex",
                        height: 10,
                        borderRadius: 6,
                        overflow: "hidden",
                        marginTop,
                        width: "40%",
                        gap: 2,
                        marginBottom: 6,
                      }}
                    >
                      {barSegments.map((segment) => (
                        <div
                          key={segment.label}
                          title={`${segment.label}: ${formatBytes(segment.bytes)}`}
                          style={{
                            width: `${(segment.bytes / barTotal) * 100}%`,
                            backgroundColor: segment.color,
                            minWidth: segment.bytes > 0 ? 3 : 0,
                            transition: "width 0.3s ease",
                          }}
                        />
                      ))}
                    </div>
                  );

                  return (
                    <>
                      {/* Distribution bar — db segments + thumbnails, no "App Total" wrapper */}
                      {renderBar(segments, total, 12)}
                      {/* Legend */}
                      <div
                        className="storage-bar-container"
                      >
                        <div className="storage-legend">
                          {/* App Total */}
                          {topItems.map(({ color, label, val }) => (
                            <span key={label} className="storage-legend-text">
                              {dot(color)}
                              {label}: {val > 0 ? formatBytes(val) : "0 Bytes"}
                            </span>
                          ))}

                          <div
                            style={{
                              width: "100%",
                              height: 1,
                              backgroundColor: "var(--color-surface-selected)",
                              margin: "6px 0",
                            }}
                          />

                          {/* Direct children of App Total */}
                          {renderBar(storageSegments, total)}
                          {storageItems.map(({ color, label, val }) => (
                            <React.Fragment key={label}>
                            <span className="storage-legend-text">
                              {dot(color)}
                              {label}: {val > 0 ? formatBytes(val) : "0 Bytes"}
                            </span>
                            {label === "Database" && Number.isFinite(dbFileSize) && (
                              <small className="storage-database-details" title="The journal can keep space allocated for reuse.">
                                Main file: {formatBytes(dbFileSize)} · Journal: {formatBytes(walSize)} · Shared memory: {formatBytes(shmSize)}
                              </small>
                            )}
                            </React.Fragment>
                          ))}

                          <div
                            style={{
                              width: "100%",
                              height: 1,
                              backgroundColor: "var(--color-surface-selected)",
                              margin: "6px 0",
                            }}
                          />

                          {/* Per-table breakdown */}
                          {renderBar(databaseSegments, databaseTotal)}
                          {tableItems.map(({ color, label, val, rows }) => (
                            <span key={label} className="storage-legend-text">
                              {dot(color)}
                              {label}: {val > 0 ? formatBytes(val) : "0 Bytes"}
                              <span style={{ color: THEME_COLORS.muted, marginLeft: 4 }}>
                                ({rows})
                              </span>
                            </span>
                          ))}
                        </div>
                      </div>
                    </>
                  );
                })()}
            </div>
          )}

          {selectedTab === "Controls" && (
            <div>
              <h3>General</h3>
              <SettingsRow>
                <span>Quick minimize:</span>
                <ShortcutKey>~</ShortcutKey> <span>or</span>{" "}
                <ShortcutKey>`</ShortcutKey>
              </SettingsRow>
              <br />
              <h3>Explorer</h3>
              {[
                {
                  label: "Show preview:",
                  keys: [
                    <ShortcutKey key="lmb">Left Mouse Button</ShortcutKey>,
                  ],
                },
                {
                  label: "Open fullscreen:",
                  keys: [
                    <ShortcutKey key="dlmb">
                      Double Left Mouse Button
                    </ShortcutKey>,
                  ],
                },
                {
                  label: "Open in default viewer:",
                  keys: [
                    <ShortcutKey key="shift">SHIFT</ShortcutKey>,
                    <span>+</span>,
                    <ShortcutKey key="lmb2">Left Mouse Button</ShortcutKey>,
                  ],
                },
                {
                  label: "Select or deselect additional items:",
                  keys: [
                    <ShortcutKey key="ctrl-select">CTRL</ShortcutKey>,
                    <span>+</span>,
                    <ShortcutKey key="lmb3">Left Mouse Button</ShortcutKey>,
                  ],
                },
                {
                  label: "Open item context menu:",
                  keys: [
                    <ShortcutKey key="rmb">Right Mouse Button</ShortcutKey>,
                  ],
                },
                {
                  label: "Navigate:",
                  keys: [
                    <ShortcutKey key="scroll">SCROLL</ShortcutKey>,
                    <span>or</span>,
                    <ShortcutKey key="arrows">
                      <FontAwesomeIcon icon={faArrowLeft} />{" "}
                      <FontAwesomeIcon icon={faArrowUp} />{" "}
                      <FontAwesomeIcon icon={faArrowDown} />{" "}
                      <FontAwesomeIcon icon={faArrowRight} />
                    </ShortcutKey>,
                  ],
                },
                {
                  label: "Scale grid:",
                  keys: [
                    <ShortcutKey key="ctrl">CTRL</ShortcutKey>,
                    <span>+</span>,
                    <ShortcutKey key="scroll">SCROLL</ShortcutKey>,
                  ],
                },
                {
                  label: "Jump through dates with the timeline (when enabled):",
                  keys: [
                    <ShortcutKey key="timeline">Click or Drag</ShortcutKey>,
                  ],
                },
                {
                  label: "Select all / deselect all in Add Media mode:",
                  keys: [
                    <ShortcutKey key="ctrl-all">CTRL</ShortcutKey>,
                    <span>+</span>,
                    <ShortcutKey key="a">A</ShortcutKey>,
                  ],
                },
                {
                  label: "Toggle several items in Add Media or Remove mode:",
                  keys: [<ShortcutKey key="drag-select">Drag</ShortcutKey>],
                },
                {
                  label: "Clear selection / close fullscreen:",
                  keys: [<ShortcutKey key="escape">ESC</ShortcutKey>],
                },
                {
                  label: "Toggle last used tag on selected item:",
                  keys: [<ShortcutKey key="t">T</ShortcutKey>],
                },
              ].map(({ label, keys }) => (
                <SettingsRow key={label}>
                  <span>{label}</span> {keys}
                </SettingsRow>
              ))}
              <br />
              <h3>Preview</h3>
              {[
                {
                  label: "Play / pause selected video:",
                  keys: [<ShortcutKey key="space">SPACE</ShortcutKey>],
                },
                {
                  label: "Zoom a fullscreen image:",
                  keys: [<ShortcutKey key="image-scroll">SCROLL</ShortcutKey>],
                },
                {
                  label: "Pan a zoomed fullscreen image:",
                  keys: [<ShortcutKey key="drag">Drag</ShortcutKey>],
                },
                {
                  label: "Reset fullscreen image zoom:",
                  keys: [
                    <ShortcutKey key="image-dblclick">
                      Double Left Mouse Button
                    </ShortcutKey>,
                  ],
                },
              ].map(({ label, keys }) => (
                <SettingsRow key={label}>
                  <span>{label}</span> {keys}
                </SettingsRow>
              ))}
              <br />
              <h3>People</h3>
              {[
                {
                  label: "View a person's media in Explorer:",
                  keys: [
                    <ShortcutKey key="people-view">Left Mouse Button</ShortcutKey>,
                  ],
                },
                {
                  label: "Open a person's face grid:",
                  keys: [
                    <ShortcutKey key="people-ctrl">CTRL</ShortcutKey>,
                    <span>+</span>,
                    <ShortcutKey key="people-lmb">Left Mouse Button</ShortcutKey>,
                  ],
                },
                {
                  label: "Open person context menu:",
                  keys: [
                    <ShortcutKey key="people-rmb">Right Mouse Button</ShortcutKey>,
                  ],
                },
              ].map(({ label, keys }) => (
                <SettingsRow key={label}>
                  <span>{label}</span> {keys}
                </SettingsRow>
              ))}
            </div>
          )}

          {selectedTab === "App" && (
            <div>
              <SettingsRow>
                <img
                  width="44"
                  src={`${process.env.PUBLIC_URL}/logo-v2-orbit-bright-white-shadow-small.png`}
                  alt="Orbit logo"
                />
                <span>Orbit 1.4.0</span>
              </SettingsRow>
              <SettingsRow>
                <span>Theme:</span>
                <select
                  className="settings-itemstyle-select"
                  value={settings.theme ?? "cosmic"}
                  onChange={handleSelect("theme")}
                >
                  <option value="cosmic">Cosmic</option>
                  <option value="midnight">Midnight</option>
                  <option value="glacier">Glacier</option>
                </select>
              </SettingsRow>
              <StartupSetting />
              <SettingsRow>
                <button
                  className="settings-normal-button"
                  onClick={toggleFullscreen}
                >
                  Toggle Fullscreen
                </button>
              </SettingsRow>
            </div>
          )}
        </div>
      </div>

      {/* ── Popups ── */}
      {showPreviewMetadataPopup && (
        <Popup
          title="Preview metadata"
          contentWidth="90%"
          actions={[
            {
              label: "Done",
              kind: "secondary",
              onClick: () => setShowPreviewMetadataPopup(false),
            },
          ]}
        >
          <p style={{ marginBottom: 12 }}>
            Choose the fields shown beneath media in the Preview Panel.
          </p>
          <div className="preview-metadata-fields-container">
            {PREVIEW_METADATA_FIELDS.map(({ id, label }) => {
              const visibleFields = Array.isArray(settings.previewMetadataFields)
                ? settings.previewMetadataFields
                : DEFAULT_PREVIEW_METADATA_FIELDS;
              return (
                <label
                  key={id}
                  style={{ display: "flex", alignItems: "center", gap: 8 }}
                >
                  <input
                    type="checkbox"
                    checked={visibleFields.includes(id)}
                    onChange={() => togglePreviewMetadataField(id)}
                  />
                  {label}
                </label>
              );
            })}
          </div>
        </Popup>
      )}
      {showToolsPopup && (
        <Popup
          title="Tools"
          width="min(760px, calc(100vw - 48px))"
          maxHeight="calc(100vh - 48px)"
          contentWidth="calc(100% - 40px)"
          bodyStyle={{ maxHeight: "calc(100vh - 180px)", overflowY: "auto", paddingRight: 6 }}
          actions={[
            {
              label: "Close",
              kind: "secondary",
              onClick: () => setShowToolsPopup(false),
            },
          ]}
        >
          <div className="tools-popup-content">
            {[
              {
                label: "Index New Files",
                description: "Scan your indexed sources and add files that are not in your library yet.",
                action: () => {
                  setShowToolsPopup(false);
                  startIndex(settings.indexedFolders);
                },
              },
              {
                label: "Check Status",
                description: "Check which indexed sources are currently connected and available.",
                action: () => {
                  setShowToolsPopup(false);
                  checkStatusses();
                },
              },
              {
                label: "Verify IDs",
                description: "Rebuild media IDs in date order to restore chronological sorting in your library.",
                action: () => {
                  setShowToolsPopup(false);
                  fixIDs();
                },
              },
              {
                label: "Verify Thumbnails",
                description: "Queue verification and background repair of thumbnails and smaller overview previews.",
                action: () => {
                  setShowToolsPopup(false);
                  fixThumbnails();
                },
              },
              {
                label: "Retry failed thumbnails",
                description: "Queue another attempt for failed thumbnails and unavailable sources. Paused generation stays paused.",
                action: retryFailedThumbnails,
              },
              {
                label: "Re-detect capture types",
                description: "Classify images and videos again as camera media, screenshots, or screen recordings.",
                action: () => {
                  setShowToolsPopup(false);
                  detectScreenshots();
                },
              },
              {
                label: "Cleanup Thumbnails",
                description: "Remove thumbnail files that no longer belong to indexed media.",
                action: () => {
                  setShowToolsPopup(false);
                  cleanupThumbnails();
                },
              },
              {
                label: "Clean Up Indexing Data",
                description: "Remove leftover Smart Search, Places, and Text Recognition data for files no longer in your library.",
                action: cleanupOrphanedIndexData,
              },
              {
                label: "Rebuild Facial Recognition",
                description: "Clear detected faces and People groups, then scan your library again.",
                action: rebuildFacialRecognition,
              },
              {
                label: "Refresh Metadata",
                description: "Choose files in Explorer and select which metadata fields to refresh.",
                action: () => {
                  setShowToolsPopup(false);
                  enterMetadataRefreshMode();
                },
              },
              {
                label: "Remove Mode",
                description: "Choose files in Explorer to remove from the index. Original files stay on disk.",
                action: () => {
                  setShowToolsPopup(false);
                  enterRemoveMode();
                },
              },
            ].map(({ label, description, action }) => (
              <div key={label} className="tools-popup-tool">
                <div>
                  <h3 className="tools-popup-tool-title">{label}</h3>
                  <p className="tools-popup-tool-description">{description}</p>
                </div>
                <button
                  className="welcome-popup-select-folders-btn tools-popup-run"
                  aria-label={`Run ${label}`}
                  onClick={action}
                >
                  Run
                </button>
              </div>
            ))}
          </div>
        </Popup>
      )}

      {confirmPopup && (
        <ConfirmPopup
          message={confirmPopup.message}
          subMessage={confirmPopup.subMessage}
          onConfirm={confirmPopup.onConfirm}
          onCancel={() => setConfirmPopup(null)}
        />
      )}

      {showBackupPopup && (
        <BackupPopup
          preview={backupPreview}
          filename={backupFilename}
          onFilenameChange={setBackupFilename}
          onCreate={handleCreateBackup}
          onClose={() => setShowBackupPopup(false)}
          isCreating={isCreatingBackup}
          status={backupStatus}
        />
      )}
    </div>
  );
};

export default SettingsView;
