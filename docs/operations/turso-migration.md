---
title: Upgrade and recover local data
description: What an app update does with the database on a device, what to check before a rollout, and how to recover data when an upgrade stops.
status: stable
docType: reference
audience: app-developer
---

# Upgrade and recover local data

An app update keeps the database on the device. The new version opens the same file or browser store, with its rows, queued writes, rejections, and uploads, and sync continues from the same position. This page covers the upgrade of a database written by `0.2.6-alpha.3`, which stored it with SQLite, to [Turso](https://github.com/tursodatabase/turso), the local store of every later release. It also covers recovery on every platform.

The database in your Supabase project has its own upgrade, [`kizunasync upgrade`](../cli/upgrading.md). [Versions and compatibility](../resources/compatibility.md#upgrade-a-live-app) gives the order of the two.

## Before you roll out

Install the same release on every platform. Rebuild native apps, and deploy the worker, WASM, and storage adapter of a web app together.

An app that uses the `0.2.7-turso.2` test release replaces the Maven coordinates `com.kizunasync:kizunasync-turso` and `com.kizunasync:kizunasync-engine-turso` with `com.kizunasync:kizunasync` and `com.kizunasync:kizunasync-engine`. An app with both sets gets duplicate classes and native libraries.

Before the first open, stop other writers and preserve a copy of the replica, its sidecars and its attachment directory. Record the account, database name, checkpoint, pending edits and queued transfers. Test an offline reopen on a copy before rolling out the upgrade.

## Existing native databases

Keep the database path and application identity unchanged. Expo resolves the same `Documents/SQLite/<name>` on iOS and `files/SQLite/<name>` on Android through its native module, without opening expo-sqlite.

On the first open, the engine migrates the replica in five steps.

1. The engine takes an exclusive migration lock at `<database>.kizunasync-turso.lock`.
2. For an existing database, it copies the original files, including any WAL, SHM and rollback journal, into `<database>.kizunasync-pre-turso/`. It verifies each file against a SHA-256 manifest, checks the source again and flushes the files and directories before renaming the snapshot directory.
3. If SQLite left an unfinished rollback journal, the engine stops. Recover a copy with the previous application's SQLite engine first.
4. Turso opens the database, applies any schema upgrades and runs `PRAGMA integrity_check`.
5. Only after these steps succeed does the engine atomically record `<database>.kizunasync-turso-v1`.

Close every previous app version and any external SQLite writer before upgrading. The migration lock coordinates new Kizuna instances only. If the lock is busy, a copy or integrity check fails, or the engine finds a damaged marker or backup, it stops without replacing the database. A retry preserves the completed snapshot.

If the snapshot includes a write-ahead log (WAL), the engine checks the live WAL through the last valid commit. It ignores any uncommitted tail. If the live log no longer matches, an older commit can hide newer pages in the main database. The engine compares the pages a reader would see in each database, including committed WAL frames. A shorter log can still be safe when the main file already contains the same changes. If the SQLite header has a valid page count and matching change counters, padding beyond that count does not add pages.

A schema change can alter those pages during an upgrade. In that case, the engine can open temporary copies of the snapshot and live files beside the database to compare the original rows and columns. Allow space for both copies. If the engine cannot verify the committed data, it stops before creating a schema. Recover the matching files together on a copy and verify your pending edits before retrying.

On subsequent opens, the engine checks the marker contents and the main file before Turso can create a database. A committed image must have a valid SQLite header, whole pages and enough bytes for the header's page count when the change counters agree. A missing or zero-length main beside a marker, snapshot or populated sidecar stops the open. A new path without evidence of a previous replica can initialize normally.

Rows, outbox order and in-flight flags, atomic batch membership, cursor strings, client identity, HLC, rejection/dead-letter/overwrite journals, pushed IDs, persisted pull pages, attachment paths, and TUS offsets remain in their existing tables. Attachment bytes are not moved or deleted.

## Existing browser databases

The worker imports the previous `sqlite-wasm-vfs` OPFS pool or relaxed IndexedDB blocks, preserving the legacy namespace. It copies the OPFS data and committed WAL into `turso-v1/`, leaving the original pool intact. IndexedDB imports are copied into a separate Turso database. Both backends record source lengths and SHA-256 digests before the copy. If the copy stops midway, the worker checks that the source still matches and the destination contains a matching prefix. Before Turso writes the schema on OPFS, the worker records the verified source again. If initialization stops at that point, it can rebuild the files awaiting the readiness marker from that same source. The worker marks the replica ready after schema and integrity checks. If publication stops with an empty readiness marker, the worker checks the import records before it retries. Once the browser has recorded the replica’s location, leftover initialization records cannot trigger a fresh import over offline edits. Each engine waits for its own writes to reach storage. An IndexedDB failure returns `STORE_UNAVAILABLE` to callers of that engine.

Keep the exact database name you originally passed to the driver, including any `file:` prefix and URI escapes. The worker uses the original name to find the legacy store and decodes the SQLite filename inside it. New IndexedDB stores and placement records include the full name, so two names with the same short hash keep separate data.

**An IndexedDB replica written by `0.2.7-turso.2` needs its original name.** That release used a short hash and could discard the name after a successful import. If the worker asks you to confirm the replica, use the [known replica example](../reference/javascript/create-web-worker-driver.md#reopen-a-known-replica) with the original name, recorded origin and `backend: 'indexeddb'`. This binds the old store to that name. If you cannot verify the name, stop and recover your records before opening it. A hash match alone cannot identify the owner.

Without Web Locks the default driver uses a private memory store, even if a persistent replica exists. Check `driver.durability` before accepting offline writes. Web Locks prevent concurrent writers. If another tab still holds the lock after retries, the worker reports `STORE_BUSY`. Close the other tab and reopen the same database. An existing IndexedDB fallback remains authoritative when a browser later gains OPFS.

The browser uses a custom worker-local Turso I/O adapter with synchronous OPFS handles or an IndexedDB persistence boundary. It does not use the Turso JavaScript SDK's shared-memory worker. No COOP/COEP headers are required.

The worker records the backend in two IndexedDB databases, `kizunasync-turso-placement-v1` and `kizunasync-turso-history-v1`. If the placement key disappears, the worker can recover the choice from the second record or a single unambiguous image. A damaged marker, conflicting records, two populated backends or lost access to the recorded store cause the open to fail with `STORE_UNAVAILABLE`. Restore access in the same browser profile and origin before retrying. If two copies contain data, preserve and reconcile both.

**Before upgrading a known replica, check storage access in its original browser profile.** If the browser hides OPFS and loses both records, the worker sees the same state as a first install. The default open can then create a fresh IndexedDB store. Releases before 1.0 recorded the choice only once.

For a committed Turso replica, pass its original name and [`existingReplica`](../reference/javascript/create-web-worker-driver.md#reopen-a-known-replica) to every tab. Take the origin and backend from a record your app kept independently. The worker checks that backend under the storage lock, even when the browser lost both placement records. It refuses a missing image, an unfinished preparation or a conflicting record. Close older tabs, restore access, then verify the pending edits and row IDs before writing.

Leave this option off for a first install and for the initial import of a legacy SQLite database. A volatile memory store loses its edits on reload. If you cannot tell which backup belongs to the user, keep all copies intact and stop the upgrade.

OPFS flushes dirty files at durability boundaries. IndexedDB still keeps full file images in memory and writes snapshots of the files that changed. Test startup, memory and write latency at the size your app expects.

## Registering tables after a pull

A checkpoint covers the tables a client requested. When a table, primary key or bucket definition changes, the next pull starts at zero. The same one-time refresh applies to an older checkpoint with no registration record. The old mirror remains readable until the last page arrives. The engine then commits the snapshot and replays queued writes in order. A failed request restarts that refresh on the next pull. Keep the outbox intact and allow time for the extra download. Reserve `seedCheckpoint` for a checkpoint that already covers the configured tables.

## Recovering attachments

Keep the attachment directory with its replica. In browsers and Expo, each database now has its own paths for new uploads and downloads. Existing references still use their original paths.

Older databases on the same browser origin or in the same Expo app could share `content/<sha256>` and `downloads/<sha256>`. One database cannot tell whether another still needs a file for a pending upload or an offline preview. Cleanup leaves these files in place even after a reset. Before erasing them on sign-out, check every database that used the directory and back up any pending uploads. Close older tabs and reopen them on the same version so the worker can check which attachment a cleanup request belongs to.

The engine checks the digest before using a relocated file. If pending upload bytes are missing, recover the original bytes and retry the job. A cancelled transfer or a change of account can invalidate a reply while it is in flight. Reconnect as the same user and inspect the queue before retrying. Vacuum checks live references and pending edits before removing an orphan.

On native clients, the HTTP adapter writes verified bytes into a private file that the queue has already opened. The queue checks that the transfer still belongs to the current session, verifies the file on disk and syncs it before renaming it into the cache. Existing Rust adapters can keep implementing `Transfer::download`. The default `download_staged` implementation delegates to that method.

## Expo SDK 58 and 59 with Modules API 2.0

The native host, `KizunaSyncExpo`, uses Swift `@ExpoModule`, `@JS` and `@Event`, plus Android's Modules API 2.0 annotations and compiler plugin. It initializes the engine, handles asynchronous calls, forwards events in order and shuts the engine down. Native code uses 64-bit observer identifiers. JavaScript uses strings or bigints. Browser and SSR imports do not initialize JSI.

The example uses Expo 58.1.4, React Native 0.88.2 and React 19.3.0. Rebuild the development client because Expo Go and an over-the-air JavaScript update cannot install the host or replace the engine binary. The host checks `store_kind.engine == "turso"` and rejects an old binary.

Before the first Android build, [set the minimum SDK to API 26 or higher](../reference/expo/installing.md#set-the-android-minimum-sdk). If Gradle reports `minSdkVersion 24` at the manifest merge, check the generated project’s `android.minSdkVersion` and rebuild. This failure occurs before the app opens any database.

On Android, the Expo module dispatches UniFFI calls on Kotlin’s I/O dispatcher. Older hosts could hang on the first checkpoint when a native callback resumed its own poll. If the first read stalls, check the installed build before trying to recover the database. Verify that the app can read its outbox, close and reopen offline.

You can also test locally built artifacts.

- Build the XCFramework and generate a local Swift package with `scripts/sync-swift-package.sh --local-xcframework`. Set `KIZUNASYNC_SWIFT_PACKAGE_PATH` to that package. The `KizunaSyncFfi` product exposes the typed bindings. Bare React Native apps can still use the binary product.
- Build the Android AARs, publish `:engine` and `:android` to a local Maven repository, and set `KIZUNASYNC_MAVEN_REPO` to that repository. This makes the repository exclusive for `com.kizunasync` throughout the app, so a runtime dependency cannot silently resolve an older engine from Maven Central.

Keep Supabase auth storage unchanged during an installed-app upgrade. If an app uses expo-sqlite's localStorage adapter for authentication, transfer that session separately before removing that dependency. The example already uses SecureStore on native and AsyncStorage on web.

## What the tests cover

The native tests use SQLite fixtures with queued edits, WAL pages and upload offsets. The browser suite exercises permissions, interrupted copies, tab handover and reloads in Chromium, Firefox and WebKit. The [CI workflow](./ci-cd.md) also checks Swift and Kotlin bindings, the Expo iOS simulator and Android packages. An APK check compares the embedded native code across supported ABIs and checks 16 KB alignment for the 64-bit libraries.

For an installed-app test, queue an edit and an upload, close the old app and upgrade it in place. Reopen offline and compare the rows, outbox and bytes. Reconnect, wait for the queue to settle, then download each revision with a second client and compare its digest. Repeat on the devices and browsers you support. Playwright's WebKit is close to Safari, not Safari itself.

## Recovery

Stop the application before copying or restoring database files. Preserve the current database, all sidecars, attachment files, and the migration snapshot. Verify the snapshot manifest before using it. Recover a hot rollback journal with the previous SQLite application against a copy first.

The pre-Turso snapshot contains data only up to the upgrade. Restoring it after new offline writes would lose those later writes. Export and reconcile current pending mutations and upload progress before any such rollback. Do not delete the live WAL or browser `turso-v1` files to make an older version start. Browser legacy pools remain recovery sources, but they are not updated by subsequent Turso writes. [`reset()`](../reference/javascript/reset.md) also deletes the pre-Turso snapshot and, in a browser, the legacy store the replica was imported from, so take any copy you need before you call it. No automatic downgrade to stale storage is performed.

Restore access or the complete matching file set on a copy first. Check that the queued edits, upload offsets and attachment digests match your inventory. If you cannot account for every pending write, stop the rollout and keep both copies. Reverting the package version alone cannot recover lost bytes.

## Related pages

- [Test offline behavior](./test-offline-behavior.md)
- [CI and CD](./ci-cd.md)
- [Expo installation](../reference/expo/installing.md)
