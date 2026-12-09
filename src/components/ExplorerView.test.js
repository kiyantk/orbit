import React, { act } from "react";
import { createRoot } from "react-dom/client";
import ExplorerView from "./ExplorerView";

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

const RESULT_IDS = [11, 12, 13];
const FIRST_FILE = { id: 11, filename: "photo.jpg", folder_path: "photos" };
let container;
let root;
let props;
let invoke;

beforeAll(() => {
  global.IS_REACT_ACT_ENVIRONMENT = true;
});

afterAll(() => {
  delete global.IS_REACT_ACT_ENVIRONMENT;
});

beforeEach(() => {
  jest.useFakeTimers();
  invoke = jest.fn(async (channel, options) => {
    if (channel === "get-indexed-files-count" || channel === "get-filtered-files-count") {
      return RESULT_IDS.length;
    }
    if (channel === "fetch-files") {
      return {
        success: true,
        rows: options.idsOnly ? RESULT_IDS.map((id) => ({ id })) : [FIRST_FILE],
      };
    }
    if (channel === "fetch-file-overview") return { success: true, rows: [] };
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
  jest.useRealTimers();
});

async function renderExplorer(changes = {}) {
  props = { ...props, ...changes };
  await act(async () => root.render(<ExplorerView {...props} />));
  await act(async () => jest.advanceTimersByTime(0));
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
