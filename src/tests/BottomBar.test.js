import React, { act } from "react";
import { createRoot } from "react-dom/client";
import BottomBar from "../components/BottomBar";

let container;
let root;
let props;
let indexedCount;
let listeners;
let invoke;

beforeAll(() => {
  global.IS_REACT_ACT_ENVIRONMENT = true;
});

afterAll(() => {
  delete global.IS_REACT_ACT_ENVIRONMENT;
});

beforeEach(() => {
  jest.useFakeTimers();
  indexedCount = 35700;
  listeners = new Map();
  invoke = jest.fn(async () => indexedCount);
  window.electron = {
    ipcRenderer: {
      invoke,
      on: (channel, callback) => {
        listeners.set(channel, callback);
        return () => listeners.delete(channel);
      },
    },
  };
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  props = { activeView: "explore", explorerScale: 1, filteredCount: 35700 };
});

afterEach(async () => {
  await act(async () => root?.unmount());
  container.remove();
  delete window.electron;
  jest.useRealTimers();
});

async function renderBar(changes = {}) {
  props = { ...props, ...changes };
  await act(async () => root.render(<BottomBar {...props} />));
}

function displayedCount() {
  return container.querySelector(".bottom-bar-media-counter span")?.textContent.trim();
}

test("refreshes the total on returning to Explorer even when its filtered count is unchanged", async () => {
  await renderBar();
  expect(displayedCount()).toBe("35700");

  await renderBar({ activeView: "settings" });
  indexedCount = 35750;
  await renderBar({ activeView: "explore" });
  expect(displayedCount()).toBe("35750 (35700)");

  await renderBar({ filteredCount: 35750 });
  expect(displayedCount()).toBe("35750");
});

test("updates the total after indexing while preserving the filtered count", async () => {
  await renderBar({ filteredCount: 50 });
  expect(displayedCount()).toBe("35700 (50)");

  indexedCount = 35750;
  await act(async () => {
    const progress = listeners.get("indexing-progress");
    progress({ processed: 25, total: 50 });
    jest.advanceTimersByTime(100);
    progress({ processed: 50, total: 50 });
    jest.advanceTimersByTime(250);
  });
  expect(displayedCount()).toBe("35750 (50)");
  expect(invoke).toHaveBeenCalledTimes(2);
});

test("ignores an older count response that arrives after the indexing refresh", async () => {
  let resolveOldCount;
  invoke.mockImplementationOnce(() => new Promise((resolve) => { resolveOldCount = resolve; }));
  await renderBar({ filteredCount: 35750 });

  indexedCount = 35750;
  await act(async () => {
    listeners.get("indexing-progress")({ processed: 50, total: 50 });
    jest.advanceTimersByTime(250);
  });
  expect(displayedCount()).toBe("35750");

  await act(async () => resolveOldCount(35700));
  expect(displayedCount()).toBe("35750");
});

test("keeps refreshing the total when no progress event is available", async () => {
  await renderBar({ filteredCount: 50 });
  indexedCount = 35750;
  await act(async () => jest.advanceTimersByTime(10000));
  expect(displayedCount()).toBe("35750 (50)");
});

test("cleans up pending refreshes and the indexing subscription on unmount", async () => {
  await renderBar();
  listeners.get("indexing-progress")({ processed: 50, total: 50 });

  await act(async () => root.unmount());
  root = null;
  expect(listeners.size).toBe(0);
  await act(async () => jest.advanceTimersByTime(10000));
  expect(invoke).toHaveBeenCalledTimes(1);
});
