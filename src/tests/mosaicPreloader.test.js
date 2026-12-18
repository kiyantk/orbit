import { createMosaicPreloader } from "../mosaicPreloader";
import { readyOverviewSource, retainOverviewThumbnail, subscribeThumbnailBatches } from "../thumbnailUpdates";

jest.mock("../thumbnailUpdates", () => ({
  readyOverviewSource: jest.fn(), retainOverviewThumbnail: jest.fn(), subscribeThumbnailBatches: jest.fn(),
}));

let sources, images, publish, releases, unsubscribe, preloader;
beforeEach(() => {
  sources = new Map(); images = []; releases = []; unsubscribe = jest.fn();
  readyOverviewSource.mockImplementation(id => sources.get(id) || null);
  retainOverviewThumbnail.mockImplementation(() => { const release = jest.fn(); releases.push(release); return release; });
  subscribeThumbnailBatches.mockImplementation(listener => { publish = listener; return unsubscribe; });
});
afterEach(() => preloader?.dispose());
function fixture(options = {}) {
  preloader = createMosaicPreloader({ ...options, createImage: () => {
    const image = { src: "", onload: null, onerror: null, decode: jest.fn(async () => {}) };
    images.push(image);
    return image;
  } });
  return preloader;
}
function ready(...ids) { for (const id of ids) sources.set(id, `orbit://thumbs/${id}_thumb_64.jpg?v=ready`); }
async function load(image) {
  image.onload();
  // Flush the decode promise and completion handler without real I/O/timers.
  for (let turn = 0; turn < 5; turn++) await Promise.resolve();
}

test("caps interest at 512, loads eight images at a time and waits for decoded completion", async () => {
  ready(...Array.from({ length: 600 }, (_, index) => index + 1));
  fixture().update(Array.from({ length: 600 }, (_, index) => index + 1));
  expect(releases).toHaveLength(512);
  expect(images).toHaveLength(8);
  let resolve;
  images[0].decode.mockImplementation(() => new Promise(done => { resolve = done; }));
  images[0].onload(); await Promise.resolve();
  expect(images).toHaveLength(8);
  resolve();
  for (let turn = 0; turn < 5; turn++) await Promise.resolve();
  expect(images).toHaveLength(9);
  expect(images.every(image => image.fetchPriority === "low" && image.loading === "eager")).toBe(true);
});

test("a direction change discards old queued targets and stale completions cannot repopulate them", async () => {
  ready(1, 2, 3, 10, 11);
  fixture({ concurrency: 1 }).update([1, 2, 3]);
  const obsolete = images[0], lateLoad = obsolete.onload;
  preloader.update([10, 11]);
  expect(obsolete.src).toBe("");
  expect(releases.slice(0, 3).every(release => release.mock.calls.length === 1)).toBe(true);
  expect(images[1].src).toContain("/10_thumb_64");
  lateLoad();
  for (let turn = 0; turn < 5; turn++) await Promise.resolve();
  expect(images).toHaveLength(2);
  await load(images[1]);
  expect(images[2].src).toContain("/11_thumb_64");
  expect(images.every(image => !/\/(2|3)_thumb/.test(image.src))).toBe(true);
  preloader.dispose(); preloader.dispose();
  expect(images[2].src).toBe("");
  expect(unsubscribe).toHaveBeenCalledTimes(1);
});

test("uses a bounded decoded cache when revisiting targets and reloads changed revisions", async () => {
  ready(1, 2, 3);
  fixture({ concurrency: 1, cacheLimit: 2 }).update([1]);
  await load(images[0]);
  preloader.update([2]); await load(images[1]);
  preloader.update([1]);
  expect(images).toHaveLength(2);
  preloader.update([3]); await load(images[2]);
  preloader.update([2]);
  expect(images).toHaveLength(4); // 2 was the least recently used decoded image.
  await load(images[3]);
  sources.set(2, "orbit://thumbs/2_thumb_64.jpg?v=replaced");
  publish([{ id: 2 }]);
  expect(images[4].src).toContain("?v=replaced");
});

test("waits for ready overview URLs and avoids looping on missing or failed prefetches", async () => {
  fixture({ concurrency: 1 }).update([1, 2]);
  expect(images).toHaveLength(0);
  ready(1); publish([{ id: 1 }]);
  expect(images).toHaveLength(1);
  images[0].onerror();
  preloader.update([1, 2]); publish([{ id: 1 }]);
  expect(images).toHaveLength(1);
  sources.set(1, "orbit://thumbs/1_thumb_64.jpg?v=fixed");
  publish([{ id: 1 }]);
  expect(images[1].src).toContain("?v=fixed");
});
