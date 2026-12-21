---
title: Rust engine
description: How a React Native client reaches the Rust core over UniFFI, what Expo web runs, and what happens when neither artifact resolves.
status: stable
docType: reference
library: expo
pageKind: guide
audience: app-developer
---

# Expo: Rust engine

On iOS and Android, Expo apps call the Rust engine through the [Expo Modules API](https://docs.expo.dev/modules/overview/) and [UniFFI](https://mozilla.github.io/uniffi-rs/). Bare React Native apps can use the [Turbo Module](#bare-react-native) directly. On Expo web, Metro bundles a dedicated worker that runs the engine as WebAssembly. The client selects its engine on first use. All three paths share the query builder, scheduler, rejection journal and attachment queue.

## Selection

`kizunasync.engine` names the engine the app client selected. `src/kizunasync.ts` is the one from [Initializing](./initializing.md).

```ts
// src/engine-probe.ts
import { kizunasync } from './kizunasync'

export function logEngine(): void {
  console.log(kizunasync.engine) // 'rust' on Expo web, and on device with the module linked
}
```

In an Expo app on iOS or Android, the client checks two things on first use.

- The native Expo module loads. It ships inside `kizunasync` and autolinks, and the locator that [`openExpoDriver`](./open-expo-driver.md) or [`openOpSqliteDriver`](./open-op-sqlite-driver.md) returns on device carries a `loadNativeEngine` function that loads it, so the `kizunasync` entry point never imports the module and nothing calls it on web. The Expo module and the prebuilt engine it links, described under [iOS and Android](#ios-and-android), reach the binary only through a native build of the app, never through a plain install. Expo Go carries no such build, so it cannot load the Expo module; only a development build (`npx expo run:ios` / `npx expo run:android`, or EAS Build) links one in.
- The driver reports a `databasePath`. The Rust core opens its own Turso connection, so it has to be told which file the app writes through. [`openExpoDriver`](./open-expo-driver.md) reports one on native, resolved by the Expo Modules API 2.0 host on first use, and [`openOpSqliteDriver`](./open-op-sqlite-driver.md) reports one from the `location` it requires.

`kizunasync.engine` reads back `'rust'`, which is its one value. It is a diagnostic, not a switch. Reading it opens the engine, so on a client whose engine cannot open it throws the kept `ENGINE_UNAVAILABLE`.

Once selected, the Expo module carries the whole engine surface: `kizunasync.on()` fires from the device events it forwards the same way it does on every other runtime, so `useQuery`, `useSyncStatus`, `useRejections`, and the inspector ring stay current on React Native. `dispose()` unsubscribes that listener and shuts the engine down.

## Bare React Native

If your app links the `RnUniffi` Turbo Module without Expo, import `openReactNativeDriver` from `kizunasync/react-native`. Pass the absolute path to the database file, including the filename. For an existing app, use the same path you supplied through the directory and name in `openOpSqliteDriver`. The Rust engine needs exclusive access to that file.

```ts
// src/driver.ts
import { openReactNativeDriver } from 'kizunasync/react-native'

export function createDriver(databasePath: string) {
  return openReactNativeDriver(databasePath)
}
```

Pass the result as `driver` to [the app client](../javascript/initializing.md). A blank path throws immediately. The client loads the module on first use, so rebuild the native app after installing or upgrading the package. Supply your app's own connectivity and foreground signals if you use them. The bare driver loads no Expo modules.

## iOS and Android

The Expo Modules API 2.0 host links a prebuilt `kizunasync-ffi` library, so the app project needs no Rust toolchain. Both platforms pin that library to the version of `kizunasync` itself. On iOS it is the `KizunaSyncFfi` product of the Swift package `https://github.com/kizunasync/kizunasync-swift`, which `pod install` adds through React Native's `spm_dependency` helper and Xcode fetches at build time. It requires iOS 16 or later, which every Expo SDK 58 or 59 app meets because Expo's own floor is iOS 16.4. On Android it is `com.kizunasync:kizunasync` and its `kizunasync-engine` dependency from Maven Central, built for `arm64-v8a`, `armeabi-v7a`, and `x86_64`. [Installing](./installing.md#native-engine) lists the same sources from the app's side.

## Expo web

On Expo web, [`openExpoDriver`](./open-expo-driver.md) returns the [browser driver](../javascript/create-web-worker-driver.md). The worker runs the Rust engine as WebAssembly and opens the local Turso database. For a new store it prefers OPFS and can use IndexedDB if OPFS is unavailable. With Web Locks, it reuses the recorded backend for an existing store. Without Web Locks, the default driver opens a private memory store and any new edits disappear on reload. If another context holds the database, the worker retries for about 1.8 seconds before reporting `STORE_BUSY`. Expo web requires no cross-origin isolation headers.

If a Turso pilot database in IndexedDB retained only a hash of its name, `openExpoDriver` cannot confirm the replica. It passes only `wasmUrl`. On web, call [`createWebWorkerDriver`](../javascript/create-web-worker-driver.md#reopen-a-known-replica) directly with the original database name, a Metro-compatible `wasmUrl` resolver and `existingReplica`. Use the original origin and the `indexeddb` backend. Omit `existingReplica` for the initial import of a legacy SQLite database.

That driver carries the engine rather than a SQL connection, so the first condition does not apply to it: there is no Expo module to link. The second holds, and the driver meets it by reporting the `name` passed to it as its `databasePath`. `kizunasync.engine` reads `'rust'` on Expo web, and it cannot fall back, because the worker owns the store and the driver itself exposes no SQL methods to reach it any other way.

Tabs share one engine: every tab on a database races for a [Web Lock](https://developer.mozilla.org/en-US/docs/Web/API/Web_Locks_API) named after it, the winner runs the worker, and the others send their calls to the winner over a `BroadcastChannel`. When the leading tab goes away, one of the waiting tabs is promoted and starts a worker behind the transport the client already holds.

## When neither condition holds

There is nothing to pin and nothing to fall back to. The client's first engine call fails with a typed `TEngineError` whose code is `ENGINE_UNAVAILABLE`, and its message names what is missing. Building the client does not throw, so `src/kizunasync.ts` loads in Expo Go too. The client keeps that error: every later engine call rejects with it, a hook shows it as its error state, and sync health reports it as the last error.

A driver with no `databasePath` reports that the Rust engine cannot open the same database the app writes through. On iOS and Android, the other messages name one of four causes:

- The binary does not register the Expo module, which is the case in Expo Go. The message names the native rebuild with `kizunasync` installed, which a JavaScript reload cannot substitute for.
- The native host links an older engine binary. The Turso identity check requires a rebuild against the matching native artifacts.
- Native initialization fails. The message carries the storage, backup, or integrity error.
- The locator carries no `loadNativeEngine`, as with a locator object the app builds itself. The message asks for a `kizunasync/expo` driver, which links the React Native module, and notes that a JavaScript reload cannot load a native module.

The first three messages come from the React Native module through the driver's `loadNativeEngine`. No environment variable changes any of these outcomes.

Expo web has no rollback to ask for. The browser driver carries the engine and exposes no SQL methods of its own. The transport is therefore the only route to those rows. A store the worker cannot open fails the client rather than degrading it. [Project status](../../getting-started/status.md#engine-selection) records the current maturity of each path.

## Notes

Attachments leave the choice open. Both artifacts mount the same queue over the engine's own store. The client raises the missing-ports refusal when it is built, before it chooses an artifact.

[Drivers and the TCK](../drivers-and-tck.md#engine-selection) covers the same selection from the driver's side, including what a store swap has to keep for the engine to stay correct.

## Related reference

- [Open the Expo driver](./open-expo-driver.md)
- [op-sqlite driver](./open-op-sqlite-driver.md)
- [Initializing](./initializing.md)
- [Drivers and the TCK](../drivers-and-tck.md)
