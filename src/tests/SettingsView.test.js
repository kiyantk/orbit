import React, { act } from "react";
import { createRoot } from "react-dom/client";
import SettingsView from "../components/SettingsView";

const UPDATED_AT = Date.UTC(2026, 11, 14, 12);
const DATA = { appStorageUsed: 10240, dbSize: 4096, thumbSize: 4096, resourcesSize: 2048,
  tables: { files: { rows: 20, bytes: 2048 }, embeddings: { rows: 5, bytes: 512 } } };
const NEW_DATA = { ...DATA, appStorageUsed: 12288, thumbSize: 6144 };
const settings = { indexedFolders: [], hiddenFolders: [], username: "Test", birthDate: "" };
const deferred = () => {
  let resolve, reject;
  const promise = new Promise((done, fail) => { resolve = done; reject = fail; });
  return { promise, resolve, reject };
};
const snapshot = (changes = {}) => ({ data: DATA, refreshing: false, updatedAt: UPDATED_AT,
  lastAttemptAt: UPDATED_AT, error: null, warnings: [], revision: 5, ...changes });

let root, container, handlers, invoke, cached, refreshResult;
const refreshButton = () => container.querySelector('[aria-label="Refresh storage usage"]');
const chart = () => container.querySelector(".storage-legend");
const calls = (channel) => invoke.mock.calls.filter(([name]) => name === channel);

beforeAll(() => { global.IS_REACT_ACT_ENVIRONMENT = true; });
afterAll(() => { delete global.IS_REACT_ACT_ENVIRONMENT; });
beforeEach(() => {
  jest.useFakeTimers();
  handlers = new Map();
  cached = snapshot();
  refreshResult = DATA;
  invoke = jest.fn(async (channel) => {
    if (channel === "get-settings") return settings;
    if (channel === "save-settings") return { success: true };
    if (channel === "get-startup-settings") return { supported: true, openOnStartup: false };
    if (channel === "location:get-status") return { total: 0, done: 0, resource: { state: "download-required" } };
    if (channel === "get-storage-usage-state") {
      expect(handlers.get("storage-usage-updated")?.size).toBeGreaterThan(0);
      return cached;
    }
    if (channel === "get-storage-usage") return refreshResult;
    if (channel.startsWith("open-")) return undefined;
    throw new Error(`Unexpected IPC channel: ${channel}`);
  });
  window.electron = { ipcRenderer: { invoke, on: (channel, handler) => {
    if (!handlers.has(channel)) handlers.set(channel, new Set());
    handlers.get(channel).add(handler);
    return () => handlers.get(channel).delete(handler);
  } } };
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});
afterEach(async () => {
  await act(async () => root.unmount());
  expect([...handlers.values()].every((listeners) => listeners.size === 0)).toBe(true);
  container.remove();
  delete window.electron;
  jest.useRealTimers();
});

async function renderSettings(newTab = "Storage", applySettings = () => {}) {
  await act(async () => root.render(<SettingsView currentSettings={settings} newTab={newTab}
    applySettings={applySettings} folderStatuses={{}} />));
}
async function emit(state) {
  cached = state;
  await act(async () => handlers.get("storage-usage-updated")?.forEach((handler) => handler(state)));
}

test("startup defaults off and saves both checkbox states through its dedicated IPC", async () => {
  const pending = deferred();
  const baseInvoke = invoke.getMockImplementation();
  invoke.mockImplementation((channel, enabled) => channel === "set-open-on-startup"
    ? enabled ? pending.promise : Promise.resolve({ success: true, supported: true, openOnStartup: false })
    : baseInvoke(channel));
  await renderSettings("App");
  const checkbox = container.querySelector("#open-on-startup");
  expect(container.querySelector('label[for="open-on-startup"]').textContent).toBe("Open on startup");
  expect(checkbox.checked).toBe(false);
  expect(checkbox.disabled).toBe(false);
  await act(async () => checkbox.click());
  expect(checkbox.disabled).toBe(true);
  expect(invoke).toHaveBeenCalledWith("set-open-on-startup", true);
  await act(async () => pending.resolve({ success: true, supported: true, openOnStartup: true }));
  expect(checkbox.checked).toBe(true);
  await act(async () => checkbox.click());
  expect(invoke).toHaveBeenCalledWith("set-open-on-startup", false);
  expect(checkbox.checked).toBe(false);
});

test("startup reads the OS state and preserves it when a change fails", async () => {
  const baseInvoke = invoke.getMockImplementation();
  invoke.mockImplementation((channel) => {
    if (channel === "get-startup-settings") return Promise.resolve({ supported: true, openOnStartup: true });
    if (channel === "set-open-on-startup") return Promise.resolve({ success: false, error: "Access denied" });
    return baseInvoke(channel);
  });
  await renderSettings("App");
  const checkbox = container.querySelector("#open-on-startup");
  expect(checkbox.checked).toBe(true);
  await act(async () => checkbox.click());
  expect(checkbox.checked).toBe(true);
  expect(checkbox.disabled).toBe(false);
  expect(container.querySelector('[role="alert"]').textContent).toBe("Access denied");
});

test("startup is disabled with an explanation when unsupported", async () => {
  const baseInvoke = invoke.getMockImplementation();
  invoke.mockImplementation((channel) => channel === "get-startup-settings"
    ? Promise.resolve({ supported: false, openOnStartup: false, reason: "Available in the installed app." })
    : baseInvoke(channel));
  await renderSettings("App");
  expect(container.querySelector("#open-on-startup").disabled).toBe(true);
  expect(container.textContent).toContain("Available in the installed app.");
  expect(calls("set-open-on-startup")).toHaveLength(0);
});

test("defaults to Mobile mosaic layout and saves each width choice", async () => {
  const applySettings = jest.fn();
  await renderSettings("Explorer", applySettings);
  const select = container.querySelector("#mosaic-layout");
  expect(select.value).toBe("mobile");
  expect(Array.from(select.options, (option) => option.textContent))
    .toEqual(["Mobile (default)", "Wide", "Full"]);
  for (const mode of ["wide", "full", "mobile"]) {
    await act(async () => {
      select.value = mode;
      select.dispatchEvent(new Event("change", { bubbles: true }));
    });
    expect(applySettings).toHaveBeenLastCalledWith(expect.objectContaining({ mosaicLayout: mode }));
    expect(calls("save-settings").slice(-1)[0][1]).toEqual(expect.objectContaining({ mosaicLayout: mode }));
  }
});

test("loads the saved mosaic layout", async () => {
  const baseInvoke = invoke.getMockImplementation();
  invoke.mockImplementation((channel) => channel === "get-settings"
    ? Promise.resolve({ ...settings, mosaicLayout: "full" }) : baseInvoke(channel));
  await renderSettings("Explorer");
  expect(container.querySelector("#mosaic-layout").value).toBe("full");
});

test("renders cached charts and freshness without starting collection", async () => {
  cached = snapshot({ warnings: ["Database estimates unavailable (dbstat is not installed)."] });
  await renderSettings();
  expect(calls("get-storage-usage-state")).toHaveLength(1);
  expect(calls("get-storage-usage")).toHaveLength(0);
  expect(chart().textContent).toContain("App Total: 10 KiB");
  expect(chart().textContent).toContain("File Index: 2 KiB");
  expect(chart().textContent).toContain("(20)");
  expect(chart().textContent).toContain("Resources: 2 KiB");
  expect(container.querySelector("time").dateTime).toBe(new Date(UPDATED_AT).toISOString());
  expect(container.textContent).toContain("Storage totals are still shown.");
  expect(container.textContent).not.toContain("dbstat");
  expect(refreshButton().textContent).toBe("Refresh");
  expect(refreshButton().disabled).toBe(false);
});

test("shows physical database components and counts database bytes once in the app distribution", async () => {
  cached = snapshot({ data: { ...DATA, dbFileSize: 4096, walSize: 4096, shmSize: 1024,
    dbSize: 9216, appStorageUsed: 15360 } });
  await renderSettings();
  expect(chart().textContent).toContain("Database: 9 KiB");
  expect(chart().textContent).toContain("Main file: 4 KiB · Journal: 4 KiB · Shared memory: 1 KiB");
  expect(chart().textContent).toContain("App Total: 15 KiB");
  const distribution = container.querySelector(".storage-bar-container").previousElementSibling;
  expect([...distribution.children].reduce((sum, segment) => sum + parseFloat(segment.style.width), 0)).toBeCloseTo(100);
});

test("shows initial waiting and background progress while keeping other controls and old charts available", async () => {
  const initial = deferred();
  const baseInvoke = invoke.getMockImplementation();
  invoke.mockImplementation((channel) => channel === "get-storage-usage-state" ? initial.promise : baseInvoke(channel));
  await renderSettings();
  expect(container.textContent).toContain("Checking storage usage...");
  expect(chart()).toBeNull();
  await act(async () => initial.resolve(snapshot({ data: null, updatedAt: null, lastAttemptAt: null, revision: 0 })));
  expect(container.textContent).toContain("Storage usage will be calculated shortly.");
  expect(refreshButton().disabled).toBe(false);
  await emit(snapshot({ data: null, updatedAt: null, refreshing: true, revision: 1 }));
  expect(container.textContent).toContain("Calculating storage usage...");
  expect(refreshButton().disabled).toBe(true);
  expect([...container.querySelectorAll("button")].filter((button) => button !== refreshButton())
    .every((button) => !button.disabled)).toBe(true);
  const openFolder = [...container.querySelectorAll("button")].find((button) => button.textContent === "Open data folder");
  await act(async () => openFolder.click());
  expect(calls("open-data-location")).toHaveLength(1);
  await emit(snapshot({ revision: 2 }));
  expect(chart().textContent).toContain("App Total: 10 KiB");
  await emit(snapshot({ refreshing: true, revision: 3 }));
  expect(chart().textContent).toContain("App Total: 10 KiB");
  expect(container.querySelector("time").dateTime).toBe(new Date(UPDATED_AT).toISOString());
  expect(container.textContent).toContain("Refreshing storage usage...");
  await emit(snapshot({ data: NEW_DATA, updatedAt: UPDATED_AT + 3600000, revision: 4 }));
  expect(chart().textContent).toContain("App Total: 12 KiB");
  expect(refreshButton().disabled).toBe(false);
  expect(calls("get-storage-usage")).toHaveLength(0);
});

test("coalesces repeated clicks and ignores an older manual payload after a live completion", async () => {
  const pending = deferred();
  refreshResult = pending.promise;
  await renderSettings();
  const button = refreshButton();
  button.focus();
  await act(async () => { button.click(); button.click(); });
  expect(calls("get-storage-usage")).toHaveLength(1);
  expect(button.disabled).toBe(true);
  await emit(snapshot({ refreshing: true, revision: 6 }));
  await emit(snapshot({ data: NEW_DATA, updatedAt: UPDATED_AT + 1000, revision: 7 }));
  expect(chart().textContent).toContain("App Total: 12 KiB");
  await act(async () => pending.resolve(DATA));
  expect(chart().textContent).toContain("App Total: 12 KiB");
  expect(button.disabled).toBe(false);
  expect(document.activeElement).toBe(button);
  expect(calls("get-storage-usage-state")).toHaveLength(1);
});

test("retains charts/timestamp on failure, then retries through cached state when no event arrives", async () => {
  const pending = deferred();
  refreshResult = pending.promise;
  await renderSettings();
  await act(async () => refreshButton().click());
  await emit(snapshot({ error: "Permission denied", revision: 7 }));
  await act(async () => pending.resolve(null));
  expect(container.querySelector('[role="alert"]').textContent).toContain("Permission denied");
  expect(chart().textContent).toContain("App Total: 10 KiB");
  expect(container.querySelector("time").dateTime).toBe(new Date(UPDATED_AT).toISOString());
  expect(refreshButton().disabled).toBe(false);
  refreshResult = NEW_DATA;
  cached = snapshot({ data: NEW_DATA, updatedAt: UPDATED_AT + 1000, revision: 9 });
  await act(async () => refreshButton().click());
  expect(calls("get-storage-usage")).toHaveLength(2);
  expect(calls("get-storage-usage-state")).toHaveLength(2);
  expect(container.querySelector('[role="alert"]')).toBeNull();
  expect(chart().textContent).toContain("App Total: 12 KiB");
});

test("handles transport failures without clearing the cached chart and recovers on an update", async () => {
  await renderSettings();
  const baseInvoke = invoke.getMockImplementation();
  invoke.mockImplementation((channel) => channel === "get-storage-usage"
    ? Promise.reject(new Error("Storage request failed")) : baseInvoke(channel));
  await act(async () => refreshButton().click());
  expect(container.querySelector('[role="alert"]').textContent).toContain("Storage request failed");
  expect(chart().textContent).toContain("App Total: 10 KiB");
  expect(refreshButton().disabled).toBe(false);
  await emit(snapshot({ data: NEW_DATA, revision: 8 }));
  expect(container.querySelector('[role="alert"]')).toBeNull();
  expect(chart().textContent).toContain("App Total: 12 KiB");
});

test.each(["response", "error"])("a late initial %s cannot replace a newer live state", async (kind) => {
  const initial = deferred();
  const baseInvoke = invoke.getMockImplementation();
  invoke.mockImplementation((channel) => channel === "get-storage-usage-state" ? initial.promise : baseInvoke(channel));
  await renderSettings();
  await emit(snapshot({ data: NEW_DATA, updatedAt: UPDATED_AT + 1000, revision: 8 }));
  await act(async () => {
    if (kind === "response") initial.resolve(snapshot());
    else initial.reject(new Error("Late failure"));
  });
  expect(chart().textContent).toContain("App Total: 12 KiB");
  expect(container.querySelector("time").dateTime).toBe(new Date(UPDATED_AT + 1000).toISOString());
  expect(container.querySelector('[role="alert"]')).toBeNull();
});

test("cleans up only its listener and ignores previous-mount responses during a new refresh", async () => {
  const initial = deferred();
  const oldRefresh = deferred();
  const newRefresh = deferred();
  const external = jest.fn();
  window.electron.ipcRenderer.on("storage-usage-updated", external);
  const baseInvoke = invoke.getMockImplementation();
  let readCount = 0;
  let refreshCount = 0;
  invoke.mockImplementation((channel) => {
    if (channel === "get-storage-usage-state" && ++readCount === 1) return initial.promise;
    if (channel === "get-storage-usage") return ++refreshCount === 1 ? oldRefresh.promise : newRefresh.promise;
    return baseInvoke(channel);
  });
  await renderSettings();
  const oldListener = [...handlers.get("storage-usage-updated")].find((listener) => listener !== external);
  await act(async () => refreshButton().click());
  await act(async () => root.render(null));
  expect([...handlers.get("storage-usage-updated")]).toEqual([external]);
  cached = snapshot({ data: NEW_DATA, revision: 8 });
  await renderSettings();
  await act(async () => refreshButton().click());
  await act(async () => {
    initial.resolve(snapshot({ data: { ...DATA, appStorageUsed: 999999 }, revision: 999 }));
    oldRefresh.resolve(DATA);
    oldListener(snapshot({ revision: 1000 }));
  });
  expect(chart().textContent).toContain("App Total: 12 KiB");
  expect(refreshButton().disabled).toBe(true);
  await emit(snapshot({ data: NEW_DATA, revision: 10 }));
  await act(async () => newRefresh.resolve(NEW_DATA));
  expect(refreshButton().disabled).toBe(false);
  handlers.get("storage-usage-updated").delete(external);
});
