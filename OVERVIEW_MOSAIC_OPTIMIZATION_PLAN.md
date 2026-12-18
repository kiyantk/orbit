# OverviewMosaic optimization

## Scope and run boundaries

The Mobile/Wide/Full setting is already implemented. Improve scrolling and time
spent showing empty tiles without changing selection, layout widths, zoom
anchoring, thumbnail replacement, or recovery behavior. Each numbered run is
separately requested by the user; completing a run does not authorize the next.

| Run | Work | Status |
| --- | --- | --- |
| 1 | Establish a repeatable baseline and trace rendering/loading | Completed 2026-12-18; 18 measured cases |
| 2 | Reduce row/tile rendering and avoid updates within an unchanged row range | Completed; focused checks passed, benchmarks deferred |
| 3 | Bound cached-file reads, stabilize revision/readiness delivery and consolidate subscriptions | Completed; focused checks passed, benchmark comparison deferred |
| 4 | Bounded directional prefetching, visible-first scheduling, and eager/lazy comparison | Completed; comparison recorded in Run 5 |
| 5 | Repeat the baseline, tune limits, verify interactions and document remaining bottlenecks | Completed; final results and limits below |

Canvas rendering and thumbnail atlases require a separate proposal. Run 1 added
standalone diagnostics only. Runs 2-4 change rendering and thumbnail delivery
as described below; Run 1 measurements remain the historical baseline.

Verification preference following Run 1: the user requested minimal tests and
benchmarking during intermediate runs. Use focused regression suites and one
renderer build where applicable; defer the expensive Electron benchmark matrix
and broader performance comparisons to Run 5. Do not repeat Run 1's fixture
generation/matrix by default for Runs 2-4.

Final defaults retained after Run 5: eager mounted images; 32 concurrent file
reads and 16,384 pending; eight current preloads and a 512-image preload cache.
Run 5 reduced handler requests and render work and eliminated the observed
file-handle exhaustion. Dense cold-load pauses and fast-scroll unfinished
images remain; this is not a claim of uniformly smooth desktop rendering.

## Reproduce the baseline

From the repository root, with the locked dependencies already installed:

```powershell
node scripts/overview-mosaic-baseline.cjs --case wide-10
node scripts/overview-mosaic-baseline.cjs --repeat 3
```

The first command validates one demanding case. The second runs the complete
Mobile/Wide/Full by 10%/30% matrix three times. `--case` accepts `mobile-10`,
`mobile-30`, `wide-10`, `wide-30`, `full-10`, or `full-30`; `--repeat` accepts 1-5.
The current harness also accepts `--loading eager` (default) or `--loading lazy`
for the mounted mosaic images. For a focused comparison in Run 5, use the same
case and repeat count with each value; prefetch settings stay identical:

```powershell
node scripts/overview-mosaic-baseline.cjs --case wide-10 --loading eager
node scripts/overview-mosaic-baseline.cjs --case wide-10 --loading lazy
```

Run 1's saved report used the original lazy-loading implementation. These
commands measure the current implementation and do not rewrite that baseline.
`--final-checks` runs the six-case matrix once plus Wide/10% lazy, the 1299px
and 1300px Wide threshold cases, and Wide/20%. Wide/10% also gets four extra
short return cycles for memory snapshots. `--case` can take comma-separated
names. `--read-concurrency 1..128` is a diagnostic override (default 32), not an
application setting. The final focused override experiment was:

```powershell
node scripts/overview-mosaic-baseline.cjs --final-checks
node scripts/overview-mosaic-baseline.cjs --case wide-10,full-10 --read-concurrency 64
node tests/thumbnail-app-smoke.cjs . --mosaic
```
Run without competing builds or other benchmarks. Keep the same machine and
power settings for comparisons. Raw timestamped JSON reports are written under
the ignored `.overview-mosaic-baseline/` directory. Generated bundles, isolated
Electron userData, session caches and JPEGs live in a validated temporary
directory that is removed on exit. No media or library database is used.

The harness uses existing webpack/Babel dependencies, the React production
profiling build, and the installed Electron runtime. Test-only Babel
instrumentation counts `Tile`/`TileRow` function executions and thumbnail
subscriptions. CRA does not load this instrumentation. The fixture imports the
real `OverviewMosaic`, `ThumbnailImage`, `thumbnailUpdates`, preload bridge, and
`createVisualAssetHandler` file-serving code; no benchmark branches are added to
those production files.

### Workload

- 40,000 pre-existing synthetic thumbnail pairs (64x64 overview and 200x200
  fallback JPEGs), 16 visual variants. Overview files are 462-828 bytes.
- A fixed 1600x800 CSS-pixel mosaic viewport. Wide uses 1200px in this matrix;
  narrower responsive widths are a follow-up validation case.
- A new in-memory browser session and renderer per layout/scale/repetition.
  Readiness starts empty. Synthetic IPC replies report up to 128 existing,
  ready thumbnails per request, matching the response shape. The actual
  renderer's 200ms batching, queue limits, caching and subscriptions run intact.
- Overview item metadata is supplied immediately, matching `id` and
  `thumbnail_path` fields in the current overview query. This excludes the
  whole-library query and its IPC transfer from the scrolling measurements.
- Entry (1.5s), eight one-pixel scroll movements within one row range, steady
  down (900px in 1.5s), fast down (2400px in 1s), return to the start (1.5s),
  direction changes (1s), and settling at the start (3s).
- Each motion ends with two animation frames to flush the scroll event and its
  RAF-driven React update. The return phase revisits earlier items, but does
  not assume all images remain in Chromium's cache.

### Metrics and their limits

The JSON records React render duration per commit and render counts, RAF frame intervals,
thumbnail subscriptions, image load/error events and `src` changes, protocol
request counts/versioning/unique URLs/bytes/read-response timings/concurrency, approximate
JS heap, and the percentage of visible tiles without a loaded image.
The `commitMs` field is React Profiler's `actualDuration` for rendering the
subtree associated with that commit; it does not measure DOM commit/paint time.
`srcChanges` includes initial attribute assignments as well as later source
changes; it is not a count of replacement loads alone. Image error events are
observed at the mounted host, so detached/unmounted image failures can be
absent from that count. Main-process file errors and protocol statuses are
reported separately and must also be inspected.
File reads are attributed to the phase where the request starts. The harness
drains outstanding reads at the end of each case and then finalizes their
timings and byte counts, including reads that completed in a later phase.
These are handler response timings (including queue contention), not isolated
disk-device latency. Counts of unique URLs are per phase, not across the case.
`peakConcurrentReads` counts overlapping handler/read promises in that phase,
not OS handles or worker threads; outstanding reads from a preceding phase
can overlap as well. Short stressed phases may have few frame samples, making
their p95 close to the maximum; retain sample counts and run-to-run ranges
when interpreting the values.

Empty tiles are sampled every 250ms using `img.complete` and `naturalWidth`.
This detects missing/unfinished image loads, not the exact instant Chromium
decodes or paints an image. `settle95Ms` measures time from the final settle
phase until at least 95% of the current viewport has loaded. It is not a
per-image latency measurement. The sampling can miss brief blank intervals.
It can also count an image whose source is changing while Chromium still shows
previously painted pixels; it must not be presented as a screenshot-based
measurement of actual blank pixels.

RAF gaps are renderer scheduling observations, not a count of presented GPU
frames or direct wheel-input latency. Programmatic scrolling does not reproduce
all native input/compositor behavior. Hidden offscreen rendering uses a 60fps
target and GPU composition with bitmap readback, which adds overhead compared
with the visible desktop application. Idle calibration rejects a throttled
window before measuring. See [Electron's offscreen rendering documentation](https://www.electronjs.org/docs/latest/tutorial/offscreen-rendering/).

Profiling, mutation observation, sampling, and the instrumented protocol's body
copy add overhead. Compare this harness with itself, and validate perceived
smoothness in the visible application before claiming a user-facing gain.
JS heap is Chromium's approximate, potentially quantized value and does not
include decoded image/GPU memory. Fixture creation warms the
OS file cache; a fresh session is not a cold-disk measurement. Synthetic files
are simple gradients and may decode differently from real photographs.

The real App/Explorer parent, database readiness queries, thumbnail generation,
indexing, and publication events are excluded. Existing cached-file loading and
new thumbnail generation are separate cases. Do not interpret these results as
worker throughput, startup query timing, or complete application performance.

## Rendering and loading path at Run 1 (before Run 2)

1. `main.js` handles `fetch-file-overview`, returning the entire matching
   `id, thumbnail_path` index ordered by `media_id`. It does not return a
   thumbnail revision or overview-readiness flag.
2. `ExplorerView` waits for the initial page and schedules the overview request
   after painting. It keeps the result in `overviewIndexRef` and passes a fresh
   slice of the rendered range to `OverviewMosaic`.
3. `OverviewMosaic` updates scroll state through RAF, and renders the viewport
   plus three extra rows in each direction. At 10%, tiles are 14px, so the
   nominal extra buffer is just 42px per side. At 30%, it is 94.5px.
4. Each render creates a fresh `visibleItems` array shared by every row. Each
   row creates a fresh click callback for each populated tile. These changing
   props invalidate the existing `React.memo` boundaries even when the row
   range and item objects have not changed.
5. Each `ThumbnailImage` calls `useThumbnailSource` twice, for overview and
   fallback sources. Each call creates an external-store subscription/effect.
   Priority IDs are deduplicated, so two subscriptions do not necessarily mean
   two IPC requests.
6. Without a cached readiness record, the overview starts with an unversioned
   `_thumb_64.jpg` URL. The hook asks for readiness, even when the thumbnail
   path is already present. A later revision can change the URL to `?v=...`.
7. Priority requests wait 200ms, send at most 128 IDs per batch, and retain at
   most 512 pending IDs, dropping the oldest as new IDs arrive. Thousands of
   mounted tiles exceed that pending budget; not every mounted tile is
   guaranteed a readiness response before it is unmounted. The readiness cache
   has a 4096-record target but retains records that have active subscribers,
   so it is not a hard memory cap for a dense viewport.
8. The `orbit://` handler reads each file independently. Unversioned responses
   use `no-store`; successful revisioned responses use long-lived immutable
   caching. A revision URL change can therefore cause a second file request.
   There is no read-concurrency admission limit in this handler. In the
   synthetic Wide/10% stress workload, the process encountered `EMFILE` while
   serving existing files; those errors become retryable 404s through the
   normal handler and can trigger fallback image loads.
9. Images use `loading="lazy"` and asynchronous decode hints in an already
   virtualized grid. There is no explicit wait-for-all-images barrier.
10. Actual missing-thumbnail generation goes through the durable thumbnail
    service, worker pool, bounded publication writes and `thumbnails-ready`
    events. Increasing generation concurrency is not the first optimization
    for an already-generated thumbnail workload, and writer coordination must
    remain intact.

## Run 1 measurements

The source checkout was at `71a87ea` with the earlier layout-setting changes
still uncommitted. These Git blob hashes identify the measured production
files independently of the commit (obtain with `git hash-object <file>`):

| File | Blob hash |
| --- | --- |
| `src/components/OverviewMosaic.js` | `910608bec5d2b365686709d9caf08680998d3fcd` |
| `src/components/ThumbnailImage.js` | `eb050b5cdb057273e86e4e2e6fabb8ee4d9251a1` |
| `src/thumbnailUpdates.js` | `6151c53a953a6772c3b2b204857ea209c8869673` |
| `src/mosaicLayout.js` | `c2e219120c1d9b5e84879c1fe53c1ec5a1e6d196` |
| `services/thumbnails/thumbnail-protocol.js` | `2ed8e5dc8d961aeb859dbfc8b86b40b9b90183ff` |

### Final measured baseline

Command: `node scripts/overview-mosaic-baseline.cjs --repeat 3`.
All six layout/scale cases completed three times (18 cases, seven phases each).
The local raw report is
[baseline-1797622004768.json](.overview-mosaic-baseline/baseline-1797622004768.json).
It is ignored/generated; the tables here preserve the main findings in source
control. Earlier JSON reports in that directory are preliminary attempts.

Environment: Windows x64, AMD Ryzen 7 7700X (16 logical CPUs), Electron 34.5.8,
Chromium 132.0.6834.210, device pixel ratio 1.25. All 18 idle calibration
medians were 16.7ms. Overview JPEGs were 462-828 bytes. No generation ran
during measurement.

Counts below were identical across all three repeats. Render duration is the
median of each repeat's p95 render duration for the eight one-pixel movements;
the row range does not change during those movements.

| Case | Initially mounted tiles | Initial active subscriptions | Tile renders for eight tiny movements | Render p95 per commit (ms) |
| --- | ---: | ---: | ---: | ---: |
| Mobile 10% | 1,736 | 3,472 | 13,888 | 14.2 |
| Mobile 30% | 360 | 720 | 2,880 | 5.4 |
| Wide 10% | 5,270 | 10,540 | 42,160 | 38.6 |
| Wide 30% | 1,140 | 2,280 | 9,120 | 10.3 |
| Full 10% | 7,068 | 14,136 | 56,544 | 47.2 |
| Full 30% | 1,500 | 3,000 | 12,000 | 12.1 |

The tile counts include overscan. At every scale, all mounted tiles execute
again on every tiny movement despite no newly visible rows. This is the most
direct Run 2 target. Two subscriptions per mounted image are also confirmed.

The following are median per-repeat p95 RAF gaps in this instrumented,
offscreen workload. They are **not visible-app frame-rate measurements**.

| Case | Steady down (ms) | Fast down (ms) | Return (ms) | Steady p95 range across repeats (ms) |
| --- | ---: | ---: | ---: | --- |
| Mobile 10% | 50.1 | 116.7 | 133.4 | 33.4-50.1 |
| Mobile 30% | 16.7 | 33.2 | 16.7 | 16.7-16.8 |
| Wide 10% | 400.0 | 433.3 | 516.7 | 400.0-400.0 |
| Wide 30% | 33.4 | 66.7 | 66.7 | 33.4-49.9 |
| Full 10% | 466.6 | 666.6 | 733.4 | 450.1-466.7 |
| Full 30% | 50.1 | 116.6 | 99.9 | 50.1-66.7 |

The loading path has a separate, measurable problem:

| Case | Total handler requests, median | Unversioned request share, range | `EMFILE` counts in repeats 1 / 2 / 3 |
| --- | ---: | --- | --- |
| Mobile 10% | 18,028 | 76-79% | 0 / 0 / 0 |
| Mobile 30% | 3,984 | 39-40% | 0 / 0 / 0 |
| Wide 10% | 42,623 | 93-94% | 3,201 / 1,065 / 2,098 |
| Wide 30% | 12,818 | 65-67% | 0 / 0 / 0 |
| Full 10% | 55,469 | 94-95% | 6,417 / 7,270 / 2,609 |
| Full 30% | 15,864 | 72-74% | 0 / 0 / 0 |

Totals cover the entire scripted case, including revisits and fallback reads;
they are not unique-image counts. Shares are rounded to whole percentages.
`EMFILE` means too many open files in this process. All sampled failed paths
existed after reads drained; these failures were not absent fixture files.
The protocol converts them to retryable 404s, potentially adding fallback
requests on top of existing load. Aborted browser requests are recorded
separately; an unmount-related `ERR_ABORTED` is not counted as `EMFILE`.

Mobile/30% is a particularly clean caching example: entry mounts 360 tiles
but starts 720 handler requests, split into 360 unversioned and 360 revisioned
requests in every repeat. Dense cases have many more tiles than the 512-ID
pending-readiness budget and retain a much larger unversioned request share.

The 250ms image-completion samples also show heavy unfinished-load periods
in the dense cases, including during return/direction changes. They cannot
establish that pixels are absent or explain the user's perceived group paint
without a visible-app trace. Full/10% did not register 95% loaded in any of
the three settling-phase polling windows; later final snapshots reached zero
unfinished images in two repeats and 7.35% unfinished in the third. Sampling
and later source changes mean this is a bounded observation, not an exact
time-to-paint measurement.

No active file-read promises remained at the end of any case, and the
instrumented thumbnail subscription count returned to zero after each unmount.
This baseline shows excess work/pressure, not a demonstrated subscription
leak. The revised order is Run 2 rendering, then Run 3 read admission and
source/readiness/subscription work, then Run 4 prefetching. Adding more eager
requests before controlling serving pressure would be a poor experiment.

### Discarded attempts and fixture limitations

The initial ordinary hidden-window
experiment was discarded: it produced roughly 1000ms RAF intervals due to
hidden-window throttling, despite disabling background throttling. Its timings
must not be used as the performance baseline. The harness now uses offscreen
rendering and checks idle RAF cadence before running any scenario.
An initial matrix attempt also stopped after its first case because Electron
quit when its last window was destroyed. The harness now explicitly stays
alive between cases and rejects an incomplete matrix. Those preliminary reports
are diagnostic attempts, not the final baseline.
The fixture also records actual client dimensions and horizontal overflow:
native scrollbars can reduce Full's inner viewport. This is a standalone
component measurement, not proof of an overflow bug in Explorer, whose parent
subtracts 10px when providing `containerWidth` and uses application styles.
A subsequent Full stress case triggered image errors. The final fixture
includes base thumbnails as well as derivatives, and records browser network
errors and image-error samples separately from unsuccessful file responses.
Missing fixture files remain a benchmark failure; image request errors are an
observed outcome rather than grounds for silently discarding a demanding case.
The standalone process also records the original filesystem error codes that
the production protocol translates into retryable 404 responses. After file
reads drain, sampled failed paths are checked to distinguish existing files
that could not be served under load from incorrectly prepared fixtures.

## Run 2 result

- `OverviewMosaic` stores the rendered row range rather than updating state on
  every pixel movement. Scroll reporting still runs through RAF, including
  movements within the same range, to keep Explorer's zoom anchor current.
- Rows receive only their own slice of item data. A bounded shallow comparison
  skips unchanged rows without retaining whole old viewport arrays per row.
- Tiles receive the shared selection callback rather than a new callback from
  their row on every render. Changed item data still updates the relevant tile;
  external-store thumbnail updates retain their independent subscriptions.
- Explorer supplies a memoized mosaic selection callback. Real callback changes
  are compared and propagated rather than ignored by memoization.
- Controlled positions update the rendered range immediately. Geometry changes
  recalculate it from the actual scroll element, including browser clamping,
  without reapplying an old controlled position after user scrolling.

Four focused regressions cover tiny movements without thumbnail renders or
range fetches, entering rows and preserved overlapping images in both scroll
directions, changed item data/latest click callbacks, and controlled positions
through width/zoom changes. Existing layout and thumbnail-update tests remain.

Verification: 46 tests passed across OverviewMosaic, ExplorerView, and Thumbnails
(about three seconds of Jest runtime); one renderer production build passed
with existing warnings; `git diff --check` passed. The first targeted invocation
exposed two test-fixture assumptions (CRA resetting mock implementations and
debounced scale timing); these were corrected before the final passing run.
No Electron benchmark or native/backend suite was run in Run 2. No measured
desktop frame-rate gain is claimed; compare the saved baseline in Run 5.

## Run 3 result

- The shared visual-asset handler admits 32 active reads and at most 16,384
  queued requests, covering both thumbnails and face crops. FIFO admission
  prevents newly arriving requests jumping ahead of queued work. Cancelled
  queued requests are removed when the supplied Request exposes an abort
  signal, and active reads receive that signal. Errors release capacity.
- At the queue limit, the handler returns a non-cacheable 503 with
  `Retry-After: 1`. Cancellation returns a non-cacheable 499. Missing files
  still return retryable/non-cacheable 404s; successful revisioned thumbnails
  retain immutable caching. Path validation and packaged path resolution
  are unchanged. The limits are initial tuning values, not measured optima.
- The new `thumbnail-readiness` IPC uses normal database-maintenance admission
  and the existing `getReadiness` query, capped at 128 IDs with path/size/mtime
  identity checks. It does not add generation priorities or a whole-library
  join. The existing generic preload `invoke` bridge needs no API expansion.
- Overview hooks keep mounted interest and request one 128-ID snapshot at a
  time, yielding between requests. Remaining mounted IDs are scanned for the
  next batch rather than dropped at the old 512-ID generation-priority bound.
  Unmounted interest is removed; obsolete snapshots cannot replace current
  publications or a remounted tile's state, even while App keeps IPC connected.
- Unknown overview sources wait for the first bounded lookup, then use the
  revisioned URL directly. Legacy files without a job/revision, or a failed
  lookup, retain the previous unversioned fallback/repair path. Missing or
  incomplete derivatives still use the existing generation-priority flow.
- `ThumbnailImage` gets overview/base URLs from one external-store subscription.
  Its fallback behavior and live revision changes remain. After both sources
  fail, it retries unchanged URLs at most twice (1s and 2s), without cache
  busting; revision changes can recover normally after that budget is spent.
- The benchmark fixture now implements the read-only IPC and counts readiness
  calls/IDs separately from generation priorities, ready for Run 5. No benchmark
  was executed in this run; the Run 1 JSON and tables are unchanged.

Focused verification: the combined OverviewMosaic/ExplorerView/Thumbnails run
passed 51 tests; two subsequent lifecycle-race checks brought the thumbnail
suite to 17 passing tests (53 distinct renderer checks covered overall).
Three protocol tests passed, including a 60-request bounded burst, queue
overflow, cancellation, FIFO face-crop sharing, recovery, and cache/validation
behavior. One Electron-Node readiness contract test passed against a temporary
database; 35 unrelated service tests were intentionally skipped. It verifies
the actual IPC registration, 128-ID bound, and stale path/size/mtime rejection.

Initial backend test invocations hit sandbox `spawn EPERM`; the focused checks
passed after authorized execution outside the sandbox. No native dependency
was rebuilt. Renderer build and syntax/diff checks passed with existing build
warnings. Broader service/indexing suites, packaged-app smoke tests and the
Electron benchmark matrix were deferred. There are no new worker/helper or
asset-resolution paths requiring packaging changes in this run.

Extreme saturation can still produce a retryable busy response, and retries
are intentionally finite. Verify the default limits, cancellation support in
the actual Electron protocol, pending-queue behavior, and foreground fairness
when adding prefetch in Run 4 and doing the final visible-app checks in Run 5.

## Run 4 result

- The DOM still mounts the viewport plus three overscan rows on either side.
  A separate prefetch window extends beyond the rendered rows in the scroll
  direction, targeting up to one viewport or 500px, capped at 512 items. The
  item cap limits the effective pixel distance in dense Wide/Full layouts.
  Upward targets are ordered nearest-first. Direction changes and jumps
  replace queued targets; leaving targets release their readiness interest.
- The standalone preload manager uses at most eight current detached images,
  all at low browser fetch priority. It requests only ready, versioned `_64`
  URLs and never adds generation priorities for missing or incomplete files.
  Successful loads attempt `decode()` before releasing a slot; a rejected
  decode hint does not discard an otherwise successful cached network load.
- An LRU retains at most 512 completed Image objects, in addition to at most
  eight current preload jobs. It helps revisits without retaining a history
  proportional to library size. At 64x64 RGBA, 512 full decoded images have
  about 8 MiB of raw pixel payload, excluding browser/cache overhead. This is
  a capacity estimate, not a measured native/GPU memory bound.
- Obsolete active images have their handlers removed and `src` cleared.
  Late network/decode completions cannot cache an old target or revision,
  consume a new job's slot, or restart disposed work. Already-started browser
  decoding/cancellation may finish asynchronously; the manager cannot impose
  a hard limit on Chromium's internal decoding or total browser cache memory.
  Failed prefetch URLs are suppressed for the retained target/revision; visible
  tiles retain ownership of retry, fallback and generation repair.
- Readiness batches now choose visible rows first, then mounted overscan,
  then detached prefetch interest. Existing in-flight IPC is not interrupted;
  its size remains 128 IDs. Prefetch interests also pin their small readiness
  window against eviction while wanted. No full-library polling was added.
- Mounted mosaic images default to eager loading, with high fetch priority for
  visible rows and low priority for overscan. Native browser scheduling hints
  complement readiness ordering; they do not preempt active backend reads or
  reserve protocol slots. The optional `imageLoading` component prop and
  benchmark `--loading` flag allow the same workload with lazy DOM images.
  This is a provisional choice pending Run 5's comparison, not a new setting.
- Visible-row priority tracks row boundaries independently of the overscan
  bounds. Tiny movements within those boundaries still skip mosaic rendering;
  a direction reversal can update prefetch work even within one row. Existing
  row/tile memoization, selection and scroll-anchor reporting remain intact.

Verification: 59 tests passed in the focused preloader, OverviewMosaic,
Thumbnails and ExplorerView suites (about three seconds of Jest runtime).
Coverage includes the 512-interest/eight-image limits, decode completion,
FIFO queue replacement on reversal, stale completion guards, LRU revisits and
revision changes, missing/failed prefetch behavior, ordered readiness, actual
forward/backward prefetch ranges, and the eager/lazy component option.
Renderer production build passed with existing warnings; runner syntax and
`git diff --check` passed. No backend/native services or packaged helper paths
changed, so their suites/smokes were not repeated. The Electron benchmark,
eager/lazy timing comparison, visible-app scroll feel and native memory
measurement remain deferred to Run 5. No measured smoothness gain is claimed.

## Run 5 results

Run 5 made diagnostic/verification changes only; no further production tuning
was justified by the focused comparisons. All previous implementation changes
remain, with the defaults listed at the top. One ten-case run and one two-case
read-limit experiment completed. No full matrix repetition was performed.

Local generated reports (ignored, not committed):

- [Final matrix and focused cases](.overview-mosaic-baseline/baseline-1797629714566.json).
- [64-read experiment](.overview-mosaic-baseline/baseline-1797630024030.json).
- [Original three-repeat baseline](.overview-mosaic-baseline/baseline-1797622004768.json).

The machine/runtime and 16.7ms idle calibration match Run 1. The six cases
below use the same seven scripted phases. Baseline values are medians of
three original repeats; final values are one current pass. Extra return-cycle
requests are excluded from this table. Counts include revisits, cancellation,
and speculative loads and do not represent unique files. The number of RAF
scroll steps can differ because faster rendering supplies more frames.

| Case | Handler requests, baseline -> final | Reduction | Fast-scroll p95 RAF gap, baseline -> final (ms) | Return p95 RAF gap, baseline -> final (ms) |
| --- | ---: | ---: | ---: | ---: |
| Mobile 10% | 18,028 -> 12,592 | 30% | 116.7 -> 33.4 | 133.4 -> 33.5 |
| Mobile 30% | 3,984 -> 2,236 | 44% | 33.2 -> 16.7 | 16.7 -> 16.8 |
| Wide 10% | 42,623 -> 16,812 | 61% | 433.3 -> 33.4 | 516.7 -> 83.3 |
| Wide 30% | 12,818 -> 8,421 | 34% | 66.7 -> 16.8 | 66.7 -> 16.7 |
| Full 10% | 55,469 -> 18,482 | 67% | 666.6 -> 33.4 | 733.4 -> 166.7 |
| Full 30% | 15,864 -> 10,944 | 31% | 116.6 -> 33.4 | 99.9 -> 33.4 |

These are instrumented offscreen scheduling observations, not presented
desktop frame rates. Single-pass differences near one frame should not be
treated as significant. The strongest direct findings were:

- Every final case recorded zero tile renders during the eight one-pixel
  movements. Wide/10% was 42,160 and Full/10% was 56,544 in Run 1.
- Initial per-image subscriptions halved: e.g. Wide/10% 10,540 -> 5,270 and
  Full/10% 14,136 -> 7,068. There is still one subscription per image instance,
  not a guarantee of one subscriber per file across all views.
- All ten final-matrix cases had zero filesystem errors, zero unsuccessful
  protocol responses, and zero unversioned requests in the ready-file fixture.
  Instrumentation around the actual `fs.readFile` confirmed a peak of 32
  reads per case, rather than merely counting queued protocol promises.
  Legacy/untracked files and lookup failure still intentionally allow
  unversioned fallback; the fixture does not exercise that branch en masse.
- The 1299px Wide case mounted 5,146 tiles and the 1300px case 5,270,
  consistent with the 90%-width and 1200px rules; existing unit assertions
  verify the exact widths. The 20% intermediate zoom case also completed
  without file/protocol errors. All ended with zero unfinished visible images.
- The standard six cases also ended with zero unfinished visible images.
  Final settle polling first observed 95% loaded at roughly 0ms for Mobile/30%
  and Wide/30%, 315ms for Full/30%, 630ms for Mobile/10%, 1,846ms for Wide/10%,
  and 2,892ms for Full/10%. These observations start at the settling phase,
  not at the first user scroll, and do not measure pixel paint time.

### Defaults selected from the focused comparisons

Wide/10% eager versus lazy used the same preload limits and cold session:
16,812 versus 17,113 requests, fast p95 33.4 versus 33.5ms, return p95 83.3ms
for both, and settle95 1,846 versus 2,076ms. Other phases were mixed; there was
no clear overall benefit from returning to lazy loading. Eager remains the
default, without claiming that the small single-pass difference is definitive.

The remaining read-queue delays justified one 64-read comparison on the two
dense cases. Both completed without filesystem errors and their observed peak
was 64 reads. Wide/10% cold-entry unfinished images rose from 46.13% to 54.58%,
read-response p95 was 1,130 versus 1,252ms, and settle95 was essentially the
same (1,846 versus 1,834ms). Full/10% entry completion improved somewhat but
did not register 95% within the final settle polling window. Frame-time
results were mixed. This did not establish a consistent loading benefit, so
the production 32-read limit was retained. No further parameter sweep ran.

### Memory and remaining performance limits

The harness now samples Electron process memory (MemoryInfo values are in KiB),
separately from JS heap. Four short extra Wide/10% return cycles sampled
renderer private memory at 423, 424, 443, and 436 MiB. The largest sampled
renderer private memory among the standard cases was about 564 MiB in Full/10%.
These are process-level samples, not incremental prefetch cost, guaranteed
memory caps, or GPU VRAM measurements. Run 1 lacks equivalent native-memory
samples. Four cycles do not establish long-session stability or rule out leaks.

Not every loading measure improved. In the first steady Wide/Full 10% phase,
p95 RAF gaps remained about 433/467ms (baseline 400/467ms), and unfinished-image
samples remained high or increased. Fast-scroll phases could still sample
100% unfinished images despite much lower render work. Those samples conflate
not-yet-ready metadata, image loads and possible source replacement and must
not be described as screenshot-based blank-pixel percentages. This run does
not identify the exact cause of the remaining Chromium scheduling/paint pauses.
Further work would need a targeted visible-app trace of those cold paths,
rather than assuming small JPEG byte size guarantees cheap display.

The standalone Full/10% fixture still reports a horizontal scrollbar because
its supplied width does not subtract native scrollbar width. This was present
in the original baseline. The production-app check uses actual Explorer
measurement/application styles and confirms Full fits without that overflow;
the benchmark geometry was preserved for comparability.

Cancellation tests cover queued abort signals and stale completion guards.
They do not prove Chromium cancels all already-started reads/decodes after an
image loses interest. Actual user-perceived smoothness, long-session memory,
and whole-library startup/active-generation throughput remain unmeasured.

### End-to-end and final verification

- 70 tests passed across the five focused renderer suites: mosaic preloader,
  OverviewMosaic, ExplorerView, Thumbnails, and SettingsView.
- Three protocol tests and the single Electron-Node readiness contract test
  passed. The other 35 service tests were intentionally skipped by the name
  filter; full indexing/decoder suites were not repeated.
- The extended production-main/built-renderer smoke passed using two temporary
  JPEG/HEIF originals. It verified persisted Mobile/Wide/Full layouts under
  Cosmic/Midnight/Glacier, rapid Ctrl-wheel zoom to mosaic, native window
  resize, no real-Explorer horizontal overflow, click selection, live repair
  after removing a synthetic overview derivative, pause/resume, disconnected
  original-media cache use, and cleanup. No user's media/database was accessed.
- The first extended smoke attempt incorrectly required every thumbnail's
  width to be 64px; portrait thumbnails correctly have a 64px longest edge.
  That fixture assertion was corrected, and the final check passed. The fresh
  optional-resource fixture logs handled missing `locations` table messages
  on preview and reader/checkpoint shutdown warnings. Those subsystems were
  not altered; no uncaught renderer/preload errors were recorded.
- The smoke runs with hidden/offscreen windows, so it checks real integration
  and image completion rather than human-perceived scrolling/painting. It
  uses packaged configuration with source modules and the production renderer;
  it is not an installer or actual app.asar packaging validation.
- `npm run build` passed with existing lint/dependency-data warnings. Its
  production bundle remains `main.0d5db934.js`, unchanged since Run 4.
  Script syntax checks and `git diff --check` passed. No packaging/worker-path
  changes or native rebuilds were made. Full packaging smoke was not needed.

The five authorized runs are complete. Remaining observations above are
limitations/future investigation, not additional unapproved implementation work.

## Run 1 verification

- Renderer suites for OverviewMosaic, ExplorerView, SettingsView, and Thumbnails:
  53 tests passed before benchmark collection.
- `npm run build`: passed with existing lint and dependency-data warnings.
- Backend indexing/thumbnail suites and packaged-app smoke checks were not run:
  this run changes no production service, IPC contract, or bundled helper path.
- Visible-app scrolling/painting, original-media generation throughput,
  whole-library overview-query timing, and native/GPU memory remain unmeasured.
- Benchmark completion, fixture file responses, idle calibration,
  instrumentation, and subscription cleanup are checked by the harness.
  Browser/image request errors are reported. Final matrix: 18/18 cases
  completed; filesystem request failures are quantified above rather than
  misreported as a successful no-error serving test.
- `node --check` on the runner and instrumentation, and `git diff --check`:
  passed. The measured production file hashes were unchanged by Run 1.
