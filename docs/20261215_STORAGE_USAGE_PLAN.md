# Background storage usage plan
## 15 December 2026

Status: **W1, Steps 1-3, W2, and W3 implemented and verified on Windows, completed 2026-12-15.** Backend, renderer, crash/restore, large-library acceptance, final package/source matching, and packaged-archive UI/shutdown checks passed. The earlier rollback-mode write-contention gate passed under WAL. Stage-specific notes below retain their original measurements and verification scope.

## Goal and scope

Calculate storage usage automatically shortly after startup and roughly hourly while Orbit is running, without freezing navigation, media viewing, or other Settings controls. Keep the existing breakdown and an optional manual refresh. Improve scan efficiency where the change is straightforward.

The storage-only work below remains independent of WAL. WAL is feasible as an additional, explicitly staged change after the prerequisites in this plan. A narrowly scoped `better-sqlite3` upgrade, safe backups, checkpoint maintenance, and the admission/cleanup changes needed for that maintenance belong to the WAL route. Retain the existing indexing writer barriers; WAL still permits only one writer at a time. Avoid schema migrations, unrelated dependencies, or a replacement write-coordination system.

Do not scan original media or open the user's real library during automated verification. Persistent accounting, filesystem watchers, and a persistent storage cache are outside this scope. No production database or application configuration was changed during this assessment.

## What the current code does

- [SettingsView.js](src/components/SettingsView.js) uses [useStorageUsage.js](src/useStorageUsage.js) to subscribe to backend updates before reading cached state. Opening or returning to Settings displays the retained result without initiating collection. Automatic startup/hourly work belongs to the backend; the optional Refresh button requests the same service's refresh.
- Before Step 1, [main.js](main.js)'s `get-storage-usage` handler ran synchronous recursive scans, table counts, and `dbstat` on Electron's main thread. It now delegates those operations to the isolated storage process and only supplies trusted managed-storage paths.
- The measured locations are the database at `dataDir/orbit-index.db`, `dataDir/thumbnails`, and `resourceManager.resourcesDirectory` (with the existing userData fallback). Preserve those boundaries and the current meaning of App Total.
- Collection still uses one grouped `dbstat` query, now restricted to feature objects from a single table inventory. Feature bytes remain payload estimates; all eight keys, OCR shadow-table grouping, facial-recognition grouping, and remaining database overhead retain their original semantics.
- Step 1 replaced fabricated all-zero error results with `null` at the legacy manual IPC boundary. Settings now uses authoritative state for data, freshness, and errors; it retains charts and the last successful timestamp during refresh/failure, handles transport failures, and offers Refresh to retry. The legacy manual success/null response contract remains intact.
- W2 gates database IPC/internal batches and all four indexing workers through shared maintenance admission. Storage, backup, and progress readers retain permits until their isolated processes close. Progress snapshots now use a child process too, allowing safe cancellation of a native query. Window/media filesystem actions and cached storage state remain available during maintenance.
- W3 starts the supervised checkpoint owner before opening the primary connection or starting indexing workers. It verifies the actual SQLite runtime and local storage, enables WAL, and retains FULL durability. Automatic checkpoints are disabled only after the owner is ready. Unsupported conversion retains a verified rollback mode; unsafe/unknown existing WAL storage fails startup without migrations.
- Storage totals now include the physical database, WAL, and SHM files exactly once, with optional component fields and a visible Settings breakdown. Displaying usage never forces a checkpoint. Backup preview continues to estimate the logical standalone snapshot, rather than copying this physical total.

## WAL assessment and decision

**WAL is a good architectural fit for Orbit, with moderate integration work. Enabling it with one pragma in the current build is not recommended.** Two concrete prerequisites are a patched SQLite runtime and a WAL-safe backup implementation. Ordinary browsing appears unlikely to cause indefinite checkpoint starvation, but reliable prevention requires more than the existing writer barrier.

### Findings from this repository

| Area | Current evidence | Risk and required action |
| --- | --- | --- |
| Runtime | Before W1: driver 12.4.1, Electron 34.5.8, SQLite **3.50.4**. After W1: driver **12.8.0**, rebuilt for the same Electron, loaded SQLite **3.51.3**. | The original runtime was affected by SQLite's rare WAL-reset corruption bug. W1 verifies the fixed version/source ID; packaged verification is tracked below. |
| Backup | Before W1, `create-backup` copied the live main file and preview measured that file alone. W1 uses an online-backup snapshot plus background ZIP creation and a logical-size estimate. | The archive now contains a standalone snapshot including WAL-only committed data. Original entry names and IPC responses are preserved. |
| Connections | `main.js` and four indexing workers open the library. Progress/storage/backup processes open separate read-only connections; the checkpoint owner starts during controlled startup. Thumbnail writes share the main connection. `geocoder.js` opens a separate read-only Places resource database. | W3 activates the established policy before application connections start. Workers verify the expected mode and actual runtime; the Places database remains separate. |
| Read lifetimes | The audited library reads use `.get()`/`.all()`; no `.iterate()` or explicit `BEGIN` reader was found in production source. Existing transaction callbacks are synchronous. ML inference follows completed queries rather than holding a transaction across inference. | Keeping Settings or a preview open does not itself pin a read transaction. Long counts, `dbstat`, and large People/embedding reads can still delay checkpoint progress while their statements execute. Measure those cases. |
| Maintenance coordination | The original writer barrier did not gate reads or every worker handler. W2 adds main-process admission, atomic worker call/transaction admission, and tracked reader-process lifetimes. Strong checkpoints enter through the indexing coordinator's maintenance flow. | Existing writer barriers and user pauses remain intact. Cooperating app connections can be drained without waiting for a complete source scan or ML inference; external readers still require bounded failure handling. |
| Shutdown | W2 awaits captured indexing worker exits, explicitly closes the embedding connection, stops new work/timers, joins reader processes, attempts a final background checkpoint when the owner is active, and closes the primary connection. | An active native SQLite call is never forcibly terminated inside Electron. If it cannot drain within the fallback deadline, report the failure and preserve recovery files rather than claiming clean truncation. |
| Location and durability | The library normally lives under Electron `userData`; original media can live elsewhere. The tested SQLite synchronous default is `FULL` (2). | Require a local database filesystem with working shared-memory locks. Keep `FULL`; do not bundle a durability reduction into WAL adoption. |

The runtime issue is an upstream, rare race involving concurrent write/checkpoint activity, not evidence that Orbit has experienced corruption. SQLite documents the fix in **3.51.3 and later**, with maintenance backports including **3.50.7**. Orbit's multiple worker connections make accepting a known affected build unnecessary. Verify `sqlite_version()` and `sqlite_source_id()` in development and the packaged application rather than inferring safety from the npm version. [SQLite 3.51.3 release](https://www.sqlite.org/releaselog/3_51_3.html), [WAL-reset details](https://www.sqlite.org/wal.html#walreset).

W1 selected **better-sqlite3 12.8.0**, the first driver release containing SQLite 3.51.3, retaining the existing major version and updating only that lockfile dependency. The module was rebuilt with the repository's `electron-rebuild -f -w better-sqlite3` workflow. [better-sqlite3 12.8.0](https://github.com/WiseLibs/better-sqlite3/releases/tag/v12.8.0).

### What “the WAL never completes” means

Committed changes in a WAL are already committed database state. A checkpoint transfers pages into the main file. A successfully checkpointed WAL can remain physically allocated for reuse; existence or nonzero size alone is not a failure. Long-lived or continuously overlapping read transactions can prevent complete checkpoint/reset progress. WAL also requires local shared-memory locking and still serializes writers. [SQLite WAL guidance](https://www.sqlite.org/wal.html#avoiding_excessively_large_wal_files).

An open database connection or retained prepared statement is different from an active read transaction. Outside explicit transactions, a completed/reset statement releases its implicit transaction. This supports a relatively low starvation risk from ordinary Orbit browsing, but is not a guarantee about large-library query duration or all concurrent workloads. [SQLite transaction lifetimes](https://www.sqlite.org/lang_transaction.html#implicit_versus_explicit_transactions).

### Disposable experiment performed for this assessment

A temporary library with 64 synthetic rows and 2 KiB blobs was exercised using the pre-W1 Electron/SQLite runtime. Automatic checkpoints were deliberately disabled in the fixture to make the effects observable. Connections were separate but operations were sequenced in one thread; this was not an application concurrency benchmark or an attempt to reproduce the corruption race.

| Scenario | Observed result |
| --- | --- |
| Keep a reader connection open; finish each short read; perform 40 updates with passive checkpoints | Last checkpoint: `log=1`, `checkpointed=1`; WAL stayed at 4,152 bytes. An open idle reader connection did not cause growth. |
| Hold an explicit read transaction across 40 updates | Passive checkpoint: `busy=0`, `log=40`, `checkpointed=0`; WAL grew to 164,832 bytes. `RESTART` reported `busy=1`. |
| Release the held transaction | `RESTART` checkpointed all 40 frames. The physical file remained 164,832 bytes for reuse; a subsequent `TRUNCATE` reduced it to zero. |
| Commit one additional change, then copy only the main file | Live revision sum: 81; raw copy: 80; SQLite online-backup snapshot: 81. This directly reproduced the existing backup approach missing committed data under WAL. |

All fixture files were removed. The user's database was never opened. These checks establish the mechanics and the backup prerequisite; large-library responsiveness, the upgraded native module, and the maintenance protocol still require implementation-time tests.

### Proposed WAL policy

1. **Enable once during controlled startup.** After the runtime/backup prerequisites pass, the primary connection sets and verifies `journal_mode=WAL` before any library worker starts. WAL mode persists. Other connections verify/use the established mode rather than racing to change it. Restrict this policy to `orbit-index.db`. On failed conversion, retain the prior mode and report the failure; do not claim WAL is active.
2. **Preserve durability and writer barriers.** Use `synchronous=FULL` on every writable library connection and retain existing writer coordination/retries. WAL separates most reader/writer contention; it does not fix a long main-thread query, filesystem traversal, or two competing writers.
3. **Own checkpoints in a background worker.** Add a small checkpoint service/worker with a writable, `fileMustExist` library connection and short lock timeout. Prefer it over running `wal_checkpoint` on the main thread. Once that service is confirmed ready, set `wal_autocheckpoint=0` on **every writable library connection**, including restarted workers; that setting is connection-local. Otherwise an ordinary main-thread commit can still run an automatic checkpoint. Never disable automatic checkpointing without a live, supervised replacement. Keep the checkpoint owner separate from the potentially long storage collector.
4. **Use passive checkpoints for normal maintenance.** Start with a 30-second maintenance tick and a coalesced wakeup after substantial write activity. Checkpoint only when needed, keep one operation in flight, and record returned frame counts, duration, and physical sidecar sizes. `busy=0` by itself does not prove a passive checkpoint completed. Compare `log` with `checkpointed`, and track continued growth/reset opportunities across attempts. Tune cadence and thresholds using synthetic indexing load, not a full-library query every tick.
5. **Detect sustained lack of progress.** Use repeated incomplete attempts, time since progress, continuing growth, and a measured size threshold as triggers for stronger maintenance. Initial values such as several incomplete ticks plus 64 MiB can be tested, but are tuning values rather than a hard storage cap. A large live transaction can exceed them. `journal_size_limit` only limits retained allocation after reset; it cannot force an active reader to release WAL frames. [SQLite journal-size-limit semantics](https://www.sqlite.org/pragma.html#pragma_journal_size_limit).
6. **Create an acknowledged reader gap when necessary.** Use the protocol below and run `RESTART` in the checkpoint worker. Reserve `TRUNCATE` for a useful idle cleanup, excessive retained allocation, or final shutdown. Do not force physical truncation after every storage scan or every checkpoint. `RESTART` and `TRUNCATE` acquire writer ownership and can wait; they require deliberate scheduling and bounded lock waiting. [Checkpoint modes and locking](https://www.sqlite.org/c3ref/wal_checkpoint_v2.html).
7. **Recover from maintenance failure.** Supervise checkpoint worker exit/restart and expose failures in diagnostics. If the owner cannot recover promptly, pause new background writes or restore default automatic checkpointing on writable connections as a documented degraded mode; do not continue unlimited writes with checkpoints disabled. Restore settings on restarted workers too. Avoid repeated journal-mode switching as a recovery mechanism.

### Reader-gap protocol: preventing app-owned starvation

This protocol covers every owned library connection; the original indexing pause flag alone was insufficient. W2 implements acknowledgment at SQLite call/transaction boundaries using atomic worker admission. W3 connects production startup and write notifications and records large-workload acceptance below.

1. Coalesce maintenance requests. Stop admitting new database operations through an asynchronous maintenance gate. Queue/coalesce database IPC requests; keep window controls, existing media display, and other non-database work running. Suppress new storage/progress/backup readers and worker restarts until the gap ends.
2. Drain current database operations at cooperative batch boundaries and through the existing coordinator's writer barriers, without holding SQLite locks or a queue slot needed by an operation being drained. Do not wait for an entire source scan that itself needs to submit more gated work. Let active transactions finish. Ask every indexing worker to acknowledge a maintenance pause only after its current database work finishes, with no active read/write transaction. During that pause, database work from status requests, People requests, inference results, and resource-triggered starts must also wait or use cached state. Existing writer-suspension acknowledgments alone are insufficient.
3. Wait for already-running storage/progress/backup readers to finish or for a confirmed owned-worker exit. Keep long reader lifetimes measured and bounded where practical; a stop message cannot interrupt a synchronous native query immediately. Do not treat a sent message or an unawaited `terminate()` as proof that its read lock has gone away.
4. With known app connections idle, run `wal_checkpoint(RESTART)` off the main thread with zero/short lock waiting, inspect the returned result, and optionally truncate if physical space needs reclaiming. Normal passive maintenance should have kept this final work small. Measure the database-request delay as well as main-loop heartbeat latency.
5. Release admission and all temporary suspensions in `finally`, including failed drains/checkpoints and worker crashes. Preserve user pause settings. A drain deadline should abandon and retry the maintenance attempt safely, rather than freezing requests indefinitely; confirm checkpoint completion/exit before allowing conflicting synchronous writes to resume.

This prevents starvation caused by **cooperating Orbit connections** once their current bounded work completes. It cannot guarantee a fixed maximum WAL size against an external SQLite tool holding a transaction, an unbounded native statement, a huge write transaction, a stalled disk, or disk-full conditions. In those cases, keep committed WAL data intact, report the maintenance failure, back off, and throttle background writes under disk pressure. Never delete `-wal`/`-shm` to reclaim space. An indefinitely open external reader may require that reader to close before reset succeeds.

### Backups, accounting, shutdown, and rollback

- **Backups are a release prerequisite.** Use `Database#backup()` in a background worker to produce a disposable, consistent SQLite snapshot, close it cleanly, and then add that main snapshot to the existing zip with the expected filename. Preserve backup payload/filename compatibility. Do not copy the live `.db`, copy sidecars sequentially, or rely on checkpoint-then-copy while writes can resume. Update the preview estimate for the snapshot's logical database size, handle cancellation/failure, and remove temporary snapshot files in all exit paths. SQLite provides an incremental online-backup API for live databases. [SQLite backup API](https://www.sqlite.org/backup.html).
- **Count physical database storage honestly.** With WAL active, measure `orbit-index.db`, `orbit-index.db-wal`, and `orbit-index.db-shm` without forcing a checkpoint. Preserve the existing aggregate payload keys, deliberately define `dbSize` as their combined physical bytes, and add optional `dbFileSize`, `walSize`, and `shmSize` fields for detail. Update affected UI/backup consumers and tests together. Feature payload bytes remain estimates; do not count sidecars twice in App Total. Missing sidecars during a race contribute zero.
- **Await shutdown.** Stop admission and timers, await foreground work, stop all database workers, and await their actual exits with bounded fallbacks. Capture worker references before clearing service fields so termination still works. Explicitly close the embedding connection. Attempt a final checkpoint/truncate in the maintenance worker, then close it and the primary connection. If checkpointing fails, preserve sidecars for normal SQLite recovery; shutdown must not depend on manually deleting them.
- **Document rollback and storage support.** Restrict WAL to supported local storage; moving userData onto a network filesystem is a separate support decision. Rolling back to `DELETE` requires draining/closing other connections and verifying the returned journal mode, not removing sidecars or toggling the mode while workers run. Keep `FULL` durability in both modes. External copies/restores must use a consistent snapshot or a fully closed database.

## Proposed design

### 1. Put collection outside the main thread

Add a small CommonJS `storage-usage-service.js` to own refresh state and a short-lived `storage-usage-worker.js` to perform each collection. Only the background worker traverses directories and runs storage queries; marking the existing handler async or deferring synchronous work with a timer is insufficient.

**W1 implementation finding:** a forced `worker_threads.Worker.terminate()` during a native SQLite call aborted the test host with `v8::ToLocalChecked Empty MaybeLocal`. W1 therefore uses an isolated child process for backup jobs. Use that process-isolation pattern for future SQLite jobs requiring forced cancellation, or prove that thread cleanup remains cooperative and never terminates an active native call. The old progress-worker example is not evidence that forced thread cancellation is safe.

The main process supplies trusted absolute database, thumbnail, and resource paths. Do not accept scan paths from the renderer. Resolve the service and worker relative to the application/module root, including packaged execution, rather than the working directory.

Open the worker's own database connection with `readonly: true` and `fileMustExist: true`; close it in `finally`. Do not run `initDatabase`, schema initialization, migrations, or journal-mode pragmas from the collector. A genuinely absent database or managed directory can contribute zero on a fresh install without creating it.

Use the existing schema constants for grouping. Return only aggregate numbers and status, never file listings or full table contents. Keep the data payload:

```js
{ appStorageUsed, dbSize, thumbSize, resourcesSize, tables }
// tables[featureKey] = { rows, bytes }
```

SQLite contention is a required implementation gate. Moving queries into a worker removes main-thread CPU work, but a long read on the live database can still delay a synchronous main-thread writer without WAL. A short worker busy timeout controls the worker's waiting; it does not bound how long another connection waits for its read lock.

- Keep read statements separate, release each statement promptly, and do not wrap the entire scan in a read transaction. Complete filesystem traversal before opening the database so directory I/O never prolongs a database read.
- Use a short worker lock timeout and bounded asynchronous backoff for `SQLITE_BUSY`/`SQLITE_LOCKED`; leave existing connection settings unchanged. After the retry budget, keep cached data and report a refresh failure.
- Exercise both coordinated indexing writes and a representative direct main-thread write, such as saving a tag, while the real collector reads a large synthetic database. The existing writer barrier does not cover every main-process write, so registering the reader with it alone is not proof of responsiveness.
- If long storage queries still cause stalls, first reduce their live-database read work and retest. The WAL route below is now an assessed option, but only after its runtime, backup, maintenance, and lifecycle prerequisites pass. Do not silently turn on WAL in the storage-only step or make a full database copy every hour.

### 2. Make refresh ownership and caching app-wide

The service owns one in-memory snapshot, one scheduled timer, and at most one active worker/refresh promise. Scheduled refreshes and manual requests share that promise. Repeated requests must not create parallel scans or queue duplicate follow-up scans.

Default schedule:

- Start the first automatic attempt **30 seconds after the main renderer's first `did-finish-load`**, after the existing staggered service startup.
- Schedule the next automatic attempt **60 minutes after an attempt finishes**. This applies to success and failure, avoiding tight retries on persistent errors. Small bounded lock retries belong to the same attempt.
- A manual attempt before the startup timer or between hourly attempts satisfies that refresh and resets the next deadline. Cancel the superseded timer.
- Closing Settings, changing tabs, or reloading the renderer must not stop or duplicate scheduling. After sleep, allow at most one overdue attempt, with no catch-up burst; track the next due time and handle resume if needed.
- A crash, unexpected worker exit, or deadline expiry must settle waiting requests, clear refreshing state, retain the previous snapshot, and permit a later attempt. Choose a conservative overall deadline based on the synthetic large-library measurement, not an arbitrary short limit that prevents large libraries from ever completing.
- Stop scheduling before shutdown, settle pending requests, stop/terminate the active worker as appropriate, and join cleanup to the existing `before-quit` sequence. Late results must not update a stopped service.

Keep the cache in memory for this scope. Opening Settings should read it immediately, without initiating a scan. Before the first result, show a waiting state and let the existing manual action request an earlier refresh.

### 3. Expose cached state and live updates

`get-storage-usage` remains the manual refresh entry point, returning the existing aggregate data shape when collection succeeds. It routes through the service and never collects on the main thread. `service.refresh()` rejects and records errors, while the IPC wrapper logs them and returns `null`. Step 3 deliberately retains that compatibility contract: Settings consumes actionable errors from authoritative state, catches transport rejections, and never applies an unversioned manual response over newer state. No fabricated zero result is used.

Implemented in Step 2:

- `get-storage-usage-state`: returns cached state immediately and never starts a scan.
- `storage-usage-updated`: publishes state when refresh starts, succeeds, or fails.

Implemented backend state contract:

```js
{
  data: null,             // Or the existing aggregate data payload
  refreshing: false,
  updatedAt: null,        // Last successful snapshot, epoch milliseconds
  lastAttemptAt: null,
  error: null,
  warnings: [],           // For supported partial information, e.g. no dbstat
  revision: 0            // Increasing state version, including status changes
}
```

Missing optional feature tables still produce their existing zero counts. Distinguish an unavailable `dbstat` extension from other SQL failures: totals and counts can remain useful, but the UI should identify an unavailable table-byte estimate. Do not label permission errors, corruption, or exhausted lock retries as successful zero usage. Preserve the last successful data and timestamp on failure.

[preload.js](preload.js) already supports generic invoke and subscriptions that return an unsubscribe function. Step 3 uses that unchanged bridge, subscribes before reading initial state, and uses revisions to ignore delayed initial responses after newer events. Each effect owns its listener and async session; cleanup ignores late results without removing another component's listener.

Settings now populates the existing charts from cached data and provides Refresh, waiting/refreshing text, the last successful update time, and an inline error/retry state. Previous charts remain visible during refresh/failure. Only Refresh is disabled during collection. Status/error announcements, theme tokens, an accessible button name, and a visible keyboard focus ring are included.

## Straightforward performance improvements

Include these with the collector rather than creating a separate optimization project:

1. Reuse the cached result on Settings mounts and coalesce concurrent requests. Never run scans as a side effect of status polling or rendering.
2. Walk directories once with `opendir`/Dirents instead of building large recursive filename arrays and statting directories just to discover their type. Keep file metadata I/O sequential or at a small fixed concurrency; benchmark before increasing it. Do not enqueue one promise per thumbnail.
3. Avoid an `existsSync` preflight for every path. Handle disappearance during traversal (`ENOENT`) as an expected race. Skip symbolic-link/junction traversal to prevent cycles or scanning outside the managed storage trees. Treat other errors explicitly.
4. Read the database table inventory once. Expand the existing feature names and OCR shadow-table prefix from that inventory, then constrain `dbstat` to those objects before expensive traversal, where supported. Verify query behavior and identical payload accounting against the installed SQLite build. Do not replace the existing single grouped query with repeated full-database scans.

Exact folder totals still require visiting cache files, and exact counts/table payload estimates can remain expensive. The main improvement is removing that work from the app's event loop and avoiding repeated scans; do not promise constant-time collection or a particular speedup before measurement.

## Implementation steps and prompts

The original combined sequence was W1, Step 1, W2, W3, Steps 2-3. The user requested Steps 2 and 3 before W2. **All implementation steps are now complete**, including W3's explicit startup activation and the remeasured storage/write-contention gate. Earlier stage limitations below describe what had been checked at that point; W3 records the final evidence.

Each step should update this document with completion status, checks, measurements, and any justified changes. Keep implementation status separate from unresolved release gates, and follow the user's requested scope/order.

### W1: Patched runtime and consistent backups, without enabling WAL

Implemented files: `backup-service.js`, `backup-worker.js` (an isolated child process), `backup-ipc.js`, main-process registration/shutdown integration, the dependency/packaging configuration, and focused backup tests/smoke checks.

- The service serializes jobs, uses a 15-minute operation deadline with a two-second shutdown grace period, waits for child-process closure, and removes snapshots/staged files after success, cancellation, timeout, or process failure. Source access is read-only and does not initialize or change its journal mode.
- The child creates an incremental SQLite snapshot, converts only that disposable snapshot to `DELETE` so the archived database stands alone, compresses off the main thread, and atomically renames a completed archive on the destination filesystem. An earlier backup survives failure. App database/config/sidecar paths cannot be selected as destinations.
- Preview reports `page_count * page_size` plus config bytes, including WAL-only database growth. ZIP contents remain `orbit-index.db` and optional `config.json`; cancellation and success/error IPC response shapes remain compatible with Settings.
- The loaded development runtime is driver **12.8.0**, Electron **34.5.8**, SQLite **3.51.3**, source ID `2026-03-13 10:38:09 737ae4a34738ffa0c3ff7f9bb18df914dd1cad163f28fd6b6e114a344fe6d618`.
- `npm run test:backups`: **15 passed**. Covers both journal modes, WAL-only pages, concurrent commits, independent restore/integrity checks, manual data/identifier preservation, optional files, corrupt input, destination errors, serialization, process failure, native-call cancellation, deadlines, queued shutdown, cleanup, and IPC contracts.
- `npm run test:indexing`: **18 passed**. `npm run test:thumbnails`: **76 passed, 1 skipped** (the existing optional real-Python integration test requires `ORBIT_TEST_REAL_PYTHON=1` and Pillow/pillow-heif).
- Packaged verification: created a fresh Electron 34.5.8 Windows x64 unpacked build in ignored `dist/w1-backup-acceptance/win-unpacked` using the cached electron-builder 26.15.3 and the already rebuilt native module. `node scripts/backup-package-smoke.cjs dist/w1-backup-acceptance/win-unpacked` **passed in DELETE and WAL modes**, loading SQLite 3.51.3 with the exact source ID above, launching the isolated child from `app.asar` with a different working directory, including WAL-only pages, restoring independently, and verifying cleanup and packaging exclusions.
- `node scripts/thumbnail-package-smoke.cjs dist/w1-backup-acceptance/win-unpacked` also **passed** with the upgraded packaged native module, including archived workers, real optional Python, unpacked FFmpeg, video generation, and current renderer assets. No installer was built or installed. No renderer source changed, so renderer Jest/build checks were not required for W1.
- Resolved verification failures: initial sandbox process-launch restrictions were handled by approved reruns; the original thread-based shutdown implementation failed the native-call cancellation test, and the isolated-process implementation passes that regression. A packager CLI configuration parse error was resolved by using the cached packager's API for the same scoped output. All temporary fixtures, including the fixture left by the native thread-crash test, were removed after verification.
- ZIP assembly still uses AdmZip's in-memory representation, now in one isolated process at a time; streaming very large archives is a separate enhancement. A hard OS/process crash can still leave temporary files; normal shutdown/failure cleanup is covered. No application journal-mode policy, indexing writer barrier, or schema was changed.

Original implementation prompt (retained for scope/reference):

```text
Implement W1 of STORAGE_USAGE_PLAN.md. Read AGENTS.md and current source;
exclude docs/. Upgrade better-sqlite3 to a compatible release whose actual
Electron-loaded SQLite contains the WAL-reset fix. Verify sqlite_version()
and sqlite_source_id(), rebuild using the existing Electron workflow, keep
package-lock.json consistent, and avoid unrelated dependency upgrades.

Replace the raw live-database copy in create-backup with a completed SQLite
online-backup snapshot created off the main thread. Preserve the zip's
expected database name, config entry, filename handling, cancellation, and
IPC contracts. Update the backup size estimate and clean up snapshots on
success/failure/shutdown. Test with temporary databases in both DELETE and
WAL modes, including committed changes that exist only in the WAL, concurrent
writes, errors, and reopening the extracted backup independently.

Do not enable WAL on the application database yet. Run indexing and thumbnail
backend suites for the native dependency change and verify packaged native
loading when a build is available. Record exact runtime versions and results.
```

### Step 1: Background collector and responsiveness gate

Deliver the worker/service refresh core, keep the current manual flow working, and prove that the proposed database access does not introduce user-visible write stalls. Scheduling and renderer state integration follow in later steps.

**Collector core complete; its rollback contention gate was subsequently resolved in W3.** Implementation is in `storage-usage.js`, `storage-usage-worker.js`, `storage-usage-service.js`, and the main-process handler/shutdown integration. No scheduler, state IPC, renderer changes, dependency changes, or journal-mode changes were introduced in Step 1 itself.

- One isolated process performs traversal and read-only SQLite work. Overlapping manual refreshes share one promise. Results publish after process closure; failures keep the previous snapshot, and shutdown/deadline handling can stop the child without terminating native code inside Electron. The conservative operation deadline is 15 minutes with a one-second cancellation grace period.
- Traversal streams directory entries, batches at most eight file metadata requests, skips symlinks/junctions, handles disappearing files/directories, and reports other filesystem errors. Windows junctions needed an `lstat` check on each directory: the first focused run caught Dirents reporting one as a directory; the corrected run passes.
- SQLite opens only after traversal, using `readonly`/`fileMustExist`, separate completed statements, a 25 ms worker lock timeout, and three bounded retries with the connection closed before backoff. The single inventory scopes `dbstat` to relevant table/shadow-table names. Missing optional tables retain zero counters; unavailable `dbstat` adds an internal warning, while corruption/lock/other SQL errors fail the refresh.
- Verification was limited to the changed path, as requested: `npm run test:storage` **6 passed in 4.66 seconds**; syntax/diff checks passed. The cases cover actual child collection/coalescing, grouping/totals, missing paths, junctions, disappearing files, unavailable `dbstat`, retained results after real failures, lock retries/process failure/shutdown, and the bounded measurements below. Indexing, thumbnail, backup, renderer suites, and full builds were not rerun because their implementation/dependencies were unchanged.
- A **small archive-path check passed in 0.28 seconds** using `scripts/storage-usage-package-smoke.cjs`, a generated `dist/storage-step1-fixture/app.asar` containing only current storage modules/schemas and minimal SQLite dependencies, and the already-built W1 `Orbit.exe`. It exercised the new child entry point, native SQLite queries and payload estimates from `app.asar` with a different working directory. This is a focused archive-resolution check, not a rebuilt full application. New diagnostic/test scripts are excluded from distribution packaging.

Bounded synthetic fixture: **168,931,328 database bytes (about 161 MiB), including 128 MiB of embeddings and 32 MiB of unrelated data; 513 cache files**. The baseline reproduces the previous synchronous directory/count/unfiltered-dbstat workload. Results from the final focused run:

| Measurement | Largest observed delay |
| --- | --- |
| Idle parent heartbeat | 15.7 ms |
| Previous synchronous workload, parent heartbeat | 114.3 ms |
| New child collection alone, parent heartbeat | 16.1 ms |
| New collection with concurrent writes, parent heartbeat | 113.4 ms |
| Direct main-process tag write | 113.1 ms |
| Write through existing coordinator | 19.9 ms |

The concurrent collection's internal phases were directory traversal **10.6 ms**, counts **77.9 ms**, and `dbstat` **116.6 ms**, with **217.6 ms** total child collection time. These include contention and exclude child startup; they are not a claim of overall scan speedup or a benchmark of every library size. Collection itself leaves the main loop close to idle, but the long rollback-mode read still delays a direct writer. **This measured blocker remains a W2/W3 release gate.** Step 2 was subsequently implemented at the user's request without claiming that gate passed. All functional checks passed; no production data was opened and temporary test fixtures were removed.

Original implementation prompt (retained for scope/reference):

```text
Implement Step 1 of STORAGE_USAGE_PLAN.md. Read AGENTS.md and current source;
exclude docs/. Extract storage collection from main.js into the proposed
service and worker. Route the existing get-storage-usage IPC through it while
preserving successful payloads and feature accounting. Include the listed
low-risk scan optimizations, coalescing, error handling, worker cleanup, and
trusted packaged path resolution. Do not enable WAL or change journal modes.
Use the W1 isolated-process pattern for SQLite jobs needing forced cancellation.

Add a focused scripts/storage-usage.test.cjs using Electron's Node runtime,
following the existing backend-test launcher pattern. Use temporary folders
and synthetic databases only. Cover correct totals/grouping, absent optional
tables/directories/database, filesystem races, unsupported dbstat, real
errors, worker failure, and concurrent requests. Measure collection phases
and main-loop heartbeat latency during both real database reads and writes,
including a representative direct main-process write outside the coordinator.
Compare against an idle baseline and the old collector on the same fixtures.
Do not call this gate passed merely because a mocked worker leaves timers
running. If live reads still stall writes, investigate within scope and
document the blocker. For the combined WAL route, resolve a specifically
measured rollback-contention gate in W2/W3 and retest it before release;
do not bypass other failures. Update the plan with the results.
```

### Step 2: Startup/hourly scheduling and cache IPC

Deliver the application-owned lifecycle, automatic attempts, retained snapshot, and state channels. Keep the manual success payload compatible for the existing Settings caller.

**Implemented and verified.** Changes are in `storage-usage-service.js`, `storage-usage-ipc.js`, main-process lifecycle registration, and the focused storage tests. The collector, database queries, journal policy, native dependencies, and indexing writer coordination were unchanged.

- The service starts once after the main renderer's first `did-finish-load`, waits 30 seconds, and schedules each next attempt one hour after the preceding success or failure. Manual work replaces the pending deadline and shares an active attempt; cached reads and repeated `start()` calls do not trigger work or reset timing.
- `powerMonitor` resume handling runs at most one overdue attempt, retaining a future deadline when no work is due. There is one automatic timer and one active process. Shutdown removes only this feature's resume listener, cancels scheduling/active work, clears task timers on confirmed process closure, and rejects late results without changing the saved snapshot or publishing further updates.
- `get-storage-usage-state` returns memory-only state immediately. `storage-usage-updated` publishes start/completion/failure states with increasing revisions. The last successful data/timestamp and their warnings survive failures; `lastAttemptAt`, `refreshing`, and errors describe the current/latest attempt. The manual IPC success shape and legacy `null` failure behavior remain compatible. The existing preload invoke/subscription bridge is sufficient and unchanged.
- Verification: `npm run test:storage -- "--test-name-pattern=Step 2:"` **8 passed in 0.38 seconds** (under one second including the runtime launcher); the 6 earlier tests were intentionally filtered out. Controlled-clock cases cover startup/hourly success/failure, early manual attempts, overlap, cached reads, stale-data retention, process errors/exits/deadlines, resume catch-up, shutdown, late results, IPC contracts, and timer cleanup. One selected case performs two scheduled refreshes through the real Electron/SQLite child collector. Syntax and diff checks passed; temporary data was removed.
- No broad backend suites, renderer tests/build, full packaging, or old performance benchmark were rerun in Step 2: it changed scheduler/state ownership, with no renderer, collector query, native dependency, or collector entry-point/path changes, and the user requested tightly focused testing. Step 3 has since connected Settings to this state, as recorded below. The earlier approximately 113 ms rollback-mode direct-write delay remains unresolved and was not reclassified by scheduler tests.

Implementation prompt (retained for scope/reference):

```text
Implement Step 2 of STORAGE_USAGE_PLAN.md in the user's requested order.
Keep the recorded rollback-contention release gate visible; do not enable WAL.
Add the 30-second startup delay, hourly scheduling after attempts, manual
refresh deadline reset, single active refresh, cached state, and state IPC
described in the plan. Integrate with main.js startup and before-quit cleanup;
handle overdue wakeup without catch-up bursts. Opening Settings or reading
state must not launch collection. Retain the last successful result on failure.

Extend the backend tests with a controlled clock and worker lifecycle cases:
startup delay, hourly success/failure, manual/scheduled overlap, early manual
refresh, stale cache reads, worker error/exit/deadline, overdue resume, shutdown
during work, and late results after stop. Verify no timers or workers leak.
Keep existing database writers and pause/resume behavior intact. Update the plan.
```

### Step 3: Settings integration and final verification

Deliver automatically populated Settings with a nonblocking refresh action, useful freshness/error feedback, and evidence covering the complete workflow.

**Implemented and verified.** Changes are in `src/useStorageUsage.js`, `src/components/SettingsView.js`, `src/App.css`, the focused Settings tests, and `scripts/storage-settings-smoke.cjs`. No backend behavior, collection query, schema, native dependency, worker path, indexing coordination, or journal policy changed in this step.

- The hook subscribes before reading the cache and accepts states by revision. Effect-owned sessions ignore stale responses, errors, listeners, and manual completions after unmount/remount. Cleanup removes only its own subscription. Opening Settings never starts a scan, and the renderer adds no polling or scheduling timer.
- Refresh immediately guards repeated clicks and respects backend refreshing state. Its aggregate response has no revision, so the hook uses live state or rereads the cache if no newer completed state has arrived. Existing manual IPC success/null behavior is preserved; transport rejections and state-read failures are handled without clearing successful data.
- Existing charts, grouping, and byte semantics remain intact through refresh/failure. Initial waiting/progress text, the last successful timestamp, inline error/retry text, and a user-facing partial-estimate warning explain the state. Only Refresh is disabled; other Settings controls remain usable. Status/alert roles and semantic color/focus tokens support the three themes.
- Focused verification: `npm test -- --watchAll=false --runInBand --runTestsByPath src/components/SettingsView.test.js src/components/Thumbnails.test.js` **16 passed across 2 suites in 2.6 seconds**. Eight new Settings cases cover cached/waiting states, live updates, repeated clicks, stale manual/initial responses and errors, retained charts/time, retry, transport failures, listener ownership, and late work across remounts. The existing thumbnail renderer suite also mounts Settings and checks subscription cleanup.
- `npm run build` **passed with existing lint warnings**, including the pre-existing unused `faIdCard` import in Settings, and existing outdated browser-data notices. No new hook lint warnings were introduced. Diff checks passed.
- `node scripts/storage-settings-smoke.cjs . dist/storage-settings-smoke` **passed in 3.4 seconds** against real `main.js`, preload, the child collector, and the current production renderer using a disposable synthetic profile. It verified a cached chart without a mount-triggered scan, Refresh/progress while other controls remain enabled, retained chart/time after an intentionally injected `ENOTDIR` error, and successful retry. Four explicit manual calls covered cache priming, refresh, failure, and recovery. The small-fixture renderer heartbeat's maximum gap was **11.4 ms**; this does not replace the earlier large-database write-contention measurement.
- The final smoke run kept **zero visible windows** and checked Cosmic, Midnight, and Glacier colors/focus; screenshots were reviewed in ignored `dist/storage-settings-smoke`. An initial harness run exposed Electron's native maximize revealing its disposable window; overriding that harness call fixed it. Two animation frames before capture fixed screenshots lagging a theme change. Only the affected smoke check was rerun. The injected error was expected, and temporary profiles were removed.
- Scope limits: no broad backend suites or old large-library benchmark were repeated. The smoke uses the production renderer load path from the repository, **not a freshly packaged `app.asar` or installer**. The W1 package predates Steps 1-3; the Step 1 archive check remains the focused worker-path evidence. Fresh full-package integration and the approximately **113 ms rollback-mode direct-write delay** remain W2/W3 release work. WAL is still disabled.

Implementation prompt (retained for scope/reference):

```text
Implement Step 3 of STORAGE_USAGE_PLAN.md. Read cached storage state when
Settings mounts, subscribe to updates through the existing preload bridge,
and guard initial-response races and unmount cleanup. Keep charts visible
through refresh/failure, show freshness and inline errors, and retain a manual
Refresh action that shares the running attempt. Only that button should be
disabled during work. Preserve breakdown semantics and supported themes.

Add focused Settings storage tests for cached and pending initial states,
background updates, refresh coalescing, retained data on failure, stale initial
responses, and listener/unmount cleanup. Run the planned verification commands,
perform the development responsiveness smoke check with synthetic data, and
verify the worker in a packaged app when a suitable build is available. Report
unavailable checks explicitly. Review the final diff and update this plan with
completed steps, measurements, and any remaining limitations.
```

### W2: Background checkpoint owner and acknowledged maintenance gaps

**Implemented and verified before W3; the following is the W2 completion snapshot.** W3 now activates this infrastructure in production. Infrastructure is in `database-maintenance.js`, `worker-database.js`, `database-checkpoint-service.js`, and `database-checkpoint-worker.js`, with integration in main, the existing indexing coordinator/services, thumbnail batches, storage/backup readers, and the new `progress-snapshot-service.js`.

- The checkpoint owner is one isolated process with `fileMustExist`, zero SQLite lock waiting, and FULL durability. It verifies an existing WAL database and never converts journal mode. It is registered as the indexing coordinator's single maintenance owner; PASSIVE work can coexist with indexing, and stronger checkpoints use that coordinator's admission flow. All checkpoint SQL runs in the child, never the main thread.
- Normal maintenance uses a coalesced 30-second tick plus a coalesced `wake()` API. Diagnostics expose mode, busy/log/checkpointed counts, operation duration, physical WAL/SHM bytes, incomplete/growth ticks, reset/progress timing, errors, and the latest gap duration. Initial escalation tuning is 3 incomplete/growing ticks, 60 seconds without the corresponding progress/reuse, and at least 64 MiB. Full passive copying does **not** prove reset/reuse; sustained physical/frame growth can trigger a gap even when `checkpointed === log`. These thresholds require W3's representative workload tuning and are not a hard size cap.
- `database-maintenance.js` queues new main-process DB entry work asynchronously, while admitted work drains. Database-backed IPC defaults to admission; filesystem/window controls and cached storage reads remain available. Source indexing and thumbnail retry/cleanup drivers acquire permits for batches instead of holding a permit across an entire scan. Admission precedes the shared write queue and preserves each queued callback's async context. Nested tasks remain tracked even if they outlive their caller.
- **Acknowledgment refinement:** each indexing worker receives a shared atomic slot. `worker-database.js` admits every SQLite call and holds one slot across an entire synchronous transaction, including BEGIN/COMMIT and nested statements. After closing admission, a zero active count acknowledges that worker's quiescence. This covers status, People, inference-result, schema/startup, and timer handlers without maintaining a fragile list of message types or waiting for inference that holds no DB lock. Production queries use completed get/all calls; lazy iterators are refused because they would require a longer lease.
- Existing writer barriers, suspension acknowledgments, and user pauses remain in use. Drain admitted main work first, then close worker admission, so a main task waiting for an existing writer acknowledgment or worker RPC can finish. Late/restarted workers inherit closed admission and checkpoint policy before opening SQLite. Worker death counts as drained only after actual exit. Gap admission reopens in `finally`, including timeouts and failures; no temporary user pause state is rewritten.
- Storage, backup, and progress readers acquire a permit before launching and keep it through confirmed process closure. Progress collection moved from a thread to an isolated read-only process because W1 established that terminating native SQLite work inside a thread can abort Electron. Its current counts/cache contract is retained. Shutdown can kill that owned process safely and await closure.
- Only a confirmed ready checkpoint owner disables automatic checkpoints. The primary connection applies the policy immediately; worker connections apply the shared policy before their next SQLite operation, including the first operation of a transaction. FULL durability is explicit throughout. Owner failure or checkpoint I/O failure restores `wal_autocheckpoint=1000`, records diagnostics, and supervises restart (5 seconds by default). Successful recovery reestablishes managed checkpointing. No journal-mode switching or sidecar deletion is used for recovery.
- Drain and checkpoint deadlines are each 5 seconds by default. A timed-out checkpoint is killed as an isolated process, and admission remains closed until its actual closure. External pinned readers cause a bounded busy reset failure, retain committed WAL data, restore automatic checkpoint policy, and permit retry. Normal reset uses RESTART; optional/final space reclamation uses TRUNCATE.
- Indexing service stop methods await the captured worker's exit and clear restart timers. Worker stop closes its database explicitly, including embedding, and stops its captured inference child. After a 2-second grace, fallback closes a separate shutdown admission flag and waits at most 5 more seconds for native quiescence before awaiting termination. It never terminates an active SQLite call; a stuck call produces a reported failure instead. The separate shutdown flag cannot be undone by a concurrently releasing maintenance gap.
- `before-quit` stops service startup/maintenance timers and new admission, stops and joins services/readers, drains admitted main work, requests a final background TRUNCATE when the owner is active and cleanup succeeded, then closes the primary database. If cleanup cannot complete, it reports the limitation and preserves SQLite recovery files. Normal W2 startup leaves the checkpoint owner unstarted and the library in DELETE mode.

Verification (kept scoped to the changed backend and integration):

- `npm run test:wal`: **16 passed in 1.46 seconds** in the final run (under 2 seconds including the Electron launcher). Tests use actual SQLite connections/threads/processes for short-read overlap, an owned held transaction, partial passive results with busy=0, external pinned readers, WAL reset/reuse/truncation, queued writes, late workers, crash/restart policy, reader-service contracts, and native-call shutdown. Controlled clocks cover cadence, coalescing, growing WAL despite full passive progress, injected `SQLITE_IOERR`, deadlines, and confirmed closure. Separate drain/queue tests cover failure cleanup, shutdown admission, nested work, shared-queue context, and detaching write-triggered maintenance timers from an active writer permit.
- The measured fixture contains **256 rows with 1 MiB of synthetic payload**. An intentionally held reader produced a **65 ms maintenance gap**, with the main heartbeat's maximum gap **15.5 ms** while a direct write waited for admission. This is a small coordination fixture, not a replacement for the earlier 161 MiB storage/write benchmark.
- `npm run test:indexing`: **18 passed**. `npm run test:thumbnails`: initially **75 passed, 1 failed, 1 optional Python skip**. The sole failure was a source-extraction assertion expecting the old ungated indexing/IPC syntax; it was updated to execute the real admitted batch. Only that affected case was rerun, **passing in 0.29 seconds** with the other 35 service cases intentionally filtered out. No production thumbnail failure remained.
- `node scripts/storage-settings-smoke.cjs . --maintenance`: **passed in 1.7 seconds**, using real main/preload/current production renderer in a disposable, hidden profile. It first asserts default DELETE startup, then explicitly enables WAL only in that fixture through test-only harness exports. It verifies an actual queued tag-save IPC while Settings remains usable, the progress reader, coordinator-owned reset, and actual `before-quit` cleanup: primary and checkpoint connections closed, final WAL bytes zero. The reset gap was under 1 ms in the final run; renderer refresh heartbeat maximum was 11 ms. Existing cached-chart/error/retry/theme checks also passed; the injected ENOTDIR error is expected. No production IPC was added for testing.
- `node scripts/database-wal-package-smoke.cjs dist/w2-maintenance-fixture/app.asar dist/w1-backup-acceptance/win-unpacked/Orbit.exe`: **passed in 0.36 seconds** with SQLite **3.51.3**. A focused, current archive fixture verifies coordinator registration, native loading, checkpoint/progress child entry points and the atomic-admission worker thread from `app.asar`, a different working directory, final truncation, and integrity. The cached packager created only this ignored fixture; no dependencies were installed and no installer/full application package was rebuilt.
- Syntax/diff checks passed. Temporary synthetic databases/profiles were removed. No original media, real user library/configuration, schema, native dependency, or renderer source was changed by W2. The renderer build and unrelated renderer/backup/storage suites were not repeated; the changed reader admission is covered by the focused WAL integration case, and the GUI smoke uses Step 3's current built renderer.

At W2 completion, activation, write wakeups, accounting, representative latency/recovery acceptance, and fresh packaging remained for W3; their results are now recorded below. External readers, enormous native statements/transactions, actual disk exhaustion, or stalled OS I/O still cannot be given an unconditional size/time guarantee. Tests cover injected I/O failures and safe recovery rather than destructive disk-full experiments.

Implementation prompt (retained for scope/reference):

```text
Implement W2 of STORAGE_USAGE_PLAN.md after W1 and Step 1's collector core
passes functional tests. Any measured rollback-contention gate carried from
Step 1 remains an explicit release blocker until resolved and retested in W3.
Add the scoped checkpoint service/worker and database-maintenance admission
described in the WAL assessment. Keep production WAL activation disabled
until W3; exercise the feature against temporary WAL fixtures for this step.
Follow W1's process-isolation finding for forcibly cancellable native DB work.

Support passive checkpoints, progress/sidecar diagnostics, coalesced requests,
and escalation to an acknowledged reader gap followed by RESTART. Cover all
library connections and DB entry paths: main IPC/internal tasks, indexing
worker status/People/inference handlers, short-lived storage/progress readers,
backup readers, and late/restarted workers. Reuse existing writer drains
without holding queue slots needed by the tasks being drained. Preserve user
pauses. Keep main-thread waits asynchronous, run checkpoint SQL off-thread,
and release all temporary admission/suspension state on failure.

Make stop methods await captured worker exits with bounded fallbacks, close
the embedding connection, and integrate final checkpoint/connection cleanup
into before-quit. Do not rely on a sent pause message or unawaited terminate.
Apply connection-local policy consistently, keep synchronous=FULL, and do not
disable automatic checkpoints until the supervised owner is ready. Implement
owner-crash recovery/degraded behavior so unchecked WAL growth is not possible
merely because the maintenance worker died.

Add Electron-backed tests for several real reader/writer connections, sustained
short reads, a held transaction, busy=0 with partial passive progress, reader
gap/reuse, a deliberately uncooperative external reader, main-loop latency,
queued direct writes, deadlock-free draining, startup/restart races, deadline
and failure recovery, disk/I/O errors, and shutdown. Test real SQLite behavior
as well as deterministic service clocks. Run indexing/thumbnail suites. Record
measured gap duration and confirm no forced main-thread checkpoint was added.
```

### W3: Controlled WAL activation, accounting, and rollout checks

**Implemented and verified, completed 2026-12-15.** Production changes are in `database-policy.js`, `database-write-observer.js`, main startup/configuration, the checkpoint service/worker, worker connection policy, and storage collection/Settings. No native dependency upgrade or application schema migration was added in W3.

- The isolated owner verifies SQLite **3.51.3 or later** and its source ID, checks the library volume, and enables/verifies WAL before the primary connection, renderer, or indexers start. Replacement owners verify the existing mode rather than attempting conversion again. Workers require the existing file, verify runtime/mode, retain FULL durability, and include failed-start cleanup in atomic admission.
- Main and worker writes provide bounded activity hints without extra counting queries. At **1,000 changes**, maintenance can wake early, at most once per **5 seconds**; normal maintenance remains every **30 seconds**. Queued/timer work preserves or detaches admission context as appropriate. The existing 64 MiB/three-tick/60-second escalation defaults remain conservative triggers, not a hard WAL size cap.
- `dbSize = dbFileSize + walSize + shmSize`; App Total adds thumbnails/resources once. Missing sidecars contribute zero. Settings shows the component sizes, retains cached data through refresh/failure, and fixes the previous top-bar double counting. Feature payload bytes remain estimates. Snapshot backup size remains a separate logical estimate.
- Local storage checks cover Windows drive types (including UNC/mapped-network rejection), recognized Linux local filesystems, and local macOS disk/filesystem metadata. Unverified storage does not receive automatic WAL conversion. Existing WAL on unsupported storage is refused rather than silently opened for migrations. Windows paths/runtime are tested here; macOS/Linux native execution was unavailable.

Verification performed with synthetic data only:

| Check | Result |
| --- | --- |
| WAL backend | **21 passed** in 4.04 s; final worker-mode/cleanup regression **2 passed** in 0.30 s with 20 intentionally filtered. The current suite has 22 cases, all exercised across these runs. Covers startup/failure guards, short/held/external readers, owner crash/restart, write wakeups, deadlines, safe thread shutdown, explicit rollback, hard process crash/reopen, and independent backup restore preserving tags, memories, manual People links, and `id`/`media_id` relationships. |
| Storage backend | **15 passed** in 6.75 s, including physical sidecars without a forced checkpoint and the large-library comparison below. |
| Indexing / thumbnails / backups | **18 / 76 / 15 passed**; one pre-existing optional Python integration case skipped. The packaged thumbnail check separately exercised the available real Python helper successfully. |
| Renderer / build | **17 passed** (9 Settings, 8 thumbnail integration). `npm run build` passed with pre-existing lint/browser-data warnings. |
| Hidden Electron UI | Production WAL startup, cached charts, refresh/error recovery, queued tag save, progress reader, all three themes, and final connection closure/truncation passed. No visible windows or real user profile were used. |
| Fresh Windows package | Built `dist/w3-wal-acceptance/win-unpacked` with cached electron-builder 26.15.3, Electron 34.5.8, and the existing rebuilt native module. Packaged WAL/storage/progress/worker policy, backup restore in DELETE/WAL, native thumbnail/Python/FFmpeg helpers, and current renderer assets passed. The same-version hidden Electron harness also passed against the actual packaged `app.asar`, exercising packaged main/preload/renderer code and final shutdown. The final refresh incorporates the last guarded-close fix. No installer was built or installed. |

Both development and packaged checks loaded driver **12.8.0**, SQLite **3.51.3**, source ID `2026-03-13 10:38:09 737ae4a34738ffa0c3ff7f9bb18df914dd1cad163f28fd6b6e114a344fe6d618`.

The **169,054,208-byte (161.2 MiB)** fixture has 2,048 file rows, 2,048 embedding rows, and 513 cache files. On the same fixture, the rollback collector reproduced an **81.7 ms** worst direct-write delay and **81.8 ms** heartbeat gap. With WAL and a synthetic background indexer performing 35 committed batches, 65 measured direct/coordinated writes had maxima of **32.9 ms / 5.0 ms**; the heartbeat maximum during three storage refreshes was **18.0 ms**, versus **32.5 ms** in the indexing baseline. These meet the test's 50 ms write/stall acceptance bounds and resolve the earlier approximately 113 ms measured reader/writer contention gate on this workload. They are bounded fixture results, not a guarantee for every disk or library.

WAL grew to **9,710,872 bytes**; the reset reported **2,357/2,357** frames checkpointed, and a subsequent write reused it at **1/1** frame while retaining physical allocation. Final shutdown truncates it; integrity checks passed. The last collection measured about **12.8 ms** traversal, **1.8 ms** counts, **72.7 ms** dbstat, and **93.6 ms** total child collection. The optional report is in ignored `dist/w3-storage-benchmark.json`.

The final refreshed package matched the current main, policy, checkpoint service, and worker helper sources exactly; its native WAL check passed in **1.55 s**. The final packaged-archive UI/shutdown check passed in **3.12 s**, with an **11 ms** refresh heartbeat maximum, zero visible windows, and zero final WAL bytes. Its initial retries timed out because the normal local-server port was occupied (`EADDRINUSE`). The test harness now uses its own ephemeral port; production port handling and the existing process using that port were left untouched.

Verification limits: the standalone executable's pre-bootstrap debugger harness could not establish its Node context and was removed. Packaged native/backend paths were tested with the packaged executable, and packaged main/preload/renderer behavior with the established hidden harness and matching Electron runtime. No visible/manual installer launch, real ML model download, macOS/Linux native package run, destructive disk-full test, or user-library access was performed. An interrupted package refresh after the usage cutoff was resumed; broad passing suites were not repeated.

Safe rollback:

1. Fully quit Orbit and close any external SQLite reader/editor using the library. Keep the database and any existing sidecars together; never delete WAL/SHM to reclaim space.
2. With Orbit closed, set `"databaseJournalMode": "delete"` in the profile's `data/config.json` (normally under Electron userData). Preserve the other configuration fields.
3. Relaunch. The controlled startup worker converts and verifies DELETE before the primary/indexing connections open, then exits. If another connection prevents conversion, startup reports failure rather than claiming success. FULL durability and ordinary automatic checkpoints remain enabled.
4. To opt in again, fully quit, set the value to `"wal"` (the default), and relaunch on supported local storage. Use snapshot backups or a completely closed database for external copies/restores. The downloaded Places database is outside this policy. [SQLite WAL guidance](https://www.sqlite.org/wal.html)

Implementation prompt (retained for scope/reference):

```text
Implement W3 of STORAGE_USAGE_PLAN.md after W1, W2, and Step 1's functional
collector checks pass. Resolve/retest any recorded rollback-contention gate
using WAL before release. Steps 2 and 3's scheduler/cache IPC and Settings
workflow already use W2's shared maintenance admission; preserve that integration
and recheck their behavior under the WAL workload. Connect the owner's coalesced
wakeup to substantial write activity and tune maintenance thresholds with the
representative load rather than adding a full-library polling query.
Enable and verify WAL during controlled primary-database startup, before
workers start, with a patched-runtime guard and a working checkpoint owner.
Keep FULL durability, existing writer barriers, and the Places resource
database unchanged. Handle conversion failure without reporting false success.

Include physical .db/-wal/-shm bytes in storage accounting as specified, add
the optional component fields, and update consumers/tests without double
counting. Do not checkpoint just to display usage. Verify read-only worker
startup and snapshot backups, and document supported local storage and safe
rollback to DELETE with other connections drained/closed.

Run all affected backend/renderer tests and build. Exercise sustained indexing
plus browsing/tag saves, forced reader overlap and gap recovery, maintenance
worker crashes, clean shutdown, crash/reopen recovery, and backup restore in
disposable profiles. Check integrity and preservation of user-created tags,
memories, and manual People data in fixtures. Verify the native module and all
new worker paths in a packaged build. Record SQLite runtime/source versions,
checkpoint backlog/growth/reuse, storage totals, main-loop and database-request
latencies, and any unavailable checks. Do not declare the WAL route complete
while a prerequisite or starvation-recovery gate remains unverified.
```

## Verification and completion criteria

- Run `node scripts/storage-usage.test.cjs` once the Electron-backed test entry point exists. Do not rebuild native modules for system Node.
- Run `npm test -- --watchAll=false --runInBand --runTestsByPath src/components/SettingsView.test.js` for the new renderer coverage, then `npm run build`.
- Run `npm run test:indexing` if the integration touches coordinator/writer lifecycle behavior, and `npm run test:thumbnails` if thumbnail service behavior changes. Avoid unrelated pipeline edits merely to make collection work.
- In a disposable Electron profile, verify a result appears after startup with Settings closed, opening Settings reads it immediately, automatic updates continue, manual refresh overlaps safely, and navigation, previewing, window controls, and a tag save stay responsive throughout. Use fake-clock tests for the hour interval rather than waiting an hour manually.
- Record fixture sizes, database/directory/query phase timings, and baseline-versus-refresh heartbeat/write latency. The acceptance gate is no new sustained main-loop stall or SQLite busy-timeout freeze attributable to storage collection; investigate latency spikes rather than relying solely on total scan speed.
- Check packaged worker resolution and `better-sqlite3` loading using a disposable fixture. The existing `scripts/thumbnail-package-smoke.cjs` requires a win-unpacked build and tests thumbnails; a renderer build or that thumbnail smoke alone does not validate this new worker. Add a focused storage package check if necessary, and report when no packaged build was available.
- For the WAL route, add a focused Electron-backed `scripts/database-wal.test.cjs` entry point and run it alongside `npm run test:indexing` and `npm run test:thumbnails`. Confirm the actual runtime includes the upstream fix, backup fixtures contain uncheckpointed committed data, and sustained owned-reader overlap recovers through the maintenance gap. Confirm external pinned readers time out safely without data deletion or a blocked UI.
- Verify disabling automatic checkpoints on all writable connections only happens with a ready supervised checkpoint owner, and that owner failure has a tested recovery/degraded path. Check main-thread automatic-checkpoint latency as well as manual checkpoint placement.
- Verify WAL-backed storage totals include physical sidecars once, and distinguish retained allocation from uncheckpointed frames. Check clean exit and crash recovery without assuming a nonempty WAL is unfinished or unsafe to retain.
- Confirm the storage-only route makes no journal-mode/schema changes. The WAL route may change only the primary database's mode through W3's verified startup path. In both routes, confirm no original-media traversal, no overwritten successful snapshot on refresh failure, and no unrelated working-tree changes.

Initial planning verification: source, package scripts, lockfile, loaded Electron/SQLite version, and upstream SQLite guidance were inspected; the disposable assessment experiment passed and its fixtures were removed. W1 implementation verification and resolved failures are recorded in W1 above. The remaining storage/WAL steps retain their own implementation gates.
