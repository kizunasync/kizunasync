<h1 align="center" style="display: flex; align-items: center; justify-content: center; gap: 12px;">
  <img src="../../../branding/mark-dark-rounded.png" width="40"/>
  <span style="margin: 0; font-size: 1.2em;">Browser conformance lane</span>
</h1>

The wasm engine, proven in Chromium, Firefox and WebKit. `run-corpus.html` builds the `@kizunasync/web` driver and drives the golden client corpus and the query parity vectors through its `engineTransport`, the same seam `packages/core/src/conformance/transport-client.ts` drives through the N-API addon under Bun. Playwright then adds the obligations that only exist in a browser.

| Spec | What it asserts |
| --- | --- |
| `corpus.spec.ts` | Whole executable corpus through the worker transport: 50 passed, 0 failed, 1 skipped, no page error |
| `parity.spec.ts` | Every query parity vector agrees with the TypeScript oracle; oracle carries no duplicate name |
| `multi-tab.spec.ts` | Follower tab calls answered by the leader; promotion with its own worker when the leader closes; a closing tab announced to the others |
| `fallback.spec.ts` | Both no-OPFS shapes (method absent, private-mode `SecurityError`) reach `relaxed-idb` at relaxed durability; an OPFS that exists and fails with any other error fails the open with `STORE_UNAVAILABLE` and creates no IndexedDB store |
| `durability.spec.ts` | Default path is `opfs-sahpool` at full durability; a row written before close is read back after reopen |
| `crash.spec.ts` | A browser killed in the middle of a run of writes keeps every write whose call had returned, three times in a row |
| `turso-migration.spec.ts` | A database of an earlier version is imported from OPFS and from IndexedDB with its pending edits, also after an interrupted import; two diverging copies are refused |
| `two-databases.spec.ts` | Two databases on one page use separate OPFS files and keep only their own rows |
| `busy.spec.ts` | A second worker on a held store retries and then fails loud, rather than falling back to IndexedDB silently |

`demo.spec.ts` belongs to the demo lane; see below.

## Get started

```bash
bun run cargo:wasm
bunx playwright install chromium firefox webkit
bun run --filter @kizunasync/web test:browser
```

To run one browser, or one file in it, call Playwright from this package:

```bash
bunx playwright test --project=firefox multi-tab
```

The lane sits outside the Turbo `test` pipeline: it needs a browser and a built engine. `bun test` in this package stays on `src/**`, so these `*.spec.ts` files never run without Playwright. Package `type-check` compiles this directory as well as `src`.

## Never run one project twice at once

Playwright clears a project's `outputDir` when a run starts. A second invocation of the same project deletes the trace the first is still writing, and the first fails in `browserContext.close` with `ENOENT` on a `.network` file even though every assertion passed.

CI runs one invocation. Locally, do not start a lane while another is running. Give an ad-hoc loop its own output directory:

```bash
bunx playwright test --project=chromium --output=/tmp/pw-loop/$i --reporter=list
```

## Two lanes

`playwright.config.ts` holds a hermetic lane and a demo lane. They are not interchangeable.

The hermetic lane is a browser plus the glue on disk. `test:browser` runs it once in each browser, as the projects `chromium`, `firefox` and `webkit`, and ignores `demo.spec.ts`. The `browser` job in `ci.yml` runs the three projects on machines of their own.

The demo lane drives `apps/demo` in Chromium, which signs in anonymously, stages a fixture-owned row, and syncs both panes before render. It needs the local Supabase stack and the repo-root `.env` / `.env.local` demo keys. The `db` job in `ci.yml` downloads the glue from `js-engine`, installs Chromium, writes those keys from `supabase status`, and runs `bun run --filter @kizunasync/web test:browser:demo`. `KSYNC_DEMO_LANE` keeps the demo's dev server out of the hermetic job.

## Test-only machinery

The hermetic specs take `test` from `browser-test.ts`. WebKit gives an ephemeral context no OPFS, as Safari does in a private window, so there the fixture opens a persistent context. On macOS every persistent WebKit context shares one storage folder, so the fixture clears the origin before and after each test.

`?opfs=absent`, `?opfs=off` and `?opfs=failing` wrap `globalThis.Worker` so the spawned worker is a blob module that takes OPFS away, or makes it fail, before importing the real entry. Playwright's `page.addInitScript` never reaches a dedicated worker's global, and the worker URL is built inside `worker-driver.ts`. The wrapper buffers messages across its dynamic import so the driver's `open` is not lost. None of this exists in shipped code. `refuse-opfs.ts` carries the three shapes and why the first two are not one.

Corpus cases use private in-memory stores and distinct names so they share neither locks nor channels. The `two-databases.spec.ts` test checks isolation between OPFS databases, and `durability.spec.ts` checks persistence after reopening a store. The demo reload test verifies that data survives a page load in the `db` job.

Everything that closes an engine awaits the driver's teardown through `whenClosed()`, which settles once the worker is terminated. That lets reopen happen in the same page without racing the outgoing worker for the store it still holds.

## Related

- [`@kizunasync/web`](../README.md)
- [`apps/demo`](../../../apps/demo/README.md)
- [`@kizunasync/protocol`](../../protocol/README.md)
