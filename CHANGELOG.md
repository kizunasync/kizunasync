# Changelog

All notable changes to this project are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html). The npm, Swift, and Kotlin packages version in lockstep.

## [Unreleased]

### Fixed

- Fixed a CI cache that lost the Linux addon between builds on `develop`.

## [1.0.0-rc.1] - 2026-12-30

### Added

- Tested release retries with missing, changed and extra files across all nine assets and checked npm publication under the rc tag.
- Tested a rejected update followed by an accepted insert under the same key, with a readable row or a tombstone on the next pull.
- Added verified reads of retained Storage versions to the native Rust HTTP adapter and shared its recovery tests with JavaScript.
- Added paginated attachment history and verified downloads of retained Supabase Storage versions in JavaScript and Expo.
- Reported the Storage Versioning setting for each attachment bucket the CLI could inspect.
- Added a test that kills two syncing clients repeatedly and compares every acknowledged write with Postgres.
- Added a footer link to turn analytics off outside the consent region, and a notice when an opt-out signal was honored.
- Added `llms-full.txt` with the Markdown of every published docs page.
- Tested the browser client in Chromium, Firefox and WebKit, and through a killed browser.
- Ran the Kotlin and Swift client tests inside Android emulators and an iOS simulator.
- Tested the published npm packages with npm, pnpm, Yarn, Bun and Deno on Linux, macOS and Windows before a release.
- Documented which versions work together, what a major version keeps stable, and the supported runtimes.
- Tested earlier releases against each new client and SQL pack, in both directions, before a release.
- Reported triggers and policies whose `current_user` test a pushed write gets past.
- Added `attachment_removable`, which tells a device whether it may delete a Storage object.

### Changed

- Checked the Android process again after the first engine report and ran the Expo iOS simulator on Intel first.
- Rechecked indexes after sync added distinct values, counting repeated filters on one column only once per query.
- Clarified when an upgrade downloads all rows and showed how to reopen a pending write in an Android test.
- Verified the prebuilt XcodeGen archive and used it to generate the iOS example in CI.
- Checked that retrying a refused insert generated one nonempty key and pushed it once.
- Clarified when JavaScript write events arrive and which configuration checks run on the JVM.
- Updated Vite, Shiki, Ajv, and compatible Rust dependencies.
- Updated the action that installs Cargo tools to v2.91.12.
- Tested twenty simultaneous Kotlin wake requests with a suspended sync and verified that exactly one follow-up ran.
- Verified the Android build tool against a pinned checksum and updated Turso blob conversions for Rust 1.101.
- Pinned the CLI and client install examples to the same release and identified the candidate on the website and in the agent guide.
- Moved the Expo iOS release build to Apple silicon and delayed simulator startup until compilation finished.
- Used direct row lookups for integer keys beyond the exact range of JavaScript numbers.
- Kept advertising cookies off everywhere, and analytics off for visitors who send Global Privacy Control or Do Not Track.
- Asked coding agents to suggest a GitHub star after a verified setup.
- Added the site name to share card titles.
- Kept the live demo out of search results.
- Sped up `kizunasync lint` 14 times and `kizunasync upgrade --reapply --dry-run` 22 times on a local database.
- Shared one connection between the reads of a command, which halved `kizunasync status` and `kizunasync doctor` on a distant database.
- Widened the Expo peer ranges to SDK 59 and React Native 0.89.
- Raised the minimum Node version for developing the repository to 22.18.0 or 24.11.0.
- Updated the JavaScript toolchain to Bun 1.5.0, TypeScript 7.1, Next.js 16.5.3 and mermaid 13.
- Showed the website's headline and the demo's first screen before their scripts run.
- Answered repeated local reads from memory, so a filtered read of a 10,000-row table takes under 0.1 ms instead of 10 ms.
- Raised the Kotlin floor of the Kotlin libraries to 2.2.
- Let `kizunasync upgrade --yes` move a project that an older release installed to the current SQL pack.
- Checked the website's feedback rate limit without scanning every visitor on each request.
- Updated the Rust dependencies, including reqwest 0.13, keyring-core 1.1, napi 3, jiff 1 and toml 1.
- Dropped the libdbus requirement for building the CLI on Linux.
- Raised the Node.js floor to 22.12.
- Re-read a live query only when its own table changes.
- Named the changed tables on the `LOCAL_CHANGED` event, and on `localChanged` in Swift and `LocalChanged` in Kotlin.
- Shrank the browser engine's download from 2.8 MB to 2.2 MB.
- Raised the lowest supported @supabase/supabase-js to 2.45.4.

### Fixed

- Fixed a crash when the Expo example drew its Android tab icons on launch.
- Made the Android Expo test wait for the app to launch and confirm that the same process opened the Rust engine.
- Restored fast filtered reads after a table shrank or earlier filters filled the index slots.
- Blocked publication if a release file was missing or empty or if the Swift archive failed its checksum.
- Kept all Inspector links and React tabs visible on narrow screens and increased the contrast of selected tabs in the React and Vue examples.
- Clarified that the inspector returns the first 500 waiting writes and counts the entire queue.
- Kept the inspector’s queue, depth and sync state consistent when another client committed during a snapshot.
- Prevented writes with unsupported return columns, including a JavaScript insert chained directly to an invalid `select()`.
- Blocked releases when GitHub lost a runner and retried the Expo iOS build on Intel after the first attempt.
- Explained how to check whether a migration applied when `sync` could not verify its result.
- Corrected the dry-run output, connection choices, exit codes and test instructions in the setup and operations guides.
- Kept older clients out after a key or bucket change when a later `sync --add` requested a lower schema version.
- Pinned the published TLA+ Tools 1.8.0 archive and kept failed downloads from replacing the cached model checker.
- Kept a cancelled Kotlin sync from recording a success or clearing the retry backoff.
- Let the native examples save todos offline without credentials, kept their writes separate from synced data and preserved drafts when a save failed.
- Kept Swift subscriptions active across concurrent restarts and preserved pending Swift and Kotlin sync requests when a run ended.
- Preserved a committed insert when a later delete rolled back and kept stale updates out of new rows that reused a key.
- Pinned the CLI in the npm guide, Expo example and website preview to the matching package version.
- Rejected push replies with conflicting outcomes before changing the local queue.
- Applied the caller’s timestamp to every row of a filtered write, even during an overlapping sync.
- Prevented queued updates and aborted deletes from restoring rows missing from a fresh snapshot.
- Stopped paginated pulls immediately when the session changed or the server required a reset.
- Kept Swift and Kotlin sync attempts from stalling after a monitor restart, a wake or a cancelled checkpoint read.
- Preserved rejected offline edits in the `columns` field of each `rejections()` entry until dismissal.
- Made the Swift stall test wait for the stalled state instead of a fixed delay.
- Removed the lock and marker files that `createTempDatabase().remove()` left behind.
- Refused a quoted column name and a spaced nested group in a filter clause, which matched the wrong rows.
- Decoded numbers written with an exponent in filter clauses.
- Ran a write once when the leading browser tab changed while it was on its way.
- Fixed a device keeping its own value after a retried push when somebody else had changed the row in between.
- Fixed the later of two quick edits losing on a device whose clock runs ahead.
- Fixed `arrayUnion` dropping repeated members an array already held.
- Refused a push whose `hlc` stamp could never be compared.
- Told the other tabs that the leading tab closed in Firefox, so one takes over at once.
- Started a sync within a quarter of a second of a wake that arrived while an attempt was failing.
- Sent a bucket set right after a refused one.
- Refused a poll interval no timer can hold, and honoured request deadlines above 24 days.
- Stopped `useRejections` and `useOverwrites` from reading the journal again after they were released.
- Fixed rows that stayed on devices after a key change or a `TRUNCATE` made in SQL.
- Fixed deleted rows that stayed on devices when the bucket value had gone through an empty text and null.
- Fixed stale rows after a table was removed from sync and added again.
- Fixed a delete missed by a pull that ran while old tombstones were being removed.
- Fixed a delete missed when it followed a device's first insert into a table.
- Refused attachment keys with a `.` or `..` segment on Swift and Kotlin, which reached another object of the project.
- Stored the session of a large upload before its first chunk on Swift and Kotlin, so an app that is killed resumes it.
- Started a large upload again on Swift and Kotlin when the server drops its session between two chunks.
- Ended a resumable upload whose server offset moves back and forth instead of repeating it for ever.
- Recorded a message and a code for uploads that lose the network on Swift and Kotlin.
- Kept canceled uploads from spending the attempt budget on Swift and Kotlin.
- Left attachments that are synced, orphaned or evicted alone when `retry` or `cancel` names them, and kept a stopped one stopped after `cancel`.
- Kept the recorded contract of every synced table when `kizunasync init` runs again.
- Refused a bucket-column change in `kizunasync init` that would have left the changelog under the old labels.
- Kept application tables owned by a `kizunasync` role when Kizuna Sync is removed.
- Refused read-write sync for tables with a deferrable primary key.
- Fixed the removal of triggers on tables with a dot in their name.
- Fixed the removal of the config row of a table whose name ends in a dot.
- Sorted nulls first in a descending local read, as Postgres does, unless `nullsFirst` says otherwise.
- Sorted a column that mixes types as `jsonb` does: text, numbers, booleans, arrays, objects.
- Compared numbers by value in local filters, so `1` matches `1.0` and integers beyond 2^53 stay distinct.
- Matched line breaks in `like` and `regexMatch` patterns.
- Refused JSON paths such as `meta->>color` in local filters, sorts and projections, which read as missing columns.
- Kept an incremented value a number whenever it fits 64 bits, in any order of writes.
- Reported a local database that another process holds as `STORE_BUSY`, which can be retried.
- Kept every double exactly as the server wrote it.
- Stopped native clients from leaving a folder in the system's temp directory when their process was killed.
- Found, updated and deleted a row by a text key the server stores in uppercase.
- Rejected a call on a closed Node.js or Bun client with `ENGINE_UNAVAILABLE` instead of an error without a code.
- Refused a native `apply` whose members have the wrong type instead of dropping them.
- Found the Kotlin client in a version catalog that names it by `group` and `name`, and ignored commented-out dependencies.
- Kept `supabase/config.toml` valid when `init` met an unusual spelling of its `[api]` table.
- Kept the Node and Bun process alive when a `pull` or `push` callback threw synchronously or returned no promise, and left the queued write in the queue.
- Read the token `supabase login` stores on Windows.
- Fixed the types of the npm package in TypeScript projects on `nodenext` module resolution, where its exports came out as `any`.
- Kept a cached attachment file that a queued row still needs when its path was spelled another way.
- Refused an unusable `regexMatch` pattern on every read and write, even when no row reached it.
- Stopped raising `LOCAL_CHANGED` after a pull that changes no row.
- Fixed the offline test example for Swift and Kotlin, which left out the required remote.
- Warned about deleted row keys on pull-only tables too.
- Finished a purge when a `kizunasync` role belongs to another login.
- Shipped the R8 rules JNA needs, without which a shrunk Android app failed to build or to open its database.
- Kept syncing when one row holds a value the client cannot read.

### Security

- Required manual release retries to use the original tag and commit and a numeric build ID.
- Updated the CLI to zbus 6.10.0 and limited two maintenance exceptions to the reviewed dependency chains in 1.0.0-rc.1.
- Limited the size of a demo todo and the number of refused writes per visitor.
- Built the published packages without a shared cache and tied each release job to the checked commit.
- Refused requests to the local inspector from another host name.
- Deleted the pre-upgrade copy of the database on reset.
- Verified the database server's certificate in the supabase commands the CLI starts.
- Built the pooler connection from checked parts of the linked project's file.
- Hid the password of every connection string form in output and in the process list.
- Required the project ref or host name to purge a remote database.
- Withheld overwritten values from readers who never wrote the row.
- Stopped one idle client from holding back changelog compaction.
- Limited a row key to 2,600 bytes.
- Asked the server before deleting an attachment's Storage object.
- Opened downloaded files with an inert type in the browser.
- Refused to send one user's writes under another user's session.

## [0.3.0-alpha.1] - 2026-12-16

### Added

- Added `openReactNativeDriver` in `kizunasync/react-native` for bare apps that link the UniFFI Turbo Module.
- Required confirmation of the original database name and origin for Turso pilot IndexedDB stores that retained only a short hash.
- Added an option to reopen a browser replica only on its recorded origin and storage backend.
- Checked Android package names, native libraries and Gradle checksums before signing a mainline release.
- Added a dark KizunaSearch banner below the homepage hero and captured its desktop and mobile layouts.
- Added README badges for the npm package and the new Kizuna Sync agent skill.
- Added support for Supabase CLI v3 projects that use `config.jsonc` or `config.json`.

### Changed

- Ran Rust, WebAssembly and Apple builds in parallel and reused the same run’s XCFramework for the Expo simulator.
- Indexed long string lists in local `IN` queries and reused table matchers across migration files.
- Avoided duplicate outbox reads for small atomic batches and skipped tombstone lookups for unchanged rows.
- Reduced the website and demo icon font download to 3,932 bytes for the current glyph set.
- Removed two unused Turso libraries per architecture from the Android engine package and reduced its size by 61%.
- Updated `@noble/hashes` to 2.5.0 for faster attachment sync and removed a Metro import warning.
- Switched opt-in JavaScript diagnostics to the existing console logger. Kept log levels local to each client and removed a deprecated dependency.
- Updated the JavaScript workspaces, Supabase CLI to 3.6.0 and Turbo to 2.11.14. Matched the native dependencies to Expo SDK 58.1.
- Made Turso the default local engine in the 0.3.0 alpha and kept the original Android coordinates for regular releases.
- Updated Turso to 0.8.4 and refreshed the Rust dependencies. Kept the browser clock patch and the original marker for existing replicas.
- Updated eight pinned GitHub Actions for builds, artifact transfers and the Supabase CLI.
- Integrated the Turso engine and Expo SDK 58 with the changes on `develop`.
- Updated the JavaScript, Rust, and Kotlin dependencies and carried migration approvals through to Supabase CLI 3.5.0.

### Fixed

- Ordered file picks across tabs even when a slow read delayed the import.
- Preserved the order of imports, resets and later writes and released downloads that lost their queue entry.
- Gave each in-memory browser client its own worker and outbox.
- Kept failed attachment deletions available for retry when Expo or the browser refused storage access.
- Updated the WebAssembly declarations to explain which database a pending call flushes.
- Waited for pending imports before reset and protected shared files from earlier browser and Expo versions.
- Retried failed attachment cleanup without interrupting pulls or hiding verified downloads.
- Required the worker to check attachment ownership before vacuum changed a queue entry.
- Isolated Expo imports and downloads by database and checked the content hash before replacing a file.
- Honored the SQLite header’s logical page count when verifying padded databases after a checkpoint.
- Separated new browser attachment files by replica and protected restored references during vacuum and reset.
- Coordinated attachment cleanup across tabs and made reset wait for pending downloads to release shared files.
- Allowed migration retries when a shortened WAL and the checkpointed database still yield the same pages.
- Rejected stale WAL overlays and verified saved rows after interrupted schema upgrades.
- Retired OPFS initialization records before accepting edits and protected concurrent downloads of identical files.
- Updated the Expo and browser guides to explain how Turso opens existing replicas and reports storage failures.
- Verified committed WAL frames or their checkpointed pages before resuming a native Turso migration.
- Protected offline edits from stale OPFS import records and recovered interrupted imports on both browser backends.
- Hid attachment previews after sign-out and removed abandoned downloads unless another attachment still used the file.
- Indexed overwrite history to avoid scanning the full journal on each conflict.
- Aligned the bare React Native export with the packaged driver and made Expo tests independent of module load order.
- Kept downloads available on first open and during simultaneous token refreshes for the same account.
- Corrected the npm README link to the Turso migration guide and checked its links against the website routes.
- Protected pending edits when a native migration resumed without its WAL and when browser imports used SQLite URI filenames.
- Isolated IndexedDB replicas by full name, limited persistence errors to the affected engine and recovered interrupted OPFS schema upgrades.
- Kept pending attachment downloads within the session that started them and prevented competing tabs from stranding a cache repair.
- Prevented duplicate overwrite entries and notifications when a table registration triggered a refresh.
- Preserved native error codes during asynchronous Expo startup and surfaced failed opens in the example app.
- Removed duplicate schema entries from Supabase JSON and JSONC configurations during deprovisioning.
- Included the Turso notices in native npm packages and invalidated cached Rust tests when protocol fixtures changed.
- Fixed table lookup for names inherited from JavaScript objects, including `constructor`.
- Rejected negative high-water marks and duplicate holes when encoding cursor tokens.
- Excluded the Node loader from Hermes and browser bundles and shipped the missing Android ProGuard rules.
- Documented the Android API 26 requirement and Expo configuration before the first native build.
- Limited two RustSec maintenance exceptions to the reviewed checksums and dependency paths for the pilot and this alpha.
- Ran Swift and Kotlin binding tests with the offline remote before checking the HTTP build in CI.
- Isolated manual retry tests from automatic sync and clarified which events still trigger sync when polling is off.
- Kept download deadlines active until the file arrived and recognized Supabase Storage errors inside Expo responses.
- Fixed resumable upload retries in JavaScript and Rust. Added destination and offset checks and kept direct JavaScript uploads create-only by default.
- Allowed time for two cold database opens in the Expo integration test on shared CI runners.
- Kept automatic sync from racing the manual sync tests in the Expo, React and Vue examples.
- Switched the CLI’s PostgreSQL connections to the AWS-LC provider supported by Rustls 0.23.49.

## [0.2.7-turso.2] - 2026-12-13

### Added

- Added a Turso prerelease channel for npm, Swift and separate Android artifacts. Checked the staged browser adapter before publishing and refused to replace existing alpha assets.
- Ran `kizunasync deprovision` and `kizunasync jobs` over the Management API with `--project-ref`, and made a purge take `kizunasync` off the Data API exposed schemas before it drops the schema
- Added the FAQ, the comparison with alternatives, and the client library comparison to the docs
- Added the `/compare` capability matrix, the home FAQ, and a share image, canonical URL, and title for every website page

### Changed

- Used a local data URL to test browser cache repair with the runtime’s own fetch implementation.
- Added a Gradle stack trace to the Android example build so CI records the cause of packaging failures.
- Corrected the Android package names and documented which native bindings Expo SDK 58 and the React Native Turbo Module use.
- Separated the 50 ms local call check from shared Linux disk latency and verified that disk writes stayed queued during a blocked pull.
- Documented how to check browser storage access before upgrading and what to do if both backend records are missing.
- Accelerated SHA-256 checks on supported devices and removed a redundant file sync and rename from native HTTP downloads.
- Limited two RustSec maintenance exceptions to the locked Turso and UniFFI dependencies in this alpha. Kept vulnerability checks in place.
- Updated the Rust lockfile to replace yanked crates and address advisories in certificate verification, Tokio, URL parsing, JSON and cryptographic utilities.
- Replaced the shared native and browser SQLite backends with Turso 0.8.3, with native migration snapshots, integrity checks, and imports from the previous browser OPFS/IndexedDB layouts.
- Upgraded the Expo integration and example to SDK 58 and added a native Expo Modules API 2.0 host for the Rust engine. Native database paths remain compatible with existing installations.
- Added the typed `KizunaSyncFfi` Swift product used by the Expo host and native Expo build gates.
- Added Android APK checks for the freshly built engine and 16 KB alignment; local Maven overrides now cover app runtime dependencies too.
- Updated rustls to 0.23.46 to address RUSTSEC-2026-0346 through RUSTSEC-2026-0349.
- Updated the Expo example to Uniwind 1.12.2 to fix circular web component imports.
- Showed the bare `npx kizunasync` command in the website hero and wrote the wordmark as Kizuna Sync
- Updated the Expo peers for SDK 58 and allowed React Native 0.88.

### Fixed

- Moved the Expo podspec into the npm package’s `expo` directory so the React Native CLI found the Turbo Module on iOS.
- Gave the Android example a 2 GiB Gradle heap so it could package the native libraries for all three architectures.
- Verified queued and cached attachments in JavaScript, repaired damaged files on Expo and the web, and stopped stale transfers after sign-out or cancellation.
- Fixed the React Native podspec tests on Macs with Ruby 2.6.
- Closed the staging file before a download adapter replaced it on Windows.
- Fixed an Expo Android hang on the first checkpoint by keeping UniFFI polls off the native callback thread.
- Kept automatic pushes from draining the outbox during local write assertions on slow runners.
- Passed confirmed migration pushes and history repairs to Supabase CLI v3 when it could not prompt on a terminal.
- Recognized the Turso Android client in Gradle scripts and version catalogs during CLI discovery.
- Fetched historical rows after a table registration changed and replayed pending edits over the new snapshot.
- Verified managed attachment bytes and protected transfers and cleanup against retries, cancellation and session changes.
- Preserved pending edits when native files went missing, browser permissions changed or a migration stopped midway. Refused ambiguous storage and skipped redundant writes on clean reads.
- Stopped the demo and the examples from stalling when the visitor's session is replaced, and reaped only idle demo visitors

## [0.2.6-alpha.3] - 2026-10-07

### Added

- Imported the project from Inksquad
