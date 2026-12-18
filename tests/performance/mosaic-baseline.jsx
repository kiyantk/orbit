import React, { Profiler } from "react";
import { createRoot } from "react-dom/client";
import OverviewMosaic from "../../src/components/OverviewMosaic";
import { useThumbnailEvents } from "../../src/thumbnailUpdates";

const nextFrame = () => new Promise(resolve => requestAnimationFrame(resolve));
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
const round = value => Math.round(value * 100) / 100;
function distribution(values) {
  const sorted = [...values].sort((a, b) => a - b);
  const percentile = fraction => round(sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * fraction))] || 0);
  return { count: values.length, p50: percentile(0.5), p95: percentile(0.95), max: percentile(1) };
}

window.runMosaicBaseline = async config => {
  const idleGaps = [];
  let lastFrame = await nextFrame();
  for (let frame = 0; frame < 20; frame++) {
    const timestamp = await nextFrame();
    idleGaps.push(timestamp - lastFrame);
    lastFrame = timestamp;
  }
  const calibration = { frameIntervalMs: distribution(idleGaps),
    visibility: document.visibilityState, devicePixelRatio: window.devicePixelRatio };
  if (calibration.frameIntervalMs.p50 > 100) throw new Error("Hidden-window RAF is throttled; timing baseline is invalid");
  const { mode, scale, width, height, count } = config;
  const counters = globalThis.__mosaicBaselineCounters = {
    tileRenders: 0, rowRenders: 0, subscriptions: 0, activeSubscriptions: 0, peakSubscriptions: 0,
  };
  const items = Array.from({ length: count }, (_, index) => ({
    id: index + 1, thumbnail_path: `synthetic/${index + 1}_thumb.jpg`,
  }));
  let commits = [], loads = 0, errors = 0, sourceChanges = 0;
  const imageErrorSamples = [];
  const host = document.getElementById("root");
  Object.assign(host.style, { width: `${width}px`, height: `${height}px` });
  host.addEventListener("load", () => loads++, true);
  host.addEventListener("error", event => {
    errors++;
    if (imageErrorSamples.length < 8) imageErrorSamples.push(event.target.src);
  }, true);
  const observer = new MutationObserver(records => {
    sourceChanges += records.filter(record => record.type === "attributes").length;
  });
  observer.observe(host, { subtree: true, attributes: true, attributeFilter: ["src"] });
  const root = createRoot(host);
  // Match App's connection lifetime while rows mount/unmount. The overview
  // index is supplied immediately: database query/IPC startup is excluded.
  function Fixture() {
    useThumbnailEvents();
    return <OverviewMosaic scale={scale} mosaicLayout={mode} imageLoading={config.imageLoading || "eager"}
      containerWidth={width} containerHeight={height} totalCount={items.length}
      fetchItems={(start, end) => items.slice(start, end)} />;
  }
  const profile = (_id, phase, actualDuration) => commits.push({ phase, actualDuration });
  const phases = [];
  let scroller;
  const tileSize = Math.max(14, 42 * (scale / 0.4));
  function visibleSample() {
    if (!scroller) return { visible: 0, missing: 0, missingPercent: 0 };
    const canvas = scroller.firstElementChild.firstElementChild;
    const top = scroller.scrollTop, bottom = top + scroller.clientHeight;
    let visible = 0, missing = 0;
    // Sample row geometry once per row; avoid per-image layout queries.
    for (const row of canvas.children) {
      const y = parseFloat(row.style.top);
      if (y + tileSize <= top || y >= bottom) continue;
      for (const cell of row.children) {
        visible++;
        const image = cell.firstElementChild;
        if (!image || !image.complete || !image.naturalWidth) missing++;
      }
    }
    return { visible, missing, missingPercent: round(100 * missing / Math.max(1, visible)) };
  }
  async function phase(name, action) {
    await window.electron.ipcRenderer.invoke("baseline-phase", name);
    const before = { ...counters, loads, errors, sourceChanges };
    commits = [];
    const gaps = [], blanks = [];
    let stopped = false, previous, lastSample = -Infinity;
    const sample = timestamp => {
      if (stopped) return;
      if (previous != null) gaps.push(timestamp - previous);
      previous = timestamp;
      if (timestamp - lastSample >= 250) {
        blanks.push(visibleSample().missingPercent);
        lastSample = timestamp;
      }
      requestAnimationFrame(sample);
    };
    requestAnimationFrame(sample);
    const started = performance.now();
    await action();
    const elapsedMs = performance.now() - started;
    stopped = true;
    const renderMs = commits.map(commit => commit.actualDuration);
    const protocol = await window.electron.ipcRenderer.invoke("baseline-phase-result");
    phases.push({ name, elapsedMs: round(elapsedMs),
      frameIntervalMs: distribution(gaps), framesOver33ms: gaps.filter(gap => gap > 33.4).length,
      commitMs: distribution(renderMs), totalRenderMs: round(renderMs.reduce((sum, value) => sum + value, 0)),
      tileRenders: counters.tileRenders - before.tileRenders,
      rowRenders: counters.rowRenders - before.rowRenders,
      subscriptions: counters.subscriptions - before.subscriptions,
      activeSubscriptions: counters.activeSubscriptions, peakSubscriptions: counters.peakSubscriptions,
      loads: loads - before.loads, errors: errors - before.errors, srcChanges: sourceChanges - before.sourceChanges,
      sampledMissingPercent: distribution(blanks), finalVisible: visibleSample(),
      heapUsedMiB: performance.memory ? round(performance.memory.usedJSHeapSize / 1024 / 1024) : null,
      processMemory: await window.electron.ipcRenderer.invoke("baseline-memory"),
      protocol,
    });
  }
  async function scroll(duration, target) {
    const start = performance.now();
    while (true) {
      await nextFrame();
      const progress = Math.min(1, (performance.now() - start) / duration);
      scroller.scrollTop = target(progress);
      if (progress === 1) break;
    }
    // Flush the final scroll event and its RAF-driven React update.
    await nextFrame(); await nextFrame();
  }
  try {
    await phase("entry", async () => {
      root.render(<Profiler id="mosaic" onRender={profile}><Fixture /></Profiler>);
      await nextFrame(); await nextFrame();
      scroller = host.firstElementChild;
      if (!scroller || scroller.clientHeight <= 0 || scroller.scrollHeight <= height) {
        throw new Error("Fixture did not create the expected scroll viewport");
      }
      await pause(1500);
    });
    // Deliberately stay inside the same row range to expose unnecessary work.
    await phase("within-row", async () => {
      for (let pixel = 1; pixel <= 8; pixel++) {
        scroller.scrollTop = pixel;
        await nextFrame(); await nextFrame();
      }
    });
    await phase("steady-down", () => scroll(1500, progress => 8 + progress * 900));
    await phase("fast-down", () => scroll(1000, progress => 908 + progress * 2400));
    await phase("return", () => scroll(1500, progress => 3308 * (1 - progress)));
    await phase("direction-changes", () => scroll(1000, progress => 500 * (1 - Math.cos(progress * Math.PI * 4))));
    let settle95Ms = null;
    await phase("settle", async () => {
      const start = performance.now();
      while (performance.now() - start < 3000) {
        if (visibleSample().missingPercent <= 5 && settle95Ms === null) settle95Ms = round(performance.now() - start);
        await pause(100);
      }
    });
    const enduranceMemory = [];
    if (config.endurance) await phase("repeat-returns", async () => {
      for (let cycle = 0; cycle < 4; cycle++) {
        await scroll(500, progress => progress * 2000);
        await scroll(500, progress => 2000 * (1 - progress));
        await pause(250);
        enduranceMemory.push(await window.electron.ipcRenderer.invoke("baseline-memory"));
      }
    });
    const result = { config, calibration, tileSize, settle95Ms, imageErrorSamples, enduranceMemory,
      viewport: { clientWidth: scroller.clientWidth, clientHeight: scroller.clientHeight,
        scrollWidth: scroller.scrollWidth, horizontalOverflow: scroller.scrollWidth > scroller.clientWidth },
      phases };
    if (!phases.some(item => item.commitMs.count > 0) || !counters.tileRenders || !counters.peakSubscriptions) {
      throw new Error("Profiling instrumentation did not run");
    }
    return result;
  } finally {
    observer.disconnect();
    root.unmount();
    await nextFrame();
    if (counters.activeSubscriptions !== 0) throw new Error("Thumbnail subscriptions leaked after unmount");
  }
};
