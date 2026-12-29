<h1 align="center" style="display: flex; align-items: center; justify-content: center; gap: 12px;">
  <img src="../../branding/mark-dark-rounded.png" width="40"/>
  <span style="margin: 0; font-size: 1.2em;">@kizunasync/web</span>
</h1>

The Kizuna browser driver runs the Rust engine as WebAssembly in a dedicated worker. Turso stores the local database in OPFS or IndexedDB. The package also supplies connectivity and OPFS attachment adapters.

Pass `createWebWorkerDriver(name)` to `createKizunaSync` from `kizunasync`. Expo web uses this driver too. Native Expo apps use the Turso module in `kizunasync/expo`.

## Install

This workspace is private. Apps install the `kizunasync` package and import it as `kizunasync/web`.

```bash
npm install kizunasync@1.0.0-rc.1 --save-exact
```

`kizunasync/web` depends only on `kizunasync`. The published package carries the wasm-bindgen output under `src/wasm/`. In this checkout `bun run cargo:wasm` generates all four files; the two committed ones are `src/wasm/kizunasync_wasm.d.ts` and `src/wasm/kizunasync_wasm_bg.wasm.d.ts`. `kizunasync_wasm.js` and `kizunasync_wasm_bg.wasm` are build output, ignored by `.gitignore` and rebuilt by the `js-engine` job. Your bundler has to handle `new URL('./worker.ts', import.meta.url)` and the worker's own wasm URL. Vite does this automatically; no `optimizeDeps` entry is needed. Where the bundler leaves the wasm URL alone, pass `wasmUrl` to `createWebWorkerDriver`: a URL, or a function the driver calls when the worker spawns, so a driver built during a static render never resolves it.

## Exports

| Name | Returns | Description |
|------|---------|-------------|
| `createWebWorkerDriver(name)` | `IWebEngineDriver` | Store locator carrying the Rust engine for `name`, in a dedicated worker over OPFS or the relaxed IndexedDB fallback. Building it starts nothing |
| `createWebConnectivity()` | `IConnectivity` | `navigator.onLine` + `online`/`offline` events. SSR-safe. The driver already hands it to the app client as `platformPorts.connectivity` |
| `createWebFileStore()` | `IFileStore` | Content-addressed OPFS attachment store under `kizunasync-attachments/`. Building it touches no storage; the first operation opens the directory, and where OPFS is missing every operation fails with `STORE_UNAVAILABLE` |

## Get started

```ts
// src/kizunasync.ts
import { createKizunaSync, defineConfig } from 'kizunasync'
import { createRpcRemote } from 'kizunasync/supabase'
import { createWebWorkerDriver } from 'kizunasync/web'
import { supabase } from './supabase-client'

const config = defineConfig({ tables: { todos: { sync: 'read-write' } } })

export const kizunasync = createKizunaSync(createWebWorkerDriver('kizunasync-todos.db'), createRpcRemote(supabase), config)
```

Full wiring: [`examples/todo-react/src/kizunasync.ts`](../../examples/todo-react/src/kizunasync.ts) and [`examples/todo-vue/src/kizunasync.ts`](../../examples/todo-vue/src/kizunasync.ts).

## How the driver carries the engine

`IWebEngineDriver` is an `IStoreLocator`, so `createKizunaSync` accepts it. It names the database in `databasePath` and carries an `engineTransport`, which `createKizunaSync` reads first. The page opens no database of its own: reading around the engine's back would read a connection the engine does not own. Local reads go through the app client's query API.

Building the driver starts nothing, so the app client can live at module scope. The tab joins the election, and spawns the worker if it wins, on the app client's first engine call. The driver also carries `createWebConnectivity()` as `platformPorts.connectivity`: the app client's sync loop and `useSyncStatus` follow it unless you pass your own `connectivity`. The foreground signal stays with `createSupabaseKizunaSync`, which wakes the loop when the page becomes visible again.

There is no rollback and nothing to select. A store the worker cannot open fails the client with a typed error. A store another browser context holds arrives as `STORE_BUSY`.

## Storage and durability

A new replica normally uses OPFS. The worker can use IndexedDB if the browser lacks synchronous access handles or denies the directory request with `SecurityError`. A replica already in IndexedDB stays there when OPFS becomes available. If the store is busy, the worker retries for about 1.8 seconds before reporting `STORE_BUSY`. Neither backend requires cross-origin isolation.

To reopen a committed Turso replica, pass `existingReplica` with its original origin and backend to `createWebWorkerDriver`. A mismatch or missing replica stops the open. Omit this option on a first install and when importing a legacy SQLite database. See [Existing browser databases](../../docs/operations/turso-migration.md#existing-browser-databases) before changing the name or clearing storage.

After opening the store, check `driver.durability`. OPFS reports `'full'` and IndexedDB reports `'relaxed'`. A private memory store reports `'none'`. This can happen without Web Locks or when the browser refuses the OPFS directory with `UnknownError` on a fresh open. Use `:memory:` to select temporary storage explicitly. Writes in memory disappear when the tab closes.

## One engine per database, not per tab

Every tab on a database races for an exclusive Web Lock named after it. The winner starts the worker and serves the others over a `BroadcastChannel`. Followers spawn no worker and open no database.

When the leading tab closes or its worker dies, the lock is released and a waiting tab is promoted. It starts a worker behind the same transport object the client already holds, so the client is never rebuilt. A tab the user closes posts `leader-closed` on `pagehide`, so a follower can promote without waiting out the close timeout. A call no leader has taken yet is re-posted to the newly announced leader and still runs exactly once; a call a leader already accepted waits for its answer and fails with `ENGINE_UNAVAILABLE` only when that leader says goodbye without answering, or when leadership changes again and the hand-over budget passes with no answer.

Without `navigator.locks`, the default driver keeps a private memory store. Passing `existingReplica` requires Web Locks and a matching persistent store.

Bun tests cover the transport protocol, election, follower handover, and worker runtime against a scripted worker. The real browser round trip lives in the Playwright suite under `conformance/`, which runs in Chromium, Firefox and WebKit and also kills each browser while it writes.

## Related

- [Vite guide](../../docs/getting-started/vite.md)
- [Vanilla JavaScript guide](../../docs/getting-started/vanilla-js.md)
- [kizunasync/web reference](../../docs/reference/javascript/create-web-worker-driver.md)
- [Media and attachments](../../docs/attachments/media-and-attachments.md)
- [`@kizunasync/core`](../core/README.md)
- [Browser conformance](./conformance/README.md)
