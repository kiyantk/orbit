# ThumbnailService implementation plan
## 11 December 2026

Status: steps A-D implemented. ThumbnailService owns automatic image/video/RAW/HEIC generation; file indexing commits durable jobs without waiting for decoding. Settings, live readiness updates and tool retirement are complete. Automated tests, the production renderer build, Windows ASAR/application smoke tests and NSIS installer creation passed. Remaining manual verification gaps are recorded below.

## Objective

Move thumbnail generation for all supported media out of file indexing into an automatic background service. Show **Thumbnails** first in **Settings -> Media**, above Smart Search, Places, Text Recognition and Facial Recognition.

File indexing should discover files, extract metadata and commit file records without waiting for image/video decoding. Thumbnails should appear progressively, including during indexing when database coordination permits. Preserve the existing protections against `database is locked` errors.

Implement everything in one run, or complete the named steps A-D in order. Each step includes its own validation; critical concurrency tests must pass before enabling concurrent processing.

Example instructions for a later implementation session:

- `Implement the full THUMBNAIL_SERVICE_PLAN.md plan.`
- `Implement step A of THUMBNAIL_SERVICE_PLAN.md.`
- `Implement steps B and C of THUMBNAIL_SERVICE_PLAN.md.`

After each step, update the checklist and implementation notes at the end of this file with changes, checks and any remaining limitations.

## Decisions already made

- A dedicated `ThumbnailService` owns regular image, video, RAW and HEIC/HEIF thumbnail generation, including the smaller overview previews.
- The service is built in, enabled by default and needs no model/resource download. Provide Pause/Resume and Retry Failed controls, with a persistent user pause setting. Pause stops cache backfill/verification and new decoder dispatch; already-decoded results may still publish safely.
- Preserve existing valid thumbnails. Automatically backfill missing thumbnails and missing overview previews for already-indexed media.
- HEIC fallback order: **suitable embedded thumbnail using WASM -> existing working Python environment -> full WASM decode and resize**.
- Python is optional acceleration. The app must work without Python or its packages. No automatic Python/pip installation, additional user download or manual script workflow.
- Do not add the tested native Node addon or use Windows thumbnail providers for this implementation.
- Continue pausing the four existing services during file indexing, including waiting for their current writers to drain. Keep their existing user pause state intact.
- Thumbnail generation may run alongside file indexing only through the coordination design below. Correctness takes precedence over simultaneous processing.
- Remove the **Generate HEIC Thumbnails** tool and its obsolete UI/IPC/script workflow.
- Keep **Verify Thumbnails** as a repair action that queues work through the service. Adapt thumbnail cleanup to the new ownership and output files.
- Full-size image previews, face avatars and the other services' image preparation are separate consumers. This change does not replace them with 200px thumbnails or require them to wait for the thumbnail backlog.

## Investigation findings to preserve before cleanup

Measurements used the existing Electron 34.5.8 runtime, `heic-decode` 2.1.0, `libheif-js` 1.19.8, Sharp 0.34.4, Python 3.11.9, Pillow 11.3.0 and `pillow-heif` 1.1.0 on a Ryzen 7 7700X.

Warm serial medians include source-file reading, decoding, resizing and JPEG-buffer generation, excluding process/module startup and final disk writing. These three samples establish feasibility, not whole-library coverage or throughput.

| Sample | Full-image dimensions | Embedded dimensions | Full WASM | Embedded WASM | Python | Native addon |
| --- | --- | --- | --- | --- | --- | --- |
| IMG_5802.HEIC | 4284x5712 | 312x416 | 1240 ms | 14.7 ms | 311 ms | 820 ms |
| IMG_1034.HEIC | 3024x4032 | 240x320 | 627 ms | 7.3 ms | 148 ms | 389 ms |
| IMG_1039.HEIC | 3024x4032 | 240x320 | 530 ms | 7.2 ms | 156 ms | 422 ms |

All outputs were 150x200 JPEGs within a 200x200 box. The two selfies have EXIF orientation 5. Embedded WASM, full WASM, Python and the native addon agreed on orientation and mirroring. Windows thumbnail output was vertically flipped for both selfies, established visually and by pixel comparison; a 180-degree rotation alone was not the matching correction.

The fast WASM route decodes only the embedded image. Switching the existing full decoder to WASM would not help: `heic-decode` already loads `libheif-js/wasm-bundle`.

The benchmark's faster embedded path called `heif_js_decode_image2` directly. Its JPEG output was byte-for-byte identical to the wrapper's `HeifImage.display()` output; avoiding the wrapper's timer/callback reduced scheduling overhead.

The native addon tested was `heif2jpeg` 0.1.7. It first encodes a full-resolution JPEG, which then has to be decoded/resized/re-encoded for a thumbnail. Its results do not establish that native decoding generally is slow.

Embedded thumbnails are optional. Inspect every file, including iPhone HEICs, and handle missing, undersized, incompatible or corrupt previews.

### WASM adapter implementation reference

Implementation update from step B: `thumbnail-heic.js` now uses exported raw C functions and explicit WASM32 allocations, without Embind wrappers or private `$$.ptr` access. The historical benchmark recipe below remains as investigation context; use the implemented adapter for subsequent work.

Preserve these details here because step A removes `heic-benchmark.local/benchmark.cjs`:

1. Load `libheif-js/wasm-bundle` once per persistent decoder worker and await `libheif.ready`.
2. Parse using `new libheif.HeifDecoder().decode(inputBuffer)`. Select the primary image, rather than assuming the first image is primary.
3. In the tested version, `image.handle.$$.ptr` exposes the pointer accepted by `_heif_image_handle_is_primary_image` and `_heif_image_handle_get_number_of_thumbnails`. This is an internal Embind detail: isolate it in one compatibility adapter, validate it and fail over safely if unavailable. Prefer a supported/raw-C handle bridge if practical.
4. Allocate an ID buffer using `_malloc(count * 4)` and fill it with `_heif_image_handle_get_list_of_thumbnail_IDs(primaryPointer, idsPointer, count)`. Read actual IDs from the current `HEAPU32`; do not retain heap views across operations that may grow WASM memory.
5. Obtain each candidate handle using `heif_js_context_get_image_handle(decoder.decoder, thumbnailId)`. Wrap it in `new libheif.HeifImage(handle)` to inspect dimensions. The benchmark selected the first preview; production must choose a suitable candidate from all available previews.
6. Decode the chosen handle through `heif_js_decode_image2(handle, heif_colorspace.heif_colorspace_RGB, heif_chroma.heif_chroma_interleaved_RGBA)`.
7. Check the returned error and locate the `heif_channel_interleaved` channel. Validate channel dimensions and stride. Copy each row into an owned RGBA buffer, excluding stride padding, before releasing the decoded image.
8. Pass the owned pixels to Sharp using the raw width, height and four channels. Resize inside 200x200 without enlargement and encode JPEG at quality 80. Generate the 64px overview image from the base thumbnail, not by decoding the source again.
9. In `finally` blocks release the decoded image with `heif_image_release`, free the candidate/primary image handles, `_free` the ID buffer and release the decoder context with `heif_context_free`. Do not reuse a released context or double-release handles. Avoid `HeifImage.is_primary()` in this tested version: that wrapper threw a ReferenceError during investigation.

Use the decoder's applied HEIF transformations consistently. Do not blindly apply original EXIF orientation again to already-oriented RGBA pixels. Validate portrait/landscape, mirroring, crop and primary/thumbnail compatibility; matching aspect ratios alone do not prove compatibility. If a preview cannot safely represent the primary image, use the next fallback.

Add an explicit, pinned `libheif-js` dependency compatible with this adapter instead of relying on an incidental transitive version. Keep low-level calls confined to the decoder module.

## Existing code map

- `main.js`: `generateThumbnail`, `indexFilesRecursively`, `insertBatch`, `dbWriteLimit`, database initialization, service startup/shutdown, thumbnail tools, the `orbit://` protocol and media removal/reset paths.
- `background-indexing.js`: `BackgroundIndexingCoordinator` and the existing suspend/drain barrier.
- `worker-indexing-control.js`: acknowledgement only after each background writer drains.
- `embedding-service.js`, `location-service.js`, `ocr-service.js`, `facial-recognition-service.js`: service lifecycle/status patterns. Their workers use separate SQLite connections.
- `src/components/SettingsView.js`: Media panels, pause controls and Tools entries.
- `src/components/HeicPopup.js`: obsolete manual HEIC workflow.
- `src/components/ExplorerView.js`, `OverviewMosaic.js`, preview and other media views: thumbnail rendering and readiness updates.
- `preload.js`: IPC exposure/event subscriptions, as applicable.
- `package.json`: direct decoder dependency and packaged helper paths.
- `scripts/background-indexing.test.cjs`: existing real-SQLite coordination tests using Electron's Node runtime and zero-timeout connections.

Preserve the current cache naming and protocol contract unless a specific correctness requirement necessitates a compatible extension:

- `<dataDir>/thumbnails/<fileId>_thumb.jpg`
- `<dataDir>/thumbnails/<fileId>_thumb_64.jpg`
- `orbit://thumbs/...`

`files.id` is the cache identity; chronological `media_id` is not. Verify Media IDs currently changes `media_id`, not the primary file ID.

## Architecture and database correctness

### Separate decoding from database ownership

- `ThumbnailService` is a main-process coordinator with a small persistent decoder-worker pool. Decoder workers and the optional Python process receive explicit jobs and produce uniquely named temporary output files/results. They do not open or write the library database.
- Use the main process's existing SQLite connection for selecting jobs, recording job state and committing thumbnail results. Keep queries paged and transactions short.
- Route all new thumbnail database writes through the same serialization mechanism used for file-indexing transactions. A `pLimit(1)` in one process does not serialize the existing four workers' independent database connections.
- Never hold a SQLite transaction while decoding, invoking Python/FFmpeg, accessing unavailable drives, awaiting worker completion or awaiting another service's suspension acknowledgement.

### Coordinate with the four existing writers

During file indexing, the existing coordinator must still suspend and drain all four services before file writes begin. Thumbnail workers can decode files from batches that have already committed. Their result transactions run between file-indexing transactions on the main connection; thumbnail decoding must not be awaited by `insertBatch` or keep an indexing transaction open.

Outside file indexing, thumbnail state/result writes must also be coordinated with the four background writers. Extend/reuse the existing suspend/drain barrier around bounded write batches so those writers finish before the main process commits and resume afterwards. Reuse an existing file-indexing suspension when one is already active. Ensure barrier ownership is counted correctly for overlapping requests, restarts and exceptions.

Do not suspend/resume all four services for every thumbnail. Coalesce queue transitions and results into bounded batches, allow only one flush operation at a time, and avoid starving either thumbnails or the other services. Acquire the writer barrier before entering the write queue; never wait for the barrier while holding a transaction.

Lease a bounded batch of jobs in one coordinated state transition, then dispatch from that batch in memory with limited concurrency. This avoids needing another writer barrier for every individual file claim. Bound both leased work and unpublished results so a blocked flush cannot grow memory or temporary-file usage indefinitely.

Distinguish a brief thumbnail-write coordination barrier from a full file-indexing run. Preserve accurate status labels and avoid repeatedly displaying "Paused while indexing files" when no file scan is happening. Keep user pause state separate from automatic coordination.

If the existing coordinator cannot safely support these cases without a larger refactor, allow decoding to continue and defer publishing results until a coordinated write opportunity. Keep the durable jobs pending. Do not introduce uncoordinated worker writes merely to achieve concurrent thumbnails.

Unexpected SQLite busy/locked errors require bounded asynchronous retry with results retained and progress unchanged until commit. Increasing `busy_timeout`, blocking retry loops, swallowing errors or marking failed writes as complete are not correctness solutions. A schema/journal-mode change is not a substitute for writer coordination.

### Durable jobs, publication and recovery

Use a persistent job/state table or an equivalent explicit schema. `thumbnail_path IS NULL` alone cannot distinguish pending, unavailable, failed, unsupported or overview-only work. Store enough information for:

- Unique file identity, source path/size/mtime snapshot, pipeline version and job generation/token.
- Pending, processing, ready, deferred/unavailable, failed and unsupported states, with base/overview readiness tracked independently where useful.
- Attempts, retry timing and useful error information. Unsupported formats are terminal for the current pipeline version; disconnected sources are deferred rather than permanent failures.
- Requeuing interrupted processing after a crash/restart and keeping user pause state across restarts.

Create or ensure jobs as part of the same serialized transaction that commits new file records. Wake the service after commit, without waiting for decoding. A crash between indexing and notification must not lose work. Startup backfill covers pre-existing libraries using bounded queries and incremental cache checks, without loading millions of jobs into memory.

Workers write only job-specific temporary files. The main coordinator validates the job token, current file row and source revision before publishing to stable cache names. Late results from removed files, reset libraries, changed sources or superseded jobs must not overwrite current thumbnails or resurrect deleted rows. Cancel/invalidate jobs during applicable removal/reset operations.

Publish completed files before marking their database state ready. Filesystem renames and SQLite transactions are not one atomic transaction: startup reconciliation must repair interrupted publication and stale processing state. Keep valid previous outputs until replacements are ready, and clean abandoned temporary files only after establishing they are not owned by an active job.

If only the 64px derivative fails or is missing, regenerate it from the valid base image. A temporary drive outage must not invalidate an already-cached thumbnail. Use per-source backoff so millions of inaccessible files do not cause repeated failed reads.

### Scheduling and live browsing

- Start conservatively with one or two decoder workers, cap costly full HEIC/Python/video conversions and keep the main event loop responsive. Reuse decoder instances/processes to amortize initialization.
- Prioritize visible/recently requested files; use a fair background queue so the rest of the library still progresses. Slow fallbacks should not monopolize all thumbnail capacity.
- Treat renderer prioritization requests as validated file IDs, not arbitrary conversion commands or unchecked paths.
- Emit batched readiness notifications after publication and commit. Patch affected renderer records and invalidate relevant cached results so Explorer, overview, previews and other thumbnail consumers update without reindexing or restarting.
- Retry image elements that previously failed while the thumbnail was pending. Handle negative protocol/image caching and already-set image-error state; changing `thumbnail_path` alone may not retry the same URL.
- Keep the four feature services independent of thumbnail backlog completion.

## HEIC and Python behaviour

Normal image, video and RAW paths should preserve the current supported extension sets, sizing, orientation behaviour and thumbnail selection. Include both `.heic` and `.heif`, case-insensitively. Do not expand format support accidentally while extracting the existing code.

For HEIC/HEIF:

1. Attempt a sufficiently large, compatible embedded thumbnail through the WASM adapter.
2. If unavailable/unsuitable/failed, use Python only when a validated local environment is available.
3. Otherwise, or if Python conversion fails, decode the full primary image through WASM and resize.
4. If all applicable paths fail, record the failure and continue the queue. Do not retry the same broken file continuously.

The Python accelerator must:

- Discover already-installed interpreters and validate that the same interpreter imports Pillow and `pillow_heif`. Python alone is insufficient.
- Run discovery asynchronously and cache its outcome, with a controlled re-probe on restart or explicit retry. The core service must not wait indefinitely for discovery.
- Avoid Windows Store placeholder executables and launcher behaviour that opens installation UI or downloads a runtime. Use a validated absolute interpreter path for conversions.
- Run an app-owned helper script with argument arrays, no shell interpolation and a hidden console. Use bounded job sizes, deadlines and a persistent process/protocol. Paths with spaces and non-ASCII characters must work.
- Return structured successes/errors and write job-specific outputs directly into the managed staging area. A crash, timeout or malformed response must fall back without losing the job.
- Account for package-version differences in orientation, embedded-preview support and conversion behaviour. Python is optional acceleration, never a requirement for correctness.
- Package the helper script outside `app.asar`, for example through a precise `asarUnpack` entry, and resolve its development/installed paths correctly. An external Python interpreter cannot read a script inside the ASAR virtual filesystem.
- Require no terminal commands, script export, manual copying or Apply step from users.

## Settings and tools

Add the **Thumbnails** panel first under Settings -> Media, using the existing panels' visual language:

- Generating/Ready/Paused/error or source-waiting status and a progress indicator.
- Ready/remaining counts, plus failed, unsupported and unavailable counts when relevant. Count eligible media, not every indexed file. As indexing discovers new files, the denominator may grow.
- Pause/Resume in the panel, with **Retry failed thumbnails** in Tools. Match the other service panels: purple progress at every percentage, gray normal status text, `Indexing in background… N%` while working and `ready / total images` counts.
- No explanatory copy in the panel, dependency/model download button or Python setup flow.

Remove the Generate HEIC Thumbnails tool, `HeicPopup`, unused state/imports, generated Python-script template and its obsolete IPC handlers: `fetch-heic-missing-thumbnails`, `generate-heic-script`, `apply-heic-thumbnails`, `cleanup-heic-temp`. Check for all call sites before removing each handler.

Verify Thumbnails should verify/queue repair work through the service, rather than launch a competing conversion loop. Route `fix-thumbnails`, `generate-derived-thumbnails` and any other active thumbnail entry points through the same owner, or remove obsolete handlers once callers migrate.

Cleanup Thumbnails currently recognizes only `<id>_thumb.jpg`; it must also retain valid `<id>_thumb_64.jpg` files. Coordinate cleanup with publication and active temporary files. User-data caches are not the investigation folder named in step A.

## Implementation steps

### Step A - Remove investigation artifacts

1. Treat the findings/API reference above as the durable record. The user has separately copied the benchmark folder for possible future reference.
2. Resolve and verify these exact targets are inside the repository root, then remove only:
   - `IMG_1034.HEIC`
   - `IMG_1039.HEIC`
   - `IMG_5802.HEIC`
   - `heic-benchmark.local/`, recursively, including its isolated native-addon installation and generated outputs.
3. Use native PowerShell literal-path operations and verified absolute targets for recursive removal. Preserve the user's external copy and actual application data.
4. Check `git status` and confirm no production dependencies or unrelated files changed. This step changes no application behaviour.

### Step B - Build the shared thumbnail engine

1. Extract the existing supported image/video/RAW generation into a reusable, worker-safe module. Preserve output compatibility and make errors/results structured.
2. Add the pinned WASM adapter and the three-stage HEIC flow, including proper primary-image selection, orientation handling and resource cleanup.
3. Add optional Python detection, persistent helper lifecycle, timeouts and packaged script access. Keep the baseline fully functional without Python.
4. Generate base and 64px overview outputs through the engine, with unique temporary destinations suitable for later publication by the service.
5. Preserve existing indexing behaviour until step C switches ownership to the new service. Extracted handlers may delegate their existing formats to the shared engine, but do not activate new synchronous HEIC decoding on the main thread as an intermediate step. Avoid simultaneous legacy and service ownership of a file.
6. Validate supported formats and HEIC fallback ordering, missing/corrupt/undersized previews, primary selection, orientation/mirroring, Python absence/failure and memory/resource cleanup. Use small synthetic or redistributable fixtures; do not restore/commit the user's personal photos. Mock process discovery/protocol failure cases; optional real-Python tests may run only when available.

Checkpoint: the engine works independently, the old indexing flow still functions, and no new system dependency is required.

### Step C - Add ThumbnailService and safely switch file indexing

1. Add the service, decoder workers, persistent job schema/migration, lifecycle, pause state, retry/deferred policies and bounded scheduler.
2. Implement the main-process database ownership and writer barrier described above. Keep the four existing services' suspend/drain protections intact.
3. Add startup backfill/recovery and committed-batch wakeups. Change file indexing to commit file records and durable jobs without awaiting thumbnail generation. Remove its direct conversion loops and obsolete thumbnail-concurrency plumbing.
4. Validate result tokens/revisions and integrate removal/reset/shutdown handling. Publish outputs and update DB state in recoverable order; expose status and readiness/priority IPC.
5. Add real-SQLite coordination tests before enabling work during scans. Extend the existing zero-timeout tests rather than weakening them. Cover active/background writers, in-flight work, overlapping indexing requests, services registered/restarted during a scan, exceptions and user pauses.
6. Prove that thumbnails can decode while scanning, that publication/state writes wait for safe ownership, and that busy/locked writes retain pending results without falsely advancing progress.
7. Test restart recovery, deletion/reset during decoding, source changes, interrupted publication, unavailable sources, retries and overview-only repairs. Assert every eligible committed file has either valid outputs or an explicit recoverable/terminal job state.

Checkpoint: indexing no longer generates thumbnails inline; the service replaces that work automatically without introducing uncoordinated SQLite writers. Backend controls/status are ready for step D.

### Step D - Finish Settings, live updates, tool retirement and acceptance checks

1. Add the first Media panel and controls, progress events and live updates for all affected thumbnail consumers. Implement visible-file prioritization with bounded IPC traffic.
2. Replace Verify Thumbnails with queued repair, fix cleanup's overview/temp handling, and remove the manual HEIC workflow and unused code.
3. Verify existing-library migration preserves valid thumbnails and queues only required work. Check a fresh library and a large queued backlog without unbounded memory or synchronous whole-library filesystem work.
4. Run existing indexing coordination tests and relevant React tests; add focused service-panel/readiness tests. Run a production renderer build. Avoid unrelated formatting/refactors.
5. Smoke-test packaged Windows paths: worker modules, FFmpeg, pinned WASM dependency and external helper-script location. Test with Python absent and, if available, with a working environment. If an installer build cannot run with available tooling, explicitly record that verification gap.
6. Exercise real file indexing with thumbnail work pending/in flight, all four feature services enabled, source disconnection/reconnection, Pause/Resume, Retry Failed, removal/reset and application restart. Check logs and database state for locks, dropped results or stale references.
7. Confirm no sample/benchmark artifacts or temporary native-addon dependency are included in source or packaged output.

Checkpoint: complete user-facing feature, automatic HEIC generation and repair, no manual tool, and documented validation of concurrency and packaging.

## Acceptance criteria

- File indexing finishes without waiting for thumbnail decoding and never reports a failed thumbnail as a failed file insert.
- New files and their thumbnail work survive interruption between a database commit and service notification.
- Thumbnails progressively appear during a long scan when coordinated writes permit, without stale image-error placeholders requiring a restart.
- Existing four services retain their indexing pause protection and user pause preferences; thumbnail commits do not bypass their writer coordination.
- Controlled concurrency tests pass with SQLite timeout zero and no unexpected lock errors. Unexpected busy writes are retried without losing results or claiming completion.
- All supported formats generate compatible base/overview thumbnails. HEIC primary selection, orientation and mirroring are covered by regression fixtures, and embedded previews are not assumed universal.
- Python presence changes acceleration only; absent/broken Python requires no user action and reaches the WASM fallback.
- Existing cache files are preserved; cleanup retains legitimate overview files and active job outputs. Late results cannot attach to deleted or superseded files.
- Settings shows Thumbnails first, with useful progress and persistent Pause/Resume; unsupported/unavailable files do not create an endless busy loop.
- The manual HEIC tool and temporary investigation artifacts are gone. No additional executable, runtime download or terminal workflow is required of users.

## Implementation record

- [x] Step A complete
- [x] Step B complete
- [x] Step C complete
- [x] Step D complete

### Step A implementation notes

- Removed the three root-level sample files: `IMG_1034.HEIC`, `IMG_1039.HEIC` and `IMG_5802.HEIC`.
- Removed `heic-benchmark.local/`, including generated outputs and its isolated native-addon installation. Benchmark findings and the WASM adapter reference remain documented above.
- Verified the resolved targets were direct children of the repository root and were not reparse points before removal. Confirmed all four targets are absent afterwards.
- Confirmed `git status` contains only this plan file and no tracked-file changes. Production dependencies, application code and application data were unchanged.
- No application tests were needed for this artifact-only cleanup. Steps B-D were not started as part of step A.

### Step B implementation notes

- Added `thumbnail-engine.js` as the database-free shared engine for existing image/video/RAW formats plus HEIC/HEIF. It returns structured results and unique job-specific staging paths, generates a 200px base and 64px overview, and supports overview-only repair from an existing cached base. Video sizing retains the legacy 200px width, so portrait video bases may exceed 200px in height.
- Successful generation returns `jobDirectory`, `basePath`, `overviewPath`, `method`, dimensions and fallback `attempts`. The service in step C owns stable publication and database updates. An overview failure preserves the valid base with `overviewPath: null` and `overviewError`; step C must queue derivative-only repair rather than mark both outputs ready or decode the source again.
- Added `thumbnail-heic.js` using the pinned `libheif-js` 1.19.8 C ABI. It selects the primary image, checks all thumbnail candidates, validates dimensions/crop/rotation/mirroring/profile associations, copies decoded pixels into owned memory and releases explicit allocations, images, handles and contexts on all paths. Distinct profile-property associations are conservatively rejected even if their profile bytes might be equivalent.
- HEIC fallback is implemented as embedded WASM -> validated optional Python -> full primary WASM. The new decoder bounds encoded inputs to 256 MiB and decoded images to 100 million pixels; a larger primary can still use a preview within the pixel budget. Missing or incompatible previews do not prevent full fallback.
- Added `thumbnail-python.js` and `thumbnail-python.py`: asynchronous, cached interpreter/package discovery; generic Store-placeholder avoidance; bounded discovery and job deadlines; hidden persistent JSON-lines process; response validation; crash/timeout/shutdown handling; Unicode paths; no installation commands. Discovery can be re-probed by recreating the engine/helper on restart or controlled retry.
- Real integration testing found that Pillow-HEIF 1.1.0 can reload multi-image frame dimensions during save. The helper loads and copies the primary frame before resizing, preserving correct orientation and making multi-image conversion work with that installed version.
- Added a precise `asarUnpack` entry for the Python script and helper path resolution for development/installed archive layouts. The script is bundled; a Python runtime is not. Full installer smoke testing remains in step D.
- `main.js` now delegates its existing generation through `createLegacyThumbnailGenerator`. It still awaits thumbnails in its original indexing flow and skips HEIC/HEIF, so new synchronous WASM decoding does not run on the main thread. The manual HEIC tool and derived-thumbnail tool remain until their planned migration/removal. Database schema, writer coordination and service registration were not changed.
- Added original synthetic HEIC fixtures (no personal images) and their generator/manifest. Coverage includes real HEIF rotation/mirroring with EXIF orientation 5, multiple/absent/undersized previews, a second primary image, crop/profile incompatibility, corrupted-preview fallback, resource release, optional Python failures, worker reuse and real FFmpeg conversion. RAW preview processing is tested with an injected JPEG preview; a real camera RAW smoke test remains for the final acceptance pass.
- Added `npm run test:thumbnails`, which runs explicit test paths in Electron's Node runtime. Normal runs need no Python packages; enable the real interpreter integration test with `ORBIT_TEST_REAL_PYTHON=1`. The optional real video test uses the same existing FFmpeg/ffprobe capabilities as the legacy video path.
- Validation: 40 thumbnail tests passed with `ORBIT_TEST_REAL_PYTHON=1`, including the installed Python/Pillow-HEIF environment and real FFmpeg video output; all 15 existing indexing/SQLite coordination tests passed. JavaScript/Python syntax checks, dependency deduplication and `git diff --check` passed.
- No frontend or installer build was required for this backend step. Packaged Windows smoke checks and live service/UI integration remain in steps C-D. The removed investigation folder and personal photos have not been restored.

### Step C implementation notes

- Added `thumbnail-service.js`, `thumbnail-schema.js`, `thumbnail-worker-pool.js` and `thumbnail-worker.js`. Two persistent decoder workers use the step B engine and never open SQLite. A default eight-job lease bounds queued, decoding and unpublished work together; at most one costly HEIC/video/RAW conversion runs at a time. Indexed candidate queries reserve regular-image work beyond a slow conversion backlog, split visible priorities with background work, and rotate available sources.
- Added durable job tokens, pipeline versions, file-row and actual source revisions, independent base/overview readiness, attempts, retry timing, useful errors and publication manifests. Unsupported formats are terminal for the current pipeline; decode failures stop after three attempts. Disconnected sources use persistent per-source exponential backoff (30 seconds to 30 minutes), rather than repeatedly reading every inaccessible file. Retry Failed resets failed/deferred work in bounded pages. User pause state persists in `thumbnail_settings` and stops new dispatches while allowing in-flight results to publish.
- File insertion and job creation now share the existing `dbWriteLimit` transaction. `insertBatch` only wakes the service after commit and no longer awaits decoding; the thumbnail limiter and inline conversion/result loops were removed. Changed the insert conflict behavior from REPLACE to IGNORE and resolved duplicate paths to their existing rows, so overlapping scans preserve `files.id`, valid thumbnails and existing jobs.
- Extended `BackgroundIndexingCoordinator` with a counted `withWriterBarrier` for brief write batches. All new service writes drain the four independent feature writers before entering `dbWriteLimit`; overlapping scans and thumbnail requests share ownership until the last holder exits. Late registrations are included in the drain, deferred starts/restarts remain deferred, and exceptions release ownership. The proxies distinguish an actual file scan from thumbnail coordination in their reported `suspended` status. User pause preferences and worker acknowledgement/drain behavior remain intact; no journal-mode or timeout relaxation was used.
- Backfill checks a bounded 64-file page at a time, validates existing JPEGs asynchronously and preserves valid cache bytes. Missing overview images are generated from the cached base, including while the source drive is absent. Transactional summary counters provide status without repeated whole-library COUNT queries. Startup requeues interrupted decoding, recovers durable publication manifests (including a base already renamed), and cleans abandoned staging only after checking job ownership.
- Publication revalidates the token, current file row and actual source size/mtime. A manifest commits before local renames, and ready state/notifications commit afterwards. Busy/locked errors receive bounded asynchronous retries with the barrier/queue released between attempts; results remain retained and progress does not advance until the ready commit. Source revision checks have bounded waits and a bounded set of outstanding probes. Existing outputs remain in place until their replacements are available.
- Added deletion/source-revision triggers to invalidate jobs, coordinated source/item removal with publication, and removed both base and overview files when media is removed. The existing Remove All flow uses source removal and therefore receives the same protection. A service reset also invalidates outstanding generations. Electron shutdown now waits for decoder/helper cleanup, with interrupted work left recoverable. Persistent workers disable Sharp's file cache to avoid retaining Windows handles to source files.
- Exposed backend IPC: `thumbnail-status`, `thumbnail-pause`, `thumbnail-resume`, `thumbnail-retry-failed` and validated/bounded `thumbnail-prioritize`, plus `thumbnail-status` and batched `thumbnails-ready` events. Readiness includes a generation revision for step D's image/cache invalidation. The generic preload IPC bridge already supports these channels.
- Routed `fix-thumbnails`, `generate-derived-thumbnails` (64px), `generate-thumbnails` and the transitional `apply-heic-thumbnails` handler through service repair. Cleanup was migrated now because the old implementation would delete the service's legitimate overview outputs; it uses paged directory iteration and serializes orphan checks with publication while preserving active staging. The old HEIC popup/script/export UI and remaining obsolete handlers are still present for their planned retirement in step D; they no longer update thumbnail database paths directly. The step B legacy adapter remains available only as a compatibility API/test, with no production indexing caller.
- Added 18 service/integration tests and extended the existing real-service SQLite suite by three tests. Coverage includes the actual indexing batch's atomicity/no-inline-decoding/duplicate identity behavior, decoding and publication during a scan, all four real background writers at SQLite timeout zero, overlapping ownership, late registration/restart, user pauses, exceptions, busy writes before and after renames, crash/restart recovery, deletion/reset during decoding, source changes, disconnection/reconnection, retries, overview-only and partial-output repair, bounded scheduling/priorities, slow-conversion capacity, cleanup, and real persistent worker deadlines/HEIF decoding.
- Validation: all 58 thumbnail tests passed with `ORBIT_TEST_REAL_PYTHON=1`, including the existing real Python/Pillow-HEIF and FFmpeg checks; all 18 indexing/SQLite coordination tests passed. JavaScript syntax checks and `git diff --check` passed. Test processes required execution outside the sandbox because sandboxed Electron child-process creation returned EPERM.
- Preserved the existing step A/B work and dependencies. No personal sample files, benchmark installation or native addon were restored. Step D remains: the first Settings Media panel, renderer subscriptions/prioritization/image-error retries, complete manual-tool retirement, renderer build/tests, packaged Windows/installer smoke checks, a real camera RAW check and full interactive acceptance testing with the four feature services. No renderer or installer build was run for this backend step.

### Step D implementation notes

- Added `ThumbnailStatus` as the first service panel under Settings -> Media, ahead of Smart Search, Places, Text Recognition and Facial Recognition. It shows generation/ready/pause/error/source-waiting status, a visible progress bar, eligible ready/remaining counts and relevant failed/unsupported/unavailable counts. Pause/Resume uses the existing persistent service setting; Retry Failed queues bounded backend retries. The explanation covers continued generation after file indexing and continued use of cached images during pauses. There is no model download or Python setup flow.
- Added a shared renderer readiness subscription and `ThumbnailImage`. The readiness cache retains at most 4,096 inactive records plus mounted subscriptions; it does not accumulate a library-sized job list. Mounted-file priority requests are deduplicated and sent in batches of at most 128 IDs every 200ms, with bounded pending/recent-request sets. The main process validates IDs and returns bounded readiness snapshots so a revisited view can recover an already-published thumbnail after its renderer cache entry was evicted.
- Readiness patches Explorer's loaded records and App's selected record, and updates Explorer, overview, preview thumbnails, Stats milestone images, Memories, Places, People fallbacks and the active Map popup. Image URLs include the committed generation revision; failed image state resets on a new URL. Overview images fall back to the base while their derivative is missing. Memories/Places coalesce aggregate-selection refreshes to at most one active refresh every two seconds, preserving visible content while previously empty thumbnail lists are repopulated. Full-size previews and face-avatar generation remain independent consumers.
- Extracted the cached-image protocol handler to `thumbnail-protocol.js`. It reads asynchronously, accepts only the existing managed base/64px/face filenames and serves both success and expected pending 404 responses with `Cache-Control: no-store`. This, together with revision URLs, prevents negative protocol/image caching from leaving permanent placeholders. Expected missing-thumbnail requests no longer produce noisy protocol error logs.
- Removed `HeicPopup`, its Settings import/state/refresh effects/tool entry, the exported Python-script template and all four obsolete IPC handlers (`fetch-heic-missing-thumbnails`, `generate-heic-script`, `apply-heic-thumbnails`, `cleanup-heic-temp`). Verified their call sites are gone. Verify Thumbnails now makes one service repair request; its old derived-thumbnail follow-up and unused `generate-derived-thumbnails` handler were removed. Cleanup and the remaining generic repair entry point retain the service ownership introduced in step C.
- Added seven focused React tests covering service order/tool retirement, progress/counts, pause/resume/retry, live status versus stale polling, error recovery, failed-image retry, overview fallback and bounded priority/aggregate refresh traffic. Added protocol regression coverage and service tests for validated readiness snapshots and a 10,000-file migration backlog. Migration checks remain bounded to 64 files per page and preserve valid existing base/overview bytes.
- Windows packaging smoke testing exposed two pre-existing builder configuration problems: the automatically selected CRA preset expected the nonexistent `build/electron.js`, and the default installer-resource directory excluded the compiled renderer's `build/index.html`. Explicitly disabled the preset and set installer resources to `public`, keeping `main.js` as the entry point and shipping the compiled renderer. Excluded thumbnail tests/fixtures/plan files from app contents and ignored generated `dist/` output. Existing decoder/runtime dependencies and the precise Python helper unpack rule were preserved.
- Added `scripts/thumbnail-package-smoke.cjs`. Against the real `app.asar`, it verifies the current compiled renderer entry, persistent archive workers, native Sharp/SQLite with timeout zero, JPEG/HEIF base and overview publication during a scan, persistent pause/restart, pinned WASM, full WASM fallback with interpreter discovery locations absent, a working optional Python environment using the unpacked helper, and real video conversion with unpacked FFmpeg. It checks Unicode paths and confirms personal samples, the benchmark folder, native addon, manual popup and synthetic test fixtures are absent from the archive.
- Added `scripts/thumbnail-app-smoke.cjs`. It boots the packaged production main code and compiled renderer in hidden Electron windows with disposable user data and synthetic sources. Real indexing completes with generation paused; after Resume, JPEG and HEIF placeholders become decoded Chromium images without another renderer reload. The check covers the Settings panel and visible progress, UI Pause/Resume, cached images while the source directory is absent, source restoration, queued verification, cleanup and source removal. It reported no unexpected application/SQLite errors and did not open the user's installed library.
- Validation passed: **71 React tests**, **61 thumbnail tests** with `ORBIT_TEST_REAL_PYTHON=1`, and **18 real-service indexing/SQLite coordination tests**. The production renderer build passed with existing lint/browser-database warnings; the new thumbnail modules introduce no lint warnings. JavaScript syntax checks, obsolete-call-site searches and `git diff --check` passed. The four services' suspend/drain implementation and user pause protections were preserved.
- Built a Windows x64 package and a local NSIS installer using cached electron-builder 26.15.3 and the existing Electron 34.5.8 distribution, with native rebuilding disabled because the installed Electron ABI was already exercised by the tests. Final ASAR and hidden application smoke tests passed. Artifacts are under `dist/thumbnail-acceptance/win-unpacked/` and `dist/thumbnail-installer-acceptance/Orbit Setup 1.4.0.exe`. Re-run the smoke checks with `node scripts/thumbnail-package-smoke.cjs dist/thumbnail-acceptance/win-unpacked` and `node scripts/thumbnail-app-smoke.cjs dist/thumbnail-acceptance/win-unpacked/resources/app.asar`.
- Remaining manual verification gaps: a redistributable real camera RAW fixture was not available, so RAW retains its existing injected-preview regression coverage; physical USB/network disconnect timing and a fully loaded four-model interactive run were not exercised. Source absence/reconnection and all four services' real SQL/drain paths were covered by controlled tests, with expensive inference substituted in the coordination suite. Installer creation passed; clean-machine install/upgrade was not performed. No personal photos or investigation/native-addon artifacts were restored, and no new system runtime or manual user workflow is required.

### UI consistency follow-up

- Matched the Thumbnails panel to the other service panels: purple progress at every percentage, gray normal status text, `Indexing in background… N%` while working, and `ready / total images` counts. Removed the explanatory sentences and extra counts-row styling. Relevant failure/unsupported/unavailable counts remain separate from the main file count.
- Moved retry into Tools as **Retry failed thumbnails**. It uses the same coordinated backend retry operation and preserves the user's pause setting. The IPC response now also includes the success/message fields expected by the existing tool runner.
- Left startup reconciliation unchanged. It reads and validates the locally cached base and overview JPEGs sequentially in pages of 64, including Sharp pixel-stat validation, then commits through the writer barrier. A 300ms delay between active cycles plus cache validation and drain/commit time explains incremental ready counts without access to the original source drive.
- Validation: all **72 React tests** passed, the production renderer build passed with existing warnings, JavaScript syntax checks and `git diff --check` passed. Updated the application smoke assertion for the new count format. The Windows package/installer artifacts from step D were not regenerated for this UI follow-up.

### Full-library total follow-up

- Corrected the progress denominator to count all indexed image/video records, including media not yet reached by thumbnail backfill. A durable library-total row is seeded with one database count during schema migration, before background services start, then maintained transactionally with file inserts, removals and eligibility changes. Status polling reads this single row rather than repeating a whole-library count or a filesystem scan.
- Ready counts still come from committed thumbnail job state. Media not yet represented by a job is included in remaining work and keeps the service in its generating state. The cache validation loop, decoding, writer barrier, persistent pauses and retry policies are unchanged.
- Added migration, duplicate-insert, rollback, eligibility-change, deletion and restart regressions. The existing 10,000-file backlog test now asserts the actual 10,001-file denominator before verification and after both 64-file pages, while confirming job creation remains bounded.
- Verify Thumbnails audits cached base/overview outputs and queues missing or invalid outputs while preserving existing failure limits/backoff. Retry failed thumbnails explicitly resets failed/deferred jobs and source backoff for another attempt; it does not audit the whole cache. Both use the service queue and respect Pause.
- Validation passed: **63 thumbnail tests** with the real optional Python check enabled, **72 React tests** and **18 SQLite/indexing coordination tests**, plus JavaScript syntax checks and `git diff --check`. No renderer or installer rebuild was needed for this backend status-count change.

### Reported stall investigation

- Investigated a reported flat ready count of 49,984 / 373,172. Read-only inspection of the user's existing database found 96,384 ready jobs, followed by 103,104 with a recent committed timestamp. Both snapshots had no processing jobs, no source backoff and an unpaused thumbnail setting. The user confirmed that progress had resumed.
- The cause of the earlier pause was not established. Cached verification commits only after a complete page of 64 checks and a successful writer drain; either phase can temporarily leave the count unchanged. No production scheduler or SQLite coordination changes were made based on this transient report, and the user's library data was not modified.
- Added `scripts/thumbnail-diagnose.cjs` for bounded, read-only inspection of counters, queue state and a few local cache sizes. It reports IDs rather than source filenames, opens SQLite read-only with timeout zero and query-only mode, and is excluded by the existing thumbnail-script packaging rule. The diagnostic ran successfully against the live library; JavaScript syntax and diff checks passed.

### Startup resume follow-up

- Confirmed why restarting could leave the ready count flat for a long time: the service initialized its in-memory backfill cursor to zero on every launch and revalidated both cached JPEGs for already-ready files. Rewriting the same ready state did not increase the count. Interrupted-job/publication recovery also runs on startup, but the repeated cache audit was unnecessary.
- Added a durable, versioned backfill checkpoint. Each bounded page commits its adopted job states and cursor in the same transaction through the existing writer barrier and main database queue. Restart resumes from the committed page; an interrupted or busy write cannot advance the checkpoint independently of the page's results. Decoder/publication recovery, source backoff and persistent user pauses remain intact.
- On the first upgrade, seed the checkpoint using the contiguous prefix of current ready jobs, using database state without reopening their JPEGs. Stop before any missing, unresolved or stale job rather than assuming that the largest ready ID proves all preceding work is done. Subsequent startup reads the singleton checkpoint.
- Verify Thumbnails durably rewinds the checkpoint for a full audit, including across restart. Reset and pipeline changes also rewind it. File inserts and eligibility changes invalidate in-progress checks and rewind when needed, within the originating file transaction; an older page cannot overwrite that newer checkpoint or skip newly eligible media. Completed backfill notices new committed media without another application restart.
- Extended the read-only diagnostic to report the checkpoint and inspect cache IDs following it when available. No user library was modified during this fix.
- Validation passed: **72 thumbnail tests**, including the real optional Python integration, and **18 existing SQLite/indexing coordination tests**. Nine new regressions cover restart/finished-library resume, migration gaps, busy commits, persistent verification, overlapping verification, lower-ID additions/eligibility changes, pipeline changes and media becoming eligible during an in-progress page. JavaScript syntax and targeted diff checks passed. No renderer changes were needed; existing package/installer artifacts were not regenerated.

### Pause cache verification follow-up

- Extended the existing persistent Pause control to stop cache backfill and explicit verification, alongside new decoder dispatch. A paused restart does not read cached JPEGs for verification; queued verification resumes when the user selects Resume.
- If Pause arrives during a cache page, the current JPEG check may finish, then verification stops before another read. The unfinished page is left at its committed checkpoint for Resume. A final pause check inside the coordinated transaction also prevents a page waiting for writer ownership from committing or advancing its cursor after Pause.
- Kept safe publication of already-decoded results and interrupted-publication recovery intact. The four background writers' drain/ownership protections are unchanged. Updated migration/restart tests to perform cache checks while running; the large-backlog test now also checks bounded decoder leases.
- Validation passed: **77 thumbnail tests**, including the real optional Python integration, and **18 SQLite/indexing coordination tests**. Five new regressions cover cached-only Pause/Resume across restart, interruption during base and overview checks, Pause during writer coordination, and safe publication while cache verification remains paused. JavaScript syntax and targeted diff checks passed. No renderer changes or package rebuild were needed; existing installer artifacts were not regenerated.
