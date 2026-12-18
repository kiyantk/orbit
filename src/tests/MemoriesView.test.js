import React, { act } from "react";
import { createRoot } from "react-dom/client";
import MemoriesView from "../components/MemoriesView";

jest.mock("react-virtualized", () => {
  const React = require("react");
  return {
    Grid: ({ rowCount, columnCount, cellRenderer }) => (
      <div>
        {Array.from({ length: rowCount * columnCount }, (_, index) => cellRenderer({
          key: String(index),
          columnIndex: index % columnCount,
          rowIndex: Math.floor(index / columnCount),
          style: { top: 0, left: 0 },
        }))}
      </div>
    ),
  };
});

const DETAILS = [
  { id: 1, title: "Holiday", description: "Summer photos", color: "#123456", mediaIds: [11, 12, 13] },
  { id: 2, title: "Empty memory", description: "", color: "#654321", mediaIds: [] },
];

let container;
let root;
let props;
let memories;
let invoke;
const originalResizeObserver = global.ResizeObserver;

beforeAll(() => {
  global.IS_REACT_ACT_ENVIRONMENT = true;
  global.ResizeObserver = class {
    constructor(callback) { this.callback = callback; }
    observe(target) {
      if (target.classList.contains("memories-content")) {
        this.callback([{ contentRect: { width: 800, height: 600 } }]);
      }
    }
    disconnect() {}
  };
});

afterAll(() => {
  delete global.IS_REACT_ACT_ENVIRONMENT;
  global.ResizeObserver = originalResizeObserver;
});

beforeEach(() => {
  memories = DETAILS.map((details) => ({
    id: details.id,
    title: details.title,
    description: details.description,
    color: details.color,
    created: 1,
    total: details.mediaIds.length,
    thumbnails: details.mediaIds.length ? [{ id: details.mediaIds[0] }] : [],
    selection: { type: "custom-memory", memoryId: details.id },
  }));
  invoke = jest.fn(async (channel, payload) => {
    if (channel === "fetch-memories") return [...memories];
    if (channel === "fetch-years") return [{
      year: 2024, total: 3, thumbnails: [], selection: { type: "year", year: 2024 },
    }];
    if (channel === "fetch-months" || channel === "fetch-trips") return [];
    if (channel === "memory:get-details") {
      return { success: true, memory: DETAILS.find((memory) => memory.id === payload.id) };
    }
    if (channel === "delete-memory") {
      memories = memories.filter((memory) => memory.id !== payload.id);
      return { success: true };
    }
    if (channel === "add-memory" || channel === "update-memory") return { success: true };
    throw new Error(`Unexpected IPC channel: ${channel}`);
  });
  window.electron = { ipcRenderer: { invoke } };
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  props = {
    memoryMode: null,
    switchMemoryMode: jest.fn(),
    memoryLayout: "list",
    onAddMedia: jest.fn(),
    onViewMemory: jest.fn(),
  };
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  delete window.electron;
  jest.restoreAllMocks();
});

async function renderView(changes = {}) {
  props = { ...props, ...changes };
  await act(async () => root.render(<MemoriesView {...props} />));
}

function card(title = "Holiday") {
  return Array.from(container.querySelectorAll(".memory-box"))
    .find((element) => element.querySelector(".title").textContent === title);
}

async function openMenu(title = "Holiday") {
  await act(async () => card(title).dispatchEvent(new MouseEvent("contextmenu", {
    bubbles: true, cancelable: true, clientX: 120, clientY: 160, button: 2,
  })));
}

async function clickMenu(label) {
  const button = Array.from(container.querySelectorAll('[role="menuitem"]'))
    .find((element) => element.textContent === label);
  await act(async () => button.click());
}

async function selectTab(label) {
  const tab = Array.from(container.querySelectorAll(".settings-list-item"))
    .find((element) => element.textContent === label);
  await act(async () => tab.click());
}

test.each(["list", "grid"])("opens a context menu in %s layout without viewing the memory", async (memoryLayout) => {
  await renderView({ memoryLayout });
  await openMenu();

  expect(Array.from(container.querySelectorAll('[role="menuitem"]'), (button) => button.textContent))
    .toEqual(["Edit", "Select Media", "Delete"]);
  expect(props.onViewMemory).not.toHaveBeenCalled();
  expect(container.querySelector(".welcome-popup")).toBeNull();
  expect(container.querySelector('[role="menu"] button')).toBe(document.activeElement);
});

test("edits a memory without entering edit mode or offering media/delete buttons", async () => {
  await renderView();
  await openMenu();
  await clickMenu("Edit");

  expect(container.querySelector(".welcome-popup h2").textContent).toBe("Edit Memory");
  expect(container.querySelector('input[placeholder="Title"]').value).toBe("Holiday");
  expect(Array.from(container.querySelectorAll(".welcome-popup button"), (button) => button.textContent))
    .toEqual(["Cancel", "Save Changes"]);
  expect(container.querySelector(".quick-add-ui")).toBeNull();
  expect(props.switchMemoryMode).not.toHaveBeenCalled();

  await act(async () => container.querySelector(".popup-bottom-bar-right button").click());
  expect(invoke).toHaveBeenCalledWith("update-memory", expect.objectContaining({ id: 1, title: "Holiday" }));
  expect(container.querySelector(".welcome-popup")).toBeNull();
});

test("selects media using the full existing membership", async () => {
  await renderView();
  await openMenu();
  await clickMenu("Select Media");

  expect(props.onAddMedia).toHaveBeenCalledWith(expect.objectContaining({ id: 1, existing: [11, 12, 13] }));
  expect(container.querySelector(".welcome-popup")).toBeNull();
  expect(container.querySelector('[role="menu"]')).toBeNull();
});

test("can select media for an empty memory", async () => {
  await renderView();
  await openMenu("Empty memory");
  await clickMenu("Select Media");

  expect(props.onAddMedia).toHaveBeenCalledWith(expect.objectContaining({ id: 2, existing: [] }));
});

test("deletes the clicked memory and refreshes the cards", async () => {
  await renderView();
  await openMenu("Empty memory");
  await clickMenu("Delete");

  expect(invoke).toHaveBeenCalledWith("delete-memory", { id: 2 });
  expect(card("Empty memory")).toBeUndefined();
  expect(card("Holiday")).toBeDefined();
});

test("offers custom memory actions in All, while regular clicks still open memories", async () => {
  await renderView();
  await selectTab("All");
  await openMenu();
  await clickMenu("Edit");
  await act(async () => container.querySelector(".popup-bottom-bar-left button").click());

  expect(container.querySelector(".settings-list-active").textContent).toBe("All");
  await act(async () => card().click());
  expect(props.onViewMemory).toHaveBeenCalledWith({ type: "custom-memory", memoryId: 1 });

  await act(async () => card("2024").dispatchEvent(new MouseEvent("contextmenu", { bubbles: true })));
  expect(container.querySelector('[role="menu"]')).toBeNull();
});

test("dismisses the menu with Escape, an outside click, or scrolling", async () => {
  await renderView();
  await openMenu();
  await act(async () => document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })));
  expect(container.querySelector('[role="menu"]')).toBeNull();

  await openMenu();
  await act(async () => document.body.dispatchEvent(new MouseEvent("mousedown", { bubbles: true })));
  expect(container.querySelector('[role="menu"]')).toBeNull();

  await openMenu();
  await act(async () => container.querySelector(".memories-content").dispatchEvent(new Event("scroll")));
  expect(container.querySelector('[role="menu"]')).toBeNull();
  expect(props.onAddMedia).not.toHaveBeenCalled();
});

test("starts a new memory after cancelling an edit", async () => {
  await renderView();
  await openMenu();
  await clickMenu("Edit");
  await act(async () => container.querySelector(".popup-bottom-bar-left button").click());
  await renderView({ memoryMode: "new" });

  expect(container.querySelector(".welcome-popup h2").textContent).toBe("Add New Memory");
  expect(container.querySelector('input[placeholder="Title"]').value).toBe("");
  expect(container.querySelector(".quick-add-ui")).not.toBeNull();
  await act(async () => container.querySelector(".popup-bottom-bar-right button").click());
  expect(invoke).toHaveBeenCalledWith("add-memory", expect.not.objectContaining({ id: 1 }));
});

test("does not navigate to media selection when memory details cannot be loaded", async () => {
  await renderView();
  invoke.mockResolvedValueOnce({ success: false, error: "Memory not found" });
  jest.spyOn(console, "error").mockImplementation(() => {});
  await openMenu();
  await clickMenu("Select Media");

  expect(props.onAddMedia).not.toHaveBeenCalled();
  expect(container.querySelector(".welcome-popup")).toBeNull();
});
