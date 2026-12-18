import React, { act } from "react";
import { createRoot } from "react-dom/client";
import ExplorerView from "../components/ExplorerView";

jest.mock("react-virtualized", () => {
  const React = require("react");
  return {
    Grid: React.forwardRef(({ cellRenderer }, ref) => {
      React.useImperativeHandle(ref, () => ({
        scrollToPosition() {},
        scrollToCell() {},
        recomputeGridSize() {},
      }), []);
      return <div className="explorer-grid">{cellRenderer({
        columnIndex: 0, rowIndex: 0, style: {},
      })}</div>;
    }),
    InfiniteLoader: ({ children }) => children({
      onRowsRendered() {}, registerChild() {},
    }),
  };
});

jest.mock("../components/OverviewMosaic", () => ({ fetchItems, totalCount, mosaicLayout }) => (
  <div className="overview-mosaic" data-layout={mosaicLayout}>
    {fetchItems(0, totalCount).map((item) => <span key={item.id}>{item.id}</span>)}
  </div>
));

jest.mock("../components/TimelineOverlay", () => ({ monthData }) => (
  <div className="timeline-overlay">{monthData?.map((month) => month.year).join(",")}</div>
));

const RESULT_IDS = [11, 12, 13];
const FIRST_FILE = { id: 11, filename: "photo.jpg", folder_path: "photos" };
let container;
let root;
let props;
let invoke;
let animationFrames;

beforeAll(() => {
  global.IS_REACT_ACT_ENVIRONMENT = true;
});

afterAll(() => {
  delete global.IS_REACT_ACT_ENVIRONMENT;
});

beforeEach(() => {
  jest.useFakeTimers();
  animationFrames = new Map();
  let nextFrame = 0;
  jest.spyOn(window, "requestAnimationFrame").mockImplementation((callback) => {
    const id = ++nextFrame;
    animationFrames.set(id, callback);
    return id;
  });
  jest.spyOn(window, "cancelAnimationFrame").mockImplementation((id) => animationFrames.delete(id));
  invoke = jest.fn(async (channel, options) => {
    if (channel === "get-indexed-files-count" || channel === "get-filtered-files-count") {
      return RESULT_IDS.length;
    }
    if (channel === "fetch-files") {
      return {
        success: true,
        rows: options.idsOnly ? RESULT_IDS.map((id) => ({ id })) : [FIRST_FILE],
        totalCount: RESULT_IDS.length,
      };
    }
    if (channel === "fetch-file-overview") return { success: true, rows: [] };
    if (channel === "fetch-timeline-months") return [{ year: 2025, month: 1, total: RESULT_IDS.length }];
    if (channel === "thumbnail-prioritize") return { success: true, files: [] };
    if (channel === "refresh-file-metadata") return { success: true, message: "Metadata refreshed." };
    if (channel === "tag:set-items" || channel === "memory:set-items") return { success: true };
    throw new Error(`Unexpected IPC channel: ${channel}`);
  });
  window.electron = { ipcRenderer: { invoke, on: jest.fn(() => () => {}) } };
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  props = {
    currentSettings: {},
    folderStatuses: {},
    onSelect: jest.fn(),
    onTagAssign: jest.fn(),
    onScale: jest.fn(),
    filters: { folder: ["photos"] },
    filteredCountUpdated: jest.fn(),
    scrollPosition: 0,
    setScrollPosition: jest.fn(),
    resetFilters: jest.fn(),
    itemDeleted: jest.fn(),
    explorerMode: { enabled: true, type: "tag", value: 7 },
    setExplorerMode: jest.fn(),
    explorerScale: 1,
  };
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  delete window.electron;
  jest.restoreAllMocks();
  jest.useRealTimers();
});

async function renderExplorer(changes = {}) {
  props = { ...props, ...changes };
  await act(async () => root.render(<ExplorerView {...props} />));
  await act(async () => jest.advanceTimersByTime(0));
}

function deferred() {
  let resolve;
  const promise = new Promise((finish) => { resolve = finish; });
  return { promise, resolve };
}

function requests(channel) {
  return invoke.mock.calls.filter(([name]) => name === channel);
}

async function paintFrame() {
  const callbacks = [...animationFrames.values()];
  animationFrames.clear();
  await act(async () => callbacks.forEach((callback) => callback(0)));
}

async function zoom(deltaY) {
  await act(async () => {
    window.dispatchEvent(new WheelEvent("wheel", { ctrlKey: true, deltaY, cancelable: true }));
    jest.advanceTimersByTime(200);
  });
}

async function pressSelectAll(options = {}) {
  const event = new KeyboardEvent("keydown", {
    key: "a", ctrlKey: true, bubbles: true, cancelable: true, ...options,
  });
  await act(async () => window.dispatchEvent(event));
  return event;
}

function selectionButton() {
  return Array.from(container.querySelectorAll("button"))
    .find((button) => /^(Save (tag|memory)|Remove Selected|Refresh Selected)/.test(button.textContent));
}

test("renders the first page with its count before requesting the timeline", async () => {
  const page = deferred();
  const defaultInvoke = invoke.getMockImplementation();
  invoke.mockImplementation((channel, options) => channel === "fetch-files"
    ? page.promise : defaultInvoke(channel, options));

  await renderExplorer({ currentSettings: { explorerDateScroll: true } });
  expect(requests("fetch-files")).toHaveLength(1);
  await paintFrame();
  await paintFrame();
  expect(requests("fetch-timeline-months")).toHaveLength(0);
  expect(requests("fetch-file-overview")).toHaveLength(0);

  await act(async () => page.resolve({ success: true, rows: [FIRST_FILE], totalCount: RESULT_IDS.length }));
  expect(container.querySelector(".thumb-cell").textContent).toContain(FIRST_FILE.filename);
  expect(props.filteredCountUpdated).toHaveBeenLastCalledWith(RESULT_IDS.length);
  expect(requests("get-indexed-files-count")).toHaveLength(0);
  expect(requests("get-filtered-files-count")).toHaveLength(0);
  expect(requests("fetch-timeline-months")).toHaveLength(0);

  await paintFrame();
  expect(requests("fetch-timeline-months")).toHaveLength(0);
  await paintFrame();
  expect(requests("fetch-timeline-months")).toHaveLength(1);
  expect(container.querySelector(".timeline-overlay").textContent).toBe("2025");
  expect(requests("fetch-file-overview")).toHaveLength(0);
});

test.each(["mobile", "wide", "full"])("passes the %s layout setting to the mosaic", async (mosaicLayout) => {
  await renderExplorer({ explorerScale: 0.1, currentSettings: { mosaicLayout } });
  expect(container.querySelector(".overview-mosaic").dataset.layout).toBe(mosaicLayout);
});

test("loads the overview only on entering mosaic mode, not for each zoom step", async () => {
  await renderExplorer({ explorerScale: 0.4 });
  await paintFrame();
  await paintFrame();
  expect(requests("fetch-file-overview")).toHaveLength(0);

  await zoom(1);
  expect(container.querySelector(".overview-mosaic")).not.toBeNull();
  await paintFrame();
  await paintFrame();
  expect(requests("fetch-file-overview")).toHaveLength(1);

  await zoom(1);
  await paintFrame();
  await paintFrame();
  expect(requests("fetch-file-overview")).toHaveLength(1);
  expect(requests("fetch-files")).toHaveLength(1);
});

test("requests the initial mosaic overview once under Strict Mode after the first page", async () => {
  props = { ...props, explorerScale: 0.3, currentSettings: { explorerDateScroll: true } };
  await act(async () => root.render(<React.StrictMode><ExplorerView {...props} /></React.StrictMode>));
  await act(async () => jest.advanceTimersByTime(0));
  expect(requests("fetch-files")).toHaveLength(1);
  expect(requests("fetch-file-overview")).toHaveLength(0);
  await paintFrame();
  await paintFrame();
  expect(requests("fetch-file-overview")).toHaveLength(1);
  expect(requests("fetch-timeline-months")).toHaveLength(0);
});

test.each([
  ["fetch-file-overview", 0.3],
  ["fetch-timeline-months", 1],
])("cancels the deferred %s when filters change or Explorer unmounts", async (channel, scale) => {
  await renderExplorer({ explorerScale: scale, currentSettings: { explorerDateScroll: true } });
  await paintFrame();

  const page = deferred();
  const defaultInvoke = invoke.getMockImplementation();
  invoke.mockImplementation((name, options) => name === "fetch-files"
    ? page.promise : defaultInvoke(name, options));
  const filters = { folder: ["other"] };
  await renderExplorer({ filters });
  await paintFrame();
  await paintFrame();
  expect(requests(channel)).toHaveLength(0);

  await act(async () => page.resolve({ success: true, rows: [FIRST_FILE], totalCount: RESULT_IDS.length }));
  await paintFrame();
  await paintFrame();
  expect(requests(channel)).toHaveLength(1);
  expect(requests(channel)[0][1].filters).toBe(filters);

  await renderExplorer({ filters: { folder: ["third"] } });
  await act(async () => root.render(null));
  await paintFrame();
  await paintFrame();
  expect(requests(channel)).toHaveLength(1);
});

test.each([
  ["fetch-file-overview", 0.3, ".overview-mosaic", { success: true, rows: [{ id: 99 }] }],
  ["fetch-timeline-months", 1, ".timeline-overlay", [{ year: 1999, month: 1, total: 3 }]],
])("ignores an obsolete %s response", async (channel, scale, selector, staleResult) => {
  const pending = deferred();
  const defaultInvoke = invoke.getMockImplementation();
  invoke.mockImplementation((name, options) => name === channel
    ? pending.promise : defaultInvoke(name, options));
  await renderExplorer({ explorerScale: scale, currentSettings: { explorerDateScroll: true } });
  await paintFrame();
  await paintFrame();
  expect(requests(channel)).toHaveLength(1);

  invoke.mockImplementation(defaultInvoke);
  await renderExplorer({ filters: { folder: ["other"] } });
  await paintFrame();
  await paintFrame();
  expect(requests(channel)).toHaveLength(2);
  const currentContent = container.querySelector(selector).textContent;
  await act(async () => pending.resolve(staleResult));
  expect(container.querySelector(selector).textContent).toBe(currentContent);
});

test("refreshes the overview after metadata changes even when the count stays the same", async () => {
  await renderExplorer({ explorerScale: 0.3, explorerMode: { enabled: true, type: "metadata" } });
  await paintFrame();
  await paintFrame();
  expect(requests("fetch-file-overview")).toHaveLength(1);

  await pressSelectAll();
  await act(async () => selectionButton().click());
  expect(requests("refresh-file-metadata")).toHaveLength(1);
  expect(requests("fetch-files").filter(([, options]) => !options.idsOnly)).toHaveLength(2);
  await paintFrame();
  await paintFrame();
  expect(requests("fetch-file-overview")).toHaveLength(2);
});

test("skips auxiliary queries for an empty result or a hidden date timeline", async () => {
  const defaultInvoke = invoke.getMockImplementation();
  invoke.mockImplementation((channel, options) => channel === "fetch-files"
    ? Promise.resolve({ success: true, rows: [], totalCount: 0 }) : defaultInvoke(channel, options));
  await renderExplorer({ currentSettings: { explorerDateScroll: true } });
  await paintFrame();
  await paintFrame();
  expect(container.textContent).toContain("No results");
  expect(requests("fetch-timeline-months")).toHaveLength(0);
  expect(requests("fetch-file-overview")).toHaveLength(0);

  invoke.mockImplementation(defaultInvoke);
  await renderExplorer({ filters: { sortBy: "filename" } });
  await paintFrame();
  await paintFrame();
  expect(container.querySelector(".thumb-cell")).not.toBeNull();
  expect(requests("fetch-timeline-months")).toHaveLength(0);
});

test.each([
  ["tag", "Save tag (3 items)", "Save tag (0 items)"],
  ["memory", "Save memory (3 items)", "Save memory (0 items)"],
  ["metadata", "Refresh Selected (3)", "Refresh Selected (0)"],
  ["remove", "Remove Selected (3)", "Remove Selected (0)"],
])("Ctrl+A toggles all matching items in %s mode, including unloaded items", async (type, selected, cleared) => {
  await renderExplorer({ explorerMode: { enabled: true, type, value: 7 }, actionPanelType: "filter" });
  expect(container.querySelectorAll(".thumb-cell")).toHaveLength(1);

  expect((await pressSelectAll()).defaultPrevented).toBe(true);
  expect(selectionButton().textContent).toBe(selected);
  expect(invoke).toHaveBeenCalledWith("fetch-files", {
    offset: 0, limit: 3, filters: props.filters, settings: props.currentSettings, idsOnly: true,
  });

  await pressSelectAll({ key: "A" });
  expect(selectionButton().textContent).toBe(cleared);
  expect(props.onSelect).not.toHaveBeenCalled();
});

test.each(["tag", "memory"])("keeps existing %s items outside the filter when toggling and saving", async (type) => {
  await renderExplorer({ explorerMode: { enabled: true, type, value: 7, existing: [11, 99] } });
  expect(selectionButton().textContent).toBe(`Save ${type} (2 items)`);

  await pressSelectAll();
  expect(selectionButton().textContent).toBe(`Save ${type} (4 items)`);
  await pressSelectAll();
  expect(selectionButton().textContent).toBe(`Save ${type} (1 items)`);

  await act(async () => selectionButton().click());
  expect(invoke).toHaveBeenCalledWith(`${type}:set-items`, {
    [`${type}Id`]: 7, mediaIds: [99],
  });
});

test.each(["input", "textarea"])("leaves Ctrl+A to a focused %s", async (tag) => {
  await renderExplorer();
  const input = document.createElement(tag);
  container.appendChild(input);
  input.focus();
  invoke.mockClear();

  expect((await pressSelectAll()).defaultPrevented).toBe(false);
  expect(selectionButton().textContent).toBe("Save tag (0 items)");
  expect(invoke).not.toHaveBeenCalled();
});

test("holding Ctrl+A does not repeatedly toggle the selection", async () => {
  await renderExplorer();
  await pressSelectAll();
  await pressSelectAll({ repeat: true });
  expect(selectionButton().textContent).toBe("Save tag (3 items)");
});

test("ignores a pending select-all response after switching modes", async () => {
  await renderExplorer();
  const defaultInvoke = invoke.getMockImplementation();
  let resolveIds;
  invoke.mockImplementation((channel, options) => options?.idsOnly
    ? new Promise((resolve) => { resolveIds = resolve; })
    : defaultInvoke(channel, options));
  await pressSelectAll();

  await renderExplorer({ explorerMode: { enabled: true, type: "memory", value: 8 } });
  await act(async () => resolveIds({ success: true, rows: RESULT_IDS.map((id) => ({ id })) }));
  expect(selectionButton().textContent).toBe("Save memory (0 items)");
});

test("keeps normal Explorer Ctrl+A selecting every result", async () => {
  await renderExplorer({ explorerMode: { enabled: false } });
  await pressSelectAll();
  expect(container.querySelectorAll(".thumb-selected")).toHaveLength(1);
  await pressSelectAll();
  expect(container.querySelectorAll(".thumb-selected")).toHaveLength(1);
});
