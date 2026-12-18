import React, { act } from "react";
import { createRoot } from "react-dom/client";
import ThumbnailStatus from "../components/ThumbnailStatus";
import ThumbnailImage from "../components/ThumbnailImage";
import SettingsView from "../components/SettingsView";
import { retainOverviewThumbnail, useThumbnailEvents, useThumbnailRefresh } from "../thumbnailUpdates";

let root, container, handlers, invoke, status;
const settings = { indexedFolders: [], hiddenFolders: [] };
const button = text => [...container.querySelectorAll("button")].find(node => node.textContent === text);
const emit = async (channel, value) => act(async () => handlers.get(channel)?.forEach(listener => listener(value)));

beforeAll(() => { global.IS_REACT_ACT_ENVIRONMENT = true; });
afterAll(() => { delete global.IS_REACT_ACT_ENVIRONMENT; });
beforeEach(() => {
  jest.useFakeTimers();
  handlers = new Map();
  status = { total: 100, done: 20, remaining: 80, failed: 2, unsupported: 3, unavailable: 4, paused: false, state: "generating" };
  invoke = jest.fn(async channel => {
    if (channel === "thumbnail-readiness") return { success: true, files: [] };
    if (channel === "get-settings") return settings;
    if (channel === "save-settings") return { success: true };
    if (channel === "thumbnail-pause") status = { ...status, paused: true };
    if (channel === "thumbnail-resume") status = { ...status, paused: false };
    if (channel === "thumbnail-retry-failed") return { ...status, success: true, message: "Failed thumbnails queued for retry." };
    if (channel.startsWith("thumbnail-")) return channel === "thumbnail-prioritize" ? { success: true, files: [] } : status;
    if (channel === "fix-thumbnails") return { success: true, message: "Thumbnail verification and repairs queued." };
    return { total: 0, done: 0, resource: { state: "download-required" } };
  });
  window.electron = { ipcRenderer: { invoke, on: (channel, listener) => {
    if (!handlers.has(channel)) handlers.set(channel, new Set());
    handlers.get(channel).add(listener);
    return () => handlers.get(channel).delete(listener);
  } } };
  container = document.createElement("div"); document.body.appendChild(container);
  root = createRoot(container);
});
afterEach(async () => {
  await act(async () => root.unmount());
  expect([...handlers.values()].every(listeners => listeners.size === 0)).toBe(true);
  container.remove(); delete window.electron;
  jest.useRealTimers();
});

test("thumbnail panel matches the other service panels and retains pause/resume", async () => {
  await act(async () => root.render(<ThumbnailStatus />));
  expect(container.textContent).toContain("20 / 100 images");
  expect(container.textContent).toContain("2 failed · 3 unsupported · 4 unavailable");
  expect(container.querySelector('[role="status"]').textContent).toBe("Indexing in background… 20%");
  expect(button("Retry Failed")).toBeUndefined();
  expect(container.querySelector("p")).toBeNull();
  expect(container.querySelector('[role="progressbar"]').getAttribute("aria-valuenow")).toBe("20");
  expect(container.textContent).not.toMatch(/download|python/i);
  await act(async () => button("Pause").click());
  expect(invoke).toHaveBeenCalledWith("thumbnail-pause");
  expect(container.querySelector('[role="status"]').textContent).toBe("Paused");
  await act(async () => button("Resume").click());
  expect(invoke).toHaveBeenCalledWith("thumbnail-resume");
  await emit("thumbnail-status", { total: 100, done: 100, paused: false, state: "ready" });
  expect(container.querySelector('[role="status"]').textContent).toBe("Ready");
});

test("live status wins over an older poll and errors recover when status arrives", async () => {
  let resolve;
  invoke.mockImplementationOnce(() => new Promise(done => { resolve = done; }));
  await act(async () => root.render(<ThumbnailStatus />));
  await emit("thumbnail-status", { ...status, paused: true });
  await act(async () => resolve(status));
  expect(button("Resume")).toBeDefined();
  invoke.mockRejectedValueOnce(new Error("Status unavailable"));
  await act(async () => button("Resume").click());
  expect(container.querySelector('[role="alert"]').textContent).toBe("Status unavailable");
  await emit("thumbnail-status", { ...status, state: "source-waiting" });
  expect(container.querySelector('[role="alert"]')).toBeNull();
  expect(container.querySelector('[role="status"]').textContent).toBe("Waiting for source");
});

test("Thumbnails is the first Media service and Verify queues one repair with no manual HEIC tool", async () => {
  await act(async () => root.render(<SettingsView currentSettings={settings} newTab="Media" applySettings={() => {}} folderStatuses={{}} />));
  const headings = [...container.querySelectorAll("h3")].map(node => node.textContent);
  expect(headings.indexOf("Thumbnails")).toBeLessThan(headings.indexOf("Smart Search"));
  expect(headings.indexOf("Smart Search")).toBeLessThan(headings.indexOf("Places"));
  await act(async () => button("Tools").click());
  expect(container.textContent).not.toContain("Generate HEIC Thumbnails");
  const verify = container.querySelector('[aria-label="Run Verify Thumbnails"]');
  await act(async () => verify.click());
  expect(invoke.mock.calls.filter(([channel]) => channel === "fix-thumbnails")).toHaveLength(1);
  expect(invoke.mock.calls.some(([channel]) => /heic|derived-thumbnails/.test(channel))).toBe(false);
  expect(container.textContent).toContain("Thumbnail verification and repairs queued.");
});

test("Retry failed thumbnails is a tool that queues retries and reports success", async () => {
  await act(async () => root.render(<SettingsView currentSettings={settings} newTab="Media" applySettings={() => {}} folderStatuses={{}} />));
  const panel = container.querySelector('section[aria-label="Thumbnails"]');
  expect([...panel.querySelectorAll("button")].map(node => node.textContent)).toEqual(["Pause"]);
  await act(async () => button("Tools").click());
  await act(async () => container.querySelector('[aria-label="Run Retry failed thumbnails"]').click());
  expect(invoke).toHaveBeenCalledWith("thumbnail-retry-failed");
  expect(container.textContent).toContain("Failed thumbnails queued for retry.");
});

test("readiness replaces a placeholder and retries an image that already failed with a fresh URL", async () => {
  await act(async () => root.render(<ThumbnailImage file={{ id: 11, thumbnail_path: null }} alt="photo" fallback={<span>Pending</span>} />));
  expect(container.textContent).toBe("Pending");
  await emit("thumbnails-ready", [{ id: 11, thumbnail_path: "cache", revision: "first", overviewReady: true }]);
  const image = container.querySelector("img");
  expect(image.getAttribute("src")).toBe("orbit://thumbs/11_thumb.jpg?v=first");
  await act(async () => image.dispatchEvent(new Event("error")));
  expect(container.textContent).toBe("Pending");
  await emit("thumbnails-ready", [{ id: 11, thumbnail_path: "cache", revision: "second", overviewReady: true }]);
  expect(container.querySelector("img")).not.toBe(image);
  expect(container.querySelector("img").getAttribute("src")).toContain("?v=second");
});

test("overview falls back to the base once, then retries the completed derivative", async () => {
  await act(async () => root.render(<ThumbnailImage file={{ id: 12, thumbnail_path: "cache" }} overview fallback={<span>Pending</span>} />));
  await act(async () => jest.advanceTimersByTime(0));
  expect(container.querySelector("img").getAttribute("src")).toContain("_thumb_64.jpg");
  await act(async () => container.querySelector("img").dispatchEvent(new Event("error")));
  expect(container.querySelector("img").getAttribute("src")).toBe("orbit://thumbs/12_thumb.jpg");
  await act(async () => container.querySelector("img").dispatchEvent(new Event("error")));
  expect(container.textContent).toBe("Pending");
  await emit("thumbnails-ready", [{ id: 12, thumbnail_path: "cache", revision: "derived", overviewReady: true }]);
  expect(container.querySelector("img").getAttribute("src")).toBe("orbit://thumbs/12_thumb_64.jpg?v=derived");
});

test("readiness and rerenders preserve the displayed image element for the same file", async () => {
  const file = { id: 21, thumbnail_path: "cache" };
  await act(async () => root.render(<ThumbnailImage file={file} alt="photo" />));
  const image = container.querySelector("img");
  await act(async () => image.dispatchEvent(new Event("load")));
  await emit("thumbnails-ready", [{ id: 21, revision: "first", overviewReady: true }]);
  expect(container.querySelector("img")).toBe(image);
  expect(image.getAttribute("src")).toBe("orbit://thumbs/21_thumb.jpg?v=first");

  await act(async () => root.render(<ThumbnailImage file={{ ...file }} alt="photo" />));
  await emit("thumbnails-ready", [{ id: 21, revision: "repaired", overviewReady: true }]);
  expect(container.querySelector("img")).toBe(image);
  expect(image.getAttribute("src")).toContain("?v=repaired");

  await act(async () => root.render(<ThumbnailImage file={{ id: 22, thumbnail_path: "cache" }} alt="other photo" />));
  expect(container.querySelector("img")).not.toBe(image);
  expect(container.querySelector("img").getAttribute("src")).toBe("orbit://thumbs/22_thumb.jpg");
});

test("overview updates and base fallback reuse the image element", async () => {
  await act(async () => root.render(<ThumbnailImage file={23} overview />));
  await emit("thumbnails-ready", [{ id: 23, revision: "base", overviewReady: false }]);
  const image = container.querySelector("img");
  expect(container.querySelector("img")).toBe(image);
  expect(image.getAttribute("src")).toBe("orbit://thumbs/23_thumb.jpg?v=base");
  await emit("thumbnails-ready", [{ id: 23, revision: "overview", overviewReady: true }]);
  expect(container.querySelector("img")).toBe(image);
  expect(image.getAttribute("src")).toBe("orbit://thumbs/23_thumb_64.jpg?v=overview");
  await act(async () => image.dispatchEvent(new Event("error")));
  expect(container.querySelector("img")).toBe(image);
  expect(image.getAttribute("src")).toBe("orbit://thumbs/23_thumb.jpg?v=overview");
});

test("visible requests are deduplicated and bounded to 128 IDs per IPC batch", async () => {
  await act(async () => root.render(<>{Array.from({ length: 300 }, (_, index) =>
    <ThumbnailImage key={index} file={{ id: index + 1, thumbnail_path: null }} />)}</>));
  await act(async () => jest.advanceTimersByTime(200));
  let calls = invoke.mock.calls.filter(([channel]) => channel === "thumbnail-prioritize");
  expect(calls).toHaveLength(1);
  expect(calls[0][1]).toHaveLength(128);
  await act(async () => jest.advanceTimersByTime(200));
  await act(async () => jest.advanceTimersByTime(200));
  calls = invoke.mock.calls.filter(([channel]) => channel === "thumbnail-prioritize");
  expect(calls).toHaveLength(3);
  const ids = calls.flatMap(([, values]) => values);
  expect(new Set(ids).size).toBe(300);
  expect(ids.every(id => Number.isSafeInteger(id) && id > 0)).toBe(true);
});

test("overview loads a versioned source directly after a read-only readiness lookup", async () => {
  invoke.mockImplementation(async (channel, ids) => {
    expect(channel).toBe("thumbnail-readiness");
    return { success: true, files: ids.map(id => ({ id, thumbnail_path: "cache", revision: "ready", overviewReady: true })) };
  });
  await act(async () => root.render(<ThumbnailImage file={{ id: 101, thumbnail_path: "cache" }} overview />));
  expect(container.querySelector("img")).toBeNull();
  await act(async () => jest.advanceTimersByTime(0));
  const image = container.querySelector("img");
  expect(image.getAttribute("src")).toBe("orbit://thumbs/101_thumb_64.jpg?v=ready");
  await act(async () => jest.advanceTimersByTime(200));
  expect(invoke).toHaveBeenCalledTimes(1);
  await emit("thumbnails-ready", [{ id: 101, revision: "replacement", overviewReady: true }]);
  expect(container.querySelector("img")).toBe(image);
  expect(image.getAttribute("src")).toContain("?v=replacement");
});

test("readiness drains more than 512 mounted IDs in bounded batches without generation requests", async () => {
  invoke.mockImplementation(async (channel, ids) => {
    expect(channel).toBe("thumbnail-readiness");
    return { success: true, files: ids.map(id => ({ id, revision: "ready", overviewReady: true })) };
  });
  await act(async () => root.render(<>{Array.from({ length: 530 }, (_, index) =>
    <ThumbnailImage key={index} file={{ id: index + 1, thumbnail_path: "cache" }} overview />)}</>));
  for (let batch = 0; batch < 6; batch++) await act(async () => jest.runOnlyPendingTimers());
  const calls = invoke.mock.calls;
  expect(calls).toHaveLength(5);
  expect(calls.every(([, ids]) => ids.length <= 128)).toBe(true);
  expect(new Set(calls.flatMap(([, ids]) => ids)).size).toBe(530);
  expect(container.querySelectorAll("img")).toHaveLength(530);
});

test("visible readiness precedes overscan and speculative preload interest", async () => {
  invoke.mockImplementation(async (channel, ids) => ({
    files: ids.map(id => ({ id, revision: "ready", overviewReady: true })),
  }));
  const release = retainOverviewThumbnail(601, "prefetch");
  try {
    await act(async () => root.render(<>
      <ThumbnailImage file={602} overview thumbnailPriority="nearby" />
      <ThumbnailImage file={603} overview />
    </>));
    await act(async () => jest.advanceTimersByTime(0));
    expect(invoke).toHaveBeenCalledWith("thumbnail-readiness", [603, 602, 601]);
    expect(invoke).toHaveBeenCalledTimes(1);
  } finally { release(); }
});

test("late readiness snapshots cannot replace live publications or a new connection's state", async () => {
  let resolve;
  invoke.mockImplementation(() => new Promise(done => { resolve = done; }));
  await act(async () => root.render(<ThumbnailImage file={201} overview />));
  await act(async () => jest.advanceTimersByTime(0));
  await emit("thumbnails-ready", [{ id: 201, revision: "new", overviewReady: true }]);
  await act(async () => resolve({ files: [{ id: 201, revision: "old", overviewReady: true }] }));
  expect(container.querySelector("img").getAttribute("src")).toContain("?v=new");

  await act(async () => root.render(<ThumbnailImage file={202} overview />));
  await act(async () => jest.runOnlyPendingTimers());
  const staleResolve = resolve;
  await act(async () => root.render(null));
  await act(async () => root.render(<ThumbnailImage file={202} overview />));
  await emit("thumbnails-ready", [{ id: 202, revision: "latest", overviewReady: true }]);
  await act(async () => staleResolve({ files: [{ id: 202, revision: "stale", overviewReady: true }] }));
  expect(container.querySelector("img").getAttribute("src")).toContain("?v=latest");
});

test("obsolete queued lookups are removed and failed lookups retain legacy loading and repair", async () => {
  await act(async () => root.render(<ThumbnailImage file={301} overview />));
  await act(async () => root.render(null));
  await act(async () => jest.runOnlyPendingTimers());
  expect(invoke).not.toHaveBeenCalled();
  invoke.mockRejectedValueOnce(new Error("unavailable"));
  await act(async () => root.render(<ThumbnailImage file={{ id: 302, thumbnail_path: "cache" }} overview />));
  await act(async () => jest.advanceTimersByTime(0));
  expect(container.querySelector("img").getAttribute("src")).toBe("orbit://thumbs/302_thumb_64.jpg");
  await emit("thumbnails-ready", [{ id: 302, revision: "fixed", overviewReady: true }]);
  expect(container.querySelector("img").getAttribute("src")).toContain("?v=fixed");
});

test("an obsolete snapshot is discarded when a tile remounts while App retains the connection", async () => {
  let resolve;
  invoke.mockImplementationOnce(() => new Promise(done => { resolve = done; }))
    .mockResolvedValue({ files: [{ id: 303, revision: "current", overviewReady: true }] });
  function Fixture({ visible }) {
    useThumbnailEvents();
    return visible ? <ThumbnailImage file={303} overview /> : null;
  }
  await act(async () => root.render(<Fixture visible />));
  await act(async () => jest.advanceTimersByTime(0));
  await act(async () => root.render(<Fixture visible={false} />));
  await act(async () => root.render(<Fixture visible />));
  await act(async () => resolve({ files: [{ id: 303, revision: "obsolete", overviewReady: true }] }));
  expect(container.querySelector("img")).toBeNull();
  await act(async () => jest.runOnlyPendingTimers());
  expect(container.querySelector("img").getAttribute("src")).toContain("?v=current");
});

test("transient image failures retry the same cache URL a bounded number of times", async () => {
  await act(async () => root.render(<ThumbnailImage file={{ id: 401, thumbnail_path: "cache" }} />));
  const url = container.querySelector("img").getAttribute("src");
  for (const delay of [1000, 2000]) {
    await act(async () => container.querySelector("img").dispatchEvent(new Event("error")));
    expect(container.querySelector("img")).toBeNull();
    await act(async () => jest.advanceTimersByTime(delay));
    expect(container.querySelector("img").getAttribute("src")).toBe(url);
  }
  await act(async () => container.querySelector("img").dispatchEvent(new Event("error")));
  await act(async () => jest.advanceTimersByTime(10000));
  expect(container.querySelector("img")).toBeNull();
  await emit("thumbnails-ready", [{ id: 401, revision: "replaced", overviewReady: true }]);
  expect(container.querySelector("img").getAttribute("src")).toContain("?v=replaced");
});

test("an empty readiness check does not discard a valid in-flight repair snapshot", async () => {
  let readiness, priority;
  invoke.mockImplementation(channel => new Promise(resolve => {
    if (channel === "thumbnail-readiness") readiness = resolve;
    if (channel === "thumbnail-prioritize") priority = resolve;
  }));
  await act(async () => root.render(<><ThumbnailImage file={501} /><ThumbnailImage file={501} overview /></>));
  await act(async () => jest.advanceTimersByTime(200));
  await act(async () => readiness({ files: [] }));
  await act(async () => priority({ files: [{ id: 501, revision: "repaired", overviewReady: true }] }));
  expect([...container.querySelectorAll("img")].every(img => img.getAttribute("src").includes("?v=repaired"))).toBe(true);
  expect(container.querySelectorAll("img")).toHaveLength(2);
});

test("aggregate refreshes coalesce a continuous stream without postponing forever", async () => {
  const refresh = jest.fn();
  function Aggregate() { useThumbnailRefresh(refresh, 2000); return null; }
  await act(async () => root.render(<Aggregate />));
  for (let index = 0; index < 4; index++) {
    await emit("thumbnails-ready", [{ id: index + 1, revision: String(index), overviewReady: true }]);
    await act(async () => jest.advanceTimersByTime(500));
  }
  expect(refresh).toHaveBeenCalledTimes(1);
});
