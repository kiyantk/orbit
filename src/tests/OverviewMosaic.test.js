import React, { act } from "react";
import { createRoot } from "react-dom/client";
import OverviewMosaic from "../components/OverviewMosaic";
import ThumbnailImage from "../components/ThumbnailImage";

jest.mock("../components/ThumbnailImage", () => jest.fn(({ file }) => (
  <img alt="" data-id={file.id} data-revision={file.thumbnail_revision} />
)));

let root, container, animationFrames;
beforeAll(() => { global.IS_REACT_ACT_ENVIRONMENT = true; });
afterAll(() => { delete global.IS_REACT_ACT_ENVIRONMENT; });
beforeEach(() => {
  jest.useFakeTimers();
  ThumbnailImage.mockClear();
  ThumbnailImage.mockImplementation(({ file }) => (
    <img alt="" data-id={file.id} data-revision={file.thumbnail_revision} />
  ));
  animationFrames = new Map();
  let nextFrame = 0;
  jest.spyOn(window, "requestAnimationFrame").mockImplementation(callback => {
    const id = ++nextFrame;
    animationFrames.set(id, callback);
    return id;
  });
  jest.spyOn(window, "cancelAnimationFrame").mockImplementation(id => animationFrames.delete(id));
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});
afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  delete window.electron;
  jest.restoreAllMocks();
  jest.useRealTimers();
});

const ITEMS = Array.from({ length: 300 }, (_, index) => ({ id: index + 1, thumbnail_path: "cache" }));
function fixture(changes = {}) {
  return { scale: 0.1, containerWidth: 56, containerHeight: 30, totalCount: ITEMS.length,
    fetchItems: jest.fn((start, end) => ITEMS.slice(start, end)), ...changes };
}
async function renderMosaic(props) {
  await act(async () => root.render(<OverviewMosaic {...props} />));
}
async function scrollTo(top) {
  await act(async () => {
    container.firstChild.scrollTop = top;
    container.firstChild.dispatchEvent(new Event("scroll"));
  });
  const callbacks = [...animationFrames.values()];
  animationFrames.clear();
  await act(async () => callbacks.forEach(callback => callback(0)));
}

test("keeps the same rendered window during tiny scrolls while reporting the latest position", async () => {
  const props = fixture({ onMosaicScroll: jest.fn() });
  await renderMosaic(props);
  const requests = props.fetchItems.mock.calls.length;
  ThumbnailImage.mockClear();
  for (let pixel = 1; pixel <= 8; pixel++) await scrollTo(pixel);
  expect(props.fetchItems).toHaveBeenCalledTimes(requests);
  expect(ThumbnailImage).not.toHaveBeenCalled();
  expect(props.onMosaicScroll).toHaveBeenCalledTimes(8);
  expect(props.onMosaicScroll).toHaveBeenLastCalledWith(8);
});

test("keeps overlapping thumbnails mounted and renders entering rows when scrolling in either direction", async () => {
  const props = fixture();
  await renderMosaic(props);
  const overlap = container.querySelector('[data-id="21"]');
  ThumbnailImage.mockClear();
  await scrollTo(112);
  expect(props.fetchItems.mock.calls).toContainEqual([20, 60]);
  expect(container.querySelector('[data-id="21"]')).toBe(overlap);
  expect(ThumbnailImage.mock.calls.map(([{ file }]) => file.id)).toEqual(
    Array.from({ length: 32 }, (_, index) => index + 29),
  );
  ThumbnailImage.mockClear();
  await scrollTo(0);
  expect(container.querySelector('[data-id="21"]')).toBe(overlap);
  expect(ThumbnailImage.mock.calls.map(([{ file }]) => file.id)).toEqual(
    Array.from({ length: 20 }, (_, index) => index + 1),
  );
});

test("prefetches beyond the rendered window in the scroll direction and assigns eager foreground priority", async () => {
  const props = fixture();
  await renderMosaic(props);
  expect(props.fetchItems.mock.calls).toContainEqual([28, 40]);
  const first = ThumbnailImage.mock.calls.find(([{ file }]) => file.id === 1)[0];
  const overscan = ThumbnailImage.mock.calls.find(([{ file }]) => file.id === 25)[0];
  expect(first).toMatchObject({ loading: "eager", thumbnailPriority: "visible", fetchPriority: "high" });
  expect(overscan).toMatchObject({ loading: "eager", thumbnailPriority: "nearby", fetchPriority: "low" });
  await scrollTo(112);
  expect(props.fetchItems.mock.calls).toContainEqual([60, 72]);
  props.fetchItems.mockClear();
  await scrollTo(98);
  expect(props.fetchItems.mock.calls).toContainEqual([4, 16]);
  ThumbnailImage.mockClear();
  await renderMosaic({ ...props, imageLoading: "lazy" });
  expect(ThumbnailImage.mock.calls.every(([properties]) => properties.loading === "lazy")).toBe(true);
});

test("renders changed item data and uses the latest selection callback after a parent update", async () => {
  const onSelectItem = jest.fn();
  const props = fixture({ onSelectItem });
  await renderMosaic(props);
  const unchanged = container.querySelector('[data-id="1"]');
  const items = [...ITEMS];
  items[1] = { ...items[1], thumbnail_revision: "updated" };
  ThumbnailImage.mockClear();
  await renderMosaic({ ...props, fetchItems: (start, end) => items.slice(start, end) });
  expect(ThumbnailImage.mock.calls.map(([{ file }]) => file.id)).toEqual([2]);
  expect(container.querySelector('[data-id="1"]')).toBe(unchanged);
  expect(container.querySelector('[data-id="2"]').dataset.revision).toBe("updated");

  const latestSelect = jest.fn();
  const resolved = { ...items[1], filename: "resolved.jpg" };
  const invoke = jest.fn(async () => ({ success: true, item: resolved }));
  window.electron = { ipcRenderer: { invoke } };
  await renderMosaic({ ...props, onSelectItem: latestSelect, fetchItems: (start, end) => items.slice(start, end) });
  await act(async () => container.querySelector('[data-id="2"]').parentElement.click());
  expect(invoke).toHaveBeenCalledWith("get-item-by-id", 2);
  expect(latestSelect).toHaveBeenCalledWith(resolved);
  expect(onSelectItem).not.toHaveBeenCalled();
});

test("updates controlled positions and geometry without resetting to an old controlled position", async () => {
  const props = fixture({ scrollTop: 0 });
  await renderMosaic(props);
  await scrollTo(112);
  await renderMosaic({ ...props, containerWidth: 112 });
  expect(container.firstChild.scrollTop).toBe(112);
  expect(props.fetchItems.mock.calls).toContainEqual([40, 120]);
  await renderMosaic({ ...props, containerWidth: 112, scale: 0.3 });
  await act(async () => jest.advanceTimersByTime(120));
  expect(container.firstChild.scrollTop).toBe(112);
  expect(props.fetchItems.mock.calls).toContainEqual([0, 27]);
  await renderMosaic({ ...props, containerWidth: 112, scale: 0.3, scrollTop: 280 });
  expect(container.firstChild.scrollTop).toBe(280);
  expect(props.fetchItems.mock.calls).toContainEqual([15, 42]);
});

test.each([
  [undefined, 1600, 400],
  ["mobile", 300, 300],
  ["wide", 1600, 1200],
  ["wide", 1300, 1200],
  ["wide", 1299, 1169.1],
  ["wide", 800, 720],
  ["full", 1600, 1600],
  ["full", 800, 800],
])("renders %s layout at %ipx with matching width and visible item range", async (mode, availableWidth, width) => {
  const fetchItems = jest.fn(() => []);
  await act(async () => root.render(<OverviewMosaic scale={0.1} mosaicLayout={mode}
    containerWidth={availableWidth} containerHeight={140} totalCount={10000}
    fetchItems={fetchItems} />));
  const canvas = container.firstChild.firstChild.firstChild;
  expect(parseFloat(canvas.style.maxWidth)).toBeCloseTo(width);
  const cols = Math.max(1, Math.floor(width / 14));
  expect(canvas.firstChild.children).toHaveLength(cols);
  expect(fetchItems.mock.calls).toContainEqual([0, 14 * cols]);
  expect(parseFloat(canvas.style.height)).toBe(Math.ceil(10000 / cols) * 14);
});

test("updates width and loading range when the layout or available width changes", async () => {
  const fetchItems = jest.fn(() => []);
  for (const [mode, availableWidth, width] of [["mobile", 1600, 400], ["wide", 1600, 1200],
    ["wide", 800, 720], ["full", 800, 800]]) {
    await act(async () => root.render(<OverviewMosaic scale={0.1} mosaicLayout={mode}
      containerWidth={availableWidth} containerHeight={140} totalCount={10000}
      fetchItems={fetchItems} />));
    expect(fetchItems.mock.calls).toContainEqual([0, 14 * Math.floor(width / 14)]);
    expect(parseFloat(container.firstChild.firstChild.firstChild.style.maxWidth)).toBe(width);
  }
});
