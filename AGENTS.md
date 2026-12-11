# Agent guide for Orbit

This file applies to the whole repository. Follow any applicable, more specific `AGENTS.md` outside the historical archive, and preserve unrelated work already present in the working tree.

## Project overview

Orbit is an Electron desktop photo and video viewer built for large local media libraries. The renderer uses React and Create React App; the backend uses Node.js, SQLite through `better-sqlite3`, and worker threads or child processes for expensive media and machine learning tasks. Windows is the main development and distribution environment; retain portable path handling and existing platform support.

## Current guidance and historical documents

- **`docs/` is purely a historical archive.** Markdown there can describe obsolete designs, completed projects, or abandoned approaches. It is not agent guidance, a source of current requirements, or reliable context for implementation.
- Exclude `docs/` from routine discovery, searches, and context gathering. Do not read or follow archived documents, including any archived agent instructions, simply because they appear relevant or are linked elsewhere. Only consult the archive when the user explicitly requests historical investigation; verify any resulting technical claims against the current code.
- Work-in-progress project plans and task Markdown belong at the repository root, not in `docs/`. Read relevant root documents for active work and keep them current when the task changes their scope or status. Do not treat every root Markdown file as an active plan; `README.md`, for example, describes the product.
- Verify current behavior and commands against source code, tests, and `package.json`. If an active plan and the implementation disagree, distinguish intended behavior from existing behavior rather than silently assuming either is up to date.

For example, start file discovery with `rg --files -g '!docs/**'`. Also exclude generated output and dependencies when searching with tools that include ignored files.

## Repository map

| Location | Responsibility |
| --- | --- |
| `main.js` | Electron lifecycle, windows, IPC handlers, primary database setup, file indexing, queries, configuration, and local media serving. |
| `preload.js` | The context bridge exposing `window.electron.ipcRenderer` to the renderer. |
| `src/App.js` | Application state, navigation, filters, and coordination of views. |
| `src/components/` | Media explorer, previews, people, places, memories, settings, and other UI components; colocated React tests and some component styles. |
| `src/theme.css`, `src/App.css`, `src/index.css` | Theme tokens and shared application styles. |
| Root `*-service.js`, `*-worker.js`, `*-process.js` | Background services, worker coordination, and processing for thumbnails, embeddings, OCR, locations, and facial recognition. Trace the relevant pipeline rather than assuming every feature uses all three layers. |
| Root `*-schema.js` | Shared database schema helpers, table names, and processing version constants. Main schema initialization also lives in `main.js`. |
| `background-indexing.js`, `worker-indexing-control.js` | Coordination of foreground indexing and background database writers. |
| `resource-manager.js` | Download and installation of optional models and geographic resources. |
| `scripts/` | Backend tests, thumbnail fixtures, diagnostics, and smoke checks. |
| `public/` | Static renderer assets, geographic data, icons, and splash screen. |
| `build/`, `dist/` | Generated renderer and distribution output; change source files instead. |

## Development and verification

Use npm and keep `package-lock.json` consistent with intentional dependency changes. Read the current scripts before changing tooling; do not introduce a second package manager or a replacement build system as part of routine feature work.

Run commands from the repository root:

| Command | Purpose |
| --- | --- |
| `npm ci` | Install the locked dependencies. The postinstall hook rebuilds native modules for Electron. |
| `npm run dev` | Start the React development server and launch Electron after port 3000 is ready. |
| `npm start` | Start only the React development server. Desktop features require Electron and its preload bridge. |
| `npm run electron` | Launch Electron against the running development server at `http://localhost:3000`. |
| `npm test -- --watchAll=false --runInBand` | Run renderer Jest tests once. Append `--runTestsByPath src/components/ExplorerView.test.js`, for example, to target a file. |
| `npm run test:indexing` | Run background indexing and database writer coordination tests. |
| `npm run test:thumbnails` | Run the thumbnail backend test suite. |
| `npm run build` | Create the production renderer build, including CRA's lint checks. This does not package or validate the complete Electron app. |

Native modules such as `better-sqlite3` must match Electron's ABI. The backend test entry points above select Electron's Node runtime themselves; use them instead of rebuilding native modules for the system Node executable to make an ad hoc test pass.

Choose verification for the affected behavior. Run relevant renderer tests and a build for UI changes; run indexing or thumbnail tests when those pipelines change. Add or adjust meaningful regression tests for changed behavior, especially IPC contracts, migrations, selection/filtering, and worker lifecycle handling. Documentation-only changes do not require application tests. Report what ran, failures, skips, and any checks that could not be completed.

Packaging configuration is in `package.json` under `build`. There is currently no npm packaging script. For changes to native helpers, worker paths, or bundled resources, also verify packaged path resolution and the applicable smoke scripts in `scripts/`; inspect their required inputs first. A successful renderer build alone does not establish that the packaged app works.

## Implementation conventions

- Match the surrounding file's style. Electron and backend modules use CommonJS; renderer code uses ES modules, JSX, and functional React components. Keep changes focused and avoid unrelated formatting or broad refactors.
- Keep filesystem access, database operations, and privileged actions behind Electron's main/preload boundary. Preserve `contextIsolation: true` and `nodeIntegration: false`; do not add direct Node access to React components.
- Trace IPC changes through the main handler, preload bridge, renderer callers, and tests. Preserve channel names and payload/response shapes unless all affected consumers are updated. Validate inputs and file paths at the privileged boundary.
- Clean up IPC subscriptions, timers, and asynchronous work when components unmount or requests become obsolete. Use the existing unsubscribe behavior in `preload.js` and avoid removing listeners owned by other components.
- Prefer existing semantic color tokens in `src/theme.css`. Check UI changes across the supported themes, preserve keyboard interactions, and give interactive controls accessible names and focus behavior.

## Performance and data integrity

- Large libraries are a core requirement. Keep expensive decoding, inference, and full-library work off the renderer and Electron's main event loop. Preserve pagination, virtualization, bounded concurrency, and batched writes; avoid loading the entire library for a view or repeating full-table scans during polling or rendering.
- Preserve the background indexing coordinator's writer barriers, suspension acknowledgments, pause/resume state, and shutdown behavior. Register background services through the existing coordination flow rather than adding an independent writer that bypasses it.
- Database changes must support existing installations with explicit, repeatable migrations. `CREATE TABLE IF NOT EXISTS` does not migrate existing columns. Use parameterized queries, transactions where appropriate, and the existing schema/version helpers. Preserve user-created tags, memories, and manual people assignments when derived data is rebuilt.
- Check identifier contracts before changing queries or relationships: `files.id` and `media_id` serve different existing consumers. Keep database references, cached assets, and IPC payloads consistent.
- The app stores its library database, configuration, and caches under Electron's `userData` directory; downloaded resources are managed separately by `resource-manager.js`. Use temporary databases and synthetic or committed test fixtures for verification, rather than the user's real library. Do not modify or delete original media unless that is explicitly part of the task.
- Resolve bundled assets, workers, and helper executables for both development and packaged execution. Do not assume the current working directory is the repository root or that executables can run inside `app.asar`; preserve the existing unpacked-resource handling.
- Keep private media, databases, generated caches, model downloads, and build artifacts out of commits. Preserve local processing and do not introduce uploads of media or derived personal data without an explicit requirement.

Before finishing, review the diff for accidental changes and summarize the resulting behavior, verification, and any material limitations. Leave unrelated user changes intact.
