---
title: Turso migration and recovery
description: Upgrade existing local stores to Turso, preserve offline data, and verify native artifacts before release.
status: alpha
docType: reference
audience: contributor
---

# Turso migration and recovery

The `0.2.7-turso.2` alpha uses Turso 0.8.3 for the local store on native
clients and in the browser. Supabase still handles remote sync. You can keep
the SQL pack installed by `0.2.6-alpha.3`. Only the version labels in the pack
changed. Leave the existing migration history in place.

## Choose a compatible client

| Platform | Exact dependency |
| --- | --- |
| JavaScript, browser, Expo and React Native | `npm install --save-exact kizunasync@0.2.7-turso.2` |
| Swift | [kizunasync-swift](https://github.com/kizunasync/kizunasync-swift), exact version `0.2.7-turso.2` |
| Android | `com.kizunasync:kizunasync-turso:0.2.7-turso.2`, which brings in `com.kizunasync:kizunasync-engine-turso:0.2.7-turso.2` |

The npm tag is `turso`. Rebuild the app and deploy the worker, WASM and
storage adapter together. On Android, remove any direct dependency on the
regular client or engine when you switch coordinates. The two channels
contain the same class and native library names.

Before the first open, stop other writers and preserve a copy of the replica,
its sidecars and its attachment directory. Record the account, database name,
checkpoint, pending edits and queued transfers. Test an offline reopen on a
copy before rolling out the upgrade.

## Existing native databases

Keep the database path and application identity unchanged. Expo resolves the
same `Documents/SQLite/<name>` on iOS and `files/SQLite/<name>` on Android through
its native module, without opening expo-sqlite.

The first open proceeds in five steps.

1. Takes an exclusive migration lock at `<database>.kizunasync-turso.lock`.
2. Copies the original database and any WAL, SHM, and rollback journal into
   `<database>.kizunasync-pre-turso/`. A SHA-256 manifest verifies every file.
   The source is checked again before the snapshot is committed. Snapshot
   files and directories are flushed before the directory is renamed.
3. Refuses an unfinished SQLite rollback journal. Recover that database with
   the previous application's SQLite engine first.
4. Opens the existing SQLite-format data with Turso, applies the existing
   schema upgrades, and runs `PRAGMA integrity_check`.
5. Atomically records `<database>.kizunasync-turso-v1` only after success.

A failed copy, busy migration lock, invalid marker, corrupt backup, or failed
integrity check refuses the open. It does not replace the database with an empty
one. A completed snapshot is never overwritten on retry. Incomplete temporary
snapshots are not treated as completed backups. Close every previous app version
and any external SQLite writer before upgrading. The migration lock coordinates new Kizuna instances only.

On subsequent opens, the engine checks the marker contents and the main
file before Turso can create a database. A committed image must have a valid
SQLite header, whole pages and enough bytes for the header's page count when
the change counters agree. A missing or zero-length main beside a marker,
snapshot or populated sidecar stops the open. A new path without evidence of
a previous replica can initialize normally.

Rows, outbox order and in-flight flags, atomic batch membership, cursor strings,
client identity, HLC, rejection/dead-letter/overwrite journals, pushed IDs,
persisted pull pages, attachment paths, and TUS offsets remain in their existing
tables. Attachment bytes are not moved or deleted.

## Existing browser databases

The worker imports the previous `sqlite-wasm-vfs` OPFS pool or relaxed IndexedDB
blocks, preserving the legacy namespace. It copies the OPFS data and committed
WAL into `turso-v1/`, leaving the original pool intact. IndexedDB imports are
copied into a separate Turso database. Both backends record source lengths and SHA-256 digests before the copy. A retry resumes only if the source still matches and the destination is a matching prefix. A readiness marker follows
schema and integrity checks. All initialization and acknowledged RPC writes
await persistence. An IndexedDB failure is returned as `STORE_UNAVAILABLE`.

Web Locks prevent concurrent writers. Contention is retried and then reported
as `STORE_BUSY`. An existing IndexedDB fallback remains authoritative when a
browser later gains OPFS. A placement record prevents an existing OPFS database
from silently becoming an empty fallback after permissions change. Divergent
populated backends and unfinished rollback journals fail with recovery guidance.

The browser uses a custom worker-local Turso I/O adapter with synchronous OPFS
handles or an IndexedDB persistence boundary. It does not use the Turso JavaScript
SDK's shared-memory worker. No COOP/COEP headers are required. Turso's internal
temporary-database clock requires the narrowly documented
[vendored WASM clock patch](../../vendor/README.md).

The worker keeps a separate record of the chosen backend. If the placement
key disappears, it can recover the choice from that record or a single
unambiguous image. A damaged marker, conflicting records or missing access to
the selected store returns `STORE_UNAVAILABLE`. Restore access in the same
browser profile and origin, close the other tab and reopen the same name.
Clearing site data can erase every record an opener needs to recognize the
replica. A browser that reports a volatile `memory` store cannot retain
offline edits across a reload.

OPFS flushes dirty files at durability boundaries. IndexedDB still keeps full
file images in memory and writes snapshots of the files that changed. Test
startup, memory and write latency at the size your app expects.

## Registering tables after a pull

A checkpoint covers the tables a client requested. When a table, primary
key or bucket definition changes, the next pull starts at zero. The same
one-time refresh applies to an older checkpoint with no registration record.
The old mirror remains readable until the last page arrives. The engine
then commits the snapshot and replays queued writes in order. A failed
request restarts that refresh on the next pull. Keep the outbox intact
and allow time for the extra download. Reserve `seedCheckpoint` for a
checkpoint that already covers the configured tables.

## Recovering attachments

Keep the managed attachment directory with its replica. The engine checks
the digest before using a relocated file. If pending upload bytes are
missing, recover the original bytes and retry the job. A cancelled transfer
or a change of account can invalidate a reply while it is in flight.
Reconnect as the same user and inspect the queue before retrying. Vacuum
checks live references and pending edits before removing an orphan.

On native clients, the HTTP adapter writes verified bytes into a private
file that the queue has already opened. The queue checks that the transfer still
belongs to the current session, verifies the file on disk and syncs it before
renaming it into the cache. Existing Rust adapters can keep implementing
`Transfer::download`. The default `download_staged` implementation delegates
to that method.

## Expo SDK 58 and Modules API 2.0

The native host is `KizunaSyncExpo`, implemented with Swift `@ExpoModule`, `@JS`,
and `@Event`, and Android's Modules API 2.0 annotations/compiler plugin. It owns
engine initialization, asynchronous calls, ordered native event forwarding, and
teardown. Observer identifiers stay 64-bit in native code; JavaScript identifiers
use strings/bigints. Browser and SSR imports do not initialize JSI.

The example follows Expo 58's published bundled-module versions: Expo 58.0.13,
React Native 0.88.0, and React 19.3.0. Rebuild a development client. Expo Go and an
OTA JavaScript update cannot install the host or replace the engine binary.
The host checks `store_kind.engine == "turso"` and rejects an old binary.

You can also test locally built artifacts.

- Build the XCFramework and render a local Swift package with
  `scripts/sync-swift-package.sh --local-xcframework`. Set
  `KIZUNASYNC_SWIFT_PACKAGE_PATH` to that package. The new `KizunaSyncFfi` product
  exposes the typed bindings; the bare React Native binary product remains.
- Build the Android AARs, publish `:engine` and `:android` to a local Maven
  repository, and set `KIZUNASYNC_MAVEN_REPO` to that repository. This makes the
  repository exclusive for `com.kizunasync` throughout the app, so a runtime
  dependency cannot silently resolve an older engine from Maven Central.

Keep Supabase auth storage unchanged during an installed-app upgrade. If an app
uses expo-sqlite's localStorage adapter for authentication, transfer that session
separately before removing that dependency. The example already uses SecureStore
on native and AsyncStorage on web.

## Verification and release

The native tests use SQLite fixtures with queued edits, WAL pages and upload
offsets. The browser suite exercises permissions, interrupted copies, tab
handover and reloads in Chromium. The [CI workflow](./ci-cd.md) also checks
Swift and Kotlin bindings, the Expo iOS simulator and Android packages.
An APK check compares the embedded native code across supported ABIs and
checks 16 KB alignment for the 64-bit libraries.

For an installed-app test, queue an edit and an upload, close the old app
and upgrade it in place. Reopen offline and compare the rows, outbox and
bytes. Reconnect, wait for the queue to settle, then download each revision
with a second client and compare its digest. Repeat on the devices and
browsers you support. Chromium results alone leave Safari and Firefox
unverified.

## Recovery

Stop the application before copying or restoring database files. Preserve the
current database, all sidecars, attachment files, and the migration snapshot.
Verify the snapshot manifest before using it. Recover a hot rollback journal
with the previous SQLite application against a copy first.

The pre-Turso snapshot contains data only up to the upgrade. Restoring it after
new offline writes would lose those later writes. Export and reconcile current
pending mutations and upload progress before any such rollback. Do not delete
the live WAL or browser `turso-v1` files to make an older version start. Browser
legacy pools remain recovery sources, but they are not updated by subsequent
Turso writes. No automatic downgrade to stale storage is performed.

Restore access or the complete matching file set on a copy first. Check that
the queued edits, upload offsets and attachment digests match your inventory.
If you cannot account for every pending write, stop the rollout and keep
both copies. Reverting the package version alone cannot recover lost bytes.

## Related pages

- [Test offline behavior](./test-offline-behavior.md)
- [CI and CD](./ci-cd.md)
- [Expo installation](../reference/expo/installing.md)
