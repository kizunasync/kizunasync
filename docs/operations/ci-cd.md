---
title: CI and CD
description: The GitHub Actions quality, live Supabase, Rust, native binding, conformance, release, and deployment lanes.
status: stable
docType: reference
audience: contributor
---

# CI and CD

The repository has seven GitHub Actions workflows. Every pull request and every push to `develop` runs `ci.yml`. Pull requests that change Rust sources, dependencies, the toolchain or the proof workflow also run `proofs.yml`. A `v*` tag starts `release.yml`, which runs `ci.yml` with `full: true`, stages the release files, publishes Swift, Maven, and npm, then deploys the website and the demo. `explore.yml` runs the Rust tests once a week with new property cases. `rerun.yml` re-runs failed jobs of `ci` and `release` when every failed or cancelled job except `ok` lost its runner. Maintainers can also start `ci.yml`, `release.yml`, `proofs.yml`, `explore.yml`, and the two deploy workflows by hand.

[Workflows](#workflows) and [Toolchain recorded by the repository](#toolchain-recorded-by-the-repository) are the inventory: what runs, and on which versions. [Bun/Turbo quality job](#bunturbo-quality-job), [Live Supabase database job](#live-supabase-database-job), [Live SQL conformance gate](#live-sql-conformance-gate), and [Rust workflow](#rust-workflow) walk the jobs that prove those lanes. [Release workflows](#release-workflows), [Documentation gates](#documentation-gates), [Deployment state](#deployment-state), and [Service-role key rule](#service-role-key-rule) cover what a tag triggers and the rules every job obeys. [Local commands](#local-commands) reproduces the gates on your own machine.

## Workflows

| File | Trigger | Jobs |
|---|---|---|
| `ci.yml` | Push to `develop`, pull request to any branch, reusable `workflow_call` from `release.yml` with `full: true`, manual dispatch with a `full` boolean input | `changes`, `js-engine`, `js`, `browser`, `db`, `rust-lint`, `rust-test`, `msrv`, `bindings`, `android-engine`, `android`, `android-device`, `expo-android`, `apple-host`, `apple-expo`, `apple-xcframework`, `binaries`, `package`, `installed`, `ok` |
| `release.yml` | `v*` tag push, manual dispatch with `tag` and `run_id` | `guard`, `ci`, `stage`, `swift`, `kotlin`, `npm`, `demo`, `website` |
| `rerun.yml` | `workflow_run` of `ci` and `release` when the run completes | Retries lost runners through the fourth attempt, including a lost `ok` runner. A separate job failure or manual cancellation stops the retry |
| `proofs.yml` | Pull requests that change `crates/**`, `Cargo.*`, `rust-toolchain.toml` or the workflow itself, and manual dispatch | Kani checks cursor holes, clock progress, push retry limits, SQLite file lengths and read windows |
| `explore.yml` | Weekly, Monday at 03:17 UTC, and manual dispatch | `rust-test`: the workspace nextest suite ten times, each on a new property seed |
| `deploy-demo.yml` | Reusable `workflow_call` from `release.yml`, manual dispatch | `deploy-demo`: builds `apps/demo` and uploads it to Vercel |
| `deploy-website.yml` | Reusable `workflow_call` from `release.yml`, manual dispatch | `deploy-website`: builds `apps/website` with the Vercel CLI and uploads the prebuilt output to Vercel |

`ci.yml` cancels an in-progress run when a new commit lands on the same ref, except for a manual dispatch and a `full` run. `release.yml` never cancels an in-progress release.

A `changes` job runs `dorny/paths-filter` against `develop` and emits `rust`, `pack`, `db`, `browser`, `engine`, and `expo`. A `full` input sets every one of those outputs. Jobs that need an artifact download it. `ok` checks the latest result of every selected job and every entry in its matrix through the Actions API. A missing, cancelled or skipped job fails the check if it was selected. A retry keeps earlier successes.

## Toolchain recorded by the repository

| Tool | Declared version | Source |
|---|---|---|
| [Bun](https://bun.sh/docs/installation), workspace | `bun@1.5.0`, with `engines.bun` at `>=1.3.0` | Root `packageManager` and `engines` |
| Bun, workflows | The `packageManager` pin | `.github/actions/setup` and the `installed` job read `bun-version-file: package.json`. No workflow names a Bun version |
| [Node](https://grokipedia.com/page/Node.js) | `^22.18.0 \|\| >=24.11.0` | Root `engines` |
| Turbo | `2.11.17`, with private Cargo task adapters (`kizunasync-cargo` and `kizunasync-napi`) | Root `package.json` workspaces and `turbo.json` |
| Supabase CLI | `3.7.0` | The `db` and `installed` jobs install this version through `supabase/setup-cli` |
| Next.js | `^16.5.3` | Website and sync-inspector dependency |
| Rust | Stable, plus rustfmt, clippy, and `llvm-tools` | `rust-toolchain.toml`, which rustup reads to install all three locally and in CI |
| Gradle | `9.9.4` in the workflow setup, with the committed wrapper for `./gradlew` | `ci.yml` `bindings`, `android`, `android-device`, and `expo-android`, and `release.yml` `kotlin` |
| Android Gradle Plugin | `9.5.3` | Kotlin binding and Android example settings |
| Android NDK | `r30` | `android-engine` in `ci.yml` |
| cargo-ndk | `4.1.2` | `android-engine` in `ci.yml` |
| JDK | `17` | Kotlin build and workflow |
| clang with a WebAssembly target | macOS: a Homebrew LLVM whose `clang -print-targets` lists `wasm32`; Ubuntu: `clang` | Local `bun run cargo:wasm`. `.github/actions/wasm-toolchain` installs the `wasm32-unknown-unknown` target, binaryen, and the lockfile-matched `wasm-bindgen` CLI |
| [binaryen](https://github.com/WebAssembly/binaryen) for `wasm-opt` | Pinned release `version_134.a` from GitHub releases | `.github/actions/wasm-toolchain` downloads and checksums the release archive; `scripts/build-wasm.ts` enforces `MIN_BINARYEN = 116` on the resolved binary |
| [wasm-bindgen](https://crates.io/crates/wasm-bindgen) CLI | Whichever version `Cargo.lock` resolved for the `wasm-bindgen` crate | `.github/actions/wasm-toolchain` reads the version out of `Cargo.lock` and installs that, and `scripts/build-wasm.ts` reads the same line and refuses a CLI that does not match |
| Kani | `0.69.0` | `proofs.yml` |

These versions describe the monorepo and its CI, not consumer requirements.

## Bun/Turbo quality job

The `js` job runs on every `ci.yml` event. It downloads the `js-engine` artifact, which holds the browser glue and `target/debug/libkizunasync_napi.so`. `KSYNC_SKIP_RUST=1` keeps `kizunasync-napi#build` from compiling that addon again. Without a loadable artifact the app client that `createKizunaSync` returns fails with `ENGINE_UNAVAILABLE`.

```bash
bun install --frozen-lockfile
bun run turbo run type-check test build --ui stream --filter='!kizunasync-cargo'
```

The `js-engine` job builds the browser engine and the Linux addon on `ubuntu-22.04` when the cache key for `crates/`, the Cargo manifests, the toolchain, `scripts/build-wasm.ts`, `scripts/lib/icu-data.ts`, and `.github/actions/` misses. A hit restores those files and skips the compile. The job checks the Linux addon, JavaScript glue, WASM binary and browser storage module on every run. It saves a new cache before Rust’s cleanup step removes the addon from `target/`. When the engine is built, the build fails if the Brotli size of `kizunasync_wasm_bg.wasm` is over the budget set in `scripts/build-wasm.ts`.

The three Turbo tasks delegate to workspace scripts:

- `type-check` runs the TypeScript command declared by each participating workspace, and a following step in the same job type-checks the root `scripts/*.ts` against `tsconfig.scripts.json`, which no workspace covers;
- `test` is normally `bun test` in each JavaScript workspace, including the website documentation tests. The `js` job excludes `kizunasync-cargo`, because `rust-lint` and `rust-test` own the Cargo gates;
- `build` runs package and app build scripts, including [Next.js](https://nextjs.org) builds with the flags each app declares.

The same job then runs `bun test ./scripts/`, `bun run lint:js`, and `bun run test:lint-rules`. It checks generated files and protocol citations with `check:gen`, `check:decisions`, `check:cites`, `check:gen-errors`, and `check:gen-rust`. The engine probe confirms that `createKizunaSync` selects the Rust engine in the React, Vue, and Expo examples.

No GitHub Actions workflow runs `check:tla`. To check the [six TLA+ models](../getting-started/status.md#protocol-evidence), run that script manually from `packages/protocol`. The [TLC runner](../../packages/protocol/tools/README.md#run) needs Java 17 or later.

## Live Supabase database job

The `db` job starts the repository's Supabase stack rather than a bare [Postgres](https://grokipedia.com/page/PostgreSQL) service. The tests need Supabase Auth, Realtime, and Storage configuration. They also need the applied migrations and the API-exposed `kizunasync` schema that [SQL pack](../reference/sql-pack.md) documents. Supabase documents the stack itself in [Local development](https://supabase.com/docs/guides/local-development#quickstart). Kizuna adds one installable migration and generated per-project table configuration on top of it. [Local Supabase](../cli/local-supabase.md#2-apply-pending-local-migrations) is the same sequence run by hand. The job runs on Postgres 17, and a `full` run runs it on Postgres 17 and on Postgres 15. The pack's `config.toml` turns the [stack commands](../cli/local-supabase.md#1-start-the-stack) on for local runs, and the job sets `SUPABASE_EXPERIMENTAL_STACK` to `0`, so it runs the classic local stack.

The job:

1. Checks out the repository;
2. Runs the setup action, and installs the `kizunasync-pack` Cargo cache only when `pack` is true;
3. Downloads the `js-engine` artifact;
4. Installs Supabase CLI `3.7.0` through `supabase/setup-cli`, then runs the setup action again so later steps use the pinned Bun;
5. Writes the Postgres version of the run into `major_version` in `packages/supabase-pack/supabase/config.toml` when it is not 17, failing when the line did not change, then runs `bun run db:start`;
6. Polls Postgres at `127.0.0.1:55322` for at most 60 seconds;
7. Fails unless the downloaded artifact placed `target/debug/libkizunasync_napi.so`, which the client kill test needs;
8. Runs `bun run turbo run test --filter=@kizunasync/supabase-pack` with an explicit `SUPABASE_DB_URL`. The package's `test` script sets a 30-second timeout per test (`--timeout 30000`).
9. When `pack` is true, runs `bun run --filter @kizunasync/supabase-pack test:scale` with the same `SUPABASE_DB_URL`. It seeds a 2,000,000-row synced table and writes 1,000,000 synced rows in one transaction. Before that write it commits a small synced write and runs `analyze` on `_change_pending`, so the write starts from the statistics a busy project has, with the queue recorded as empty. It checks that each run numbers every row exactly once with contiguous sequence numbers. It also samples the database backend's private memory during the seed and fails when the peak reaches 200 MiB, once it has read at least ten samples from the stack's database container. The default `test` script never runs these two tests;
10. When `pack` is true, runs `cargo test -p kizunasync-cli --test postgres` with the same `SUPABASE_DB_URL`. This is the one lane where the CLI's DB-first commands execute the SQL they emit against a real pack instead of a `FakeApplier`, covering `init`, `sync`, `status`, `doctor`, `lint`, `jobs`, `upgrade`, and `deprovision`. It fails the job when any of those tests reports a skip;
11. Installs Chromium, writes the repo-root `.env.local` from `supabase status` (`VITE_DEMO_SUPABASE_URL` / `VITE_DEMO_SUPABASE_PUBLISHABLE_KEY`), and fails when that reports no API URL or publishable key;
12. Runs `bun run --filter @kizunasync/web test:browser:demo`, uploading the [Playwright](https://playwright.dev) report when it fails, under a name that carries the Postgres version;
13. Runs `bun run db:stop` even after a failure.

The database suites use `describe.skipIf` for developer machines with no reachable database. The workflow's reachability step fails the job instead, and it names the reason. A local convenience skip therefore cannot pass as a green database job. The CLI's Postgres suite keeps one skip for those same machines. Step 10 reads its own output back, so that skip fails the job here rather than passing.

Steps 11 and 12 are the demo browser lane, and this job runs it. `apps/demo` signs in anonymously, stages a row owned by a user the example migration seeds, and syncs both panes before it renders. Only a runner with the stack up can serve it. The two values the job writes to the repo-root `.env.local` are the URL and the publishable key this run's own stack issued, so the lane needs no secret. The hermetic `conformance` project runs in the `browser` job. `KSYNC_DEMO_LANE` keeps each job to the one dev server it needs.

The `db` job uses `ubuntu-22.04` because the Cargo cache key ignores the Ubuntu version, and programs built on 24.04 do not run on 22.04.

On a `full` run, both jobs also run `bun scripts/test-compatibility.ts`, which tests the releases in use against this build. It takes the five newest releases of `kizunasync` on npm, plus the first stable release of every major version. In `db`, devices on each release and on this build sync with a project that release installed, with the same project after this build's `kizunasync upgrade`, and with a project this build installed. An upgraded project must hold the same database objects as a fresh one. In each `browser` job, this build and then the release open a database that the release wrote in that browser. To run the database part yourself, first build the addon and the CLI with `cargo build -p kizunasync-napi -p kizunasync-cli`. Then name your database container in `KSYNC_DB_CONTAINER`, or put a `pg_dump` at least as new as the server on `PATH`.

## Live SQL conformance gate

`packages/supabase-pack/tests/conformance/corpus-vs-live-sql.test.ts` replays the corpus families its synchronous Postgres harness can model. A family is one recorded transcript that the test replays end to end. The test compares live [`kizunasync.pull`](../reference/sql-pack.md#kizunasyncpull) and [`kizunasync.push`](../reference/sql-pack.md#kizunasyncpush) results with the TypeScript oracle, the in-memory reference server the corpus was recorded against. Before it compares, it normalizes the values that cannot match byte for byte across runs. Those are the owner and table identifiers, and the non-reproducible sequence, [cursor](../resources/glossary.md#cursor), and deletion-time values. The pack defines both functions. The harness reaches them through the [`rpc`](https://supabase.com/docs/reference/javascript/rpc#parameters) call Supabase documents, not through [PostgREST](https://postgrest.org/) table access.

The current allowlist contains 47 replay families:

- 46 pinned `PASS-SEMANTIC`;
- 0 pinned `DIVERGED`;
- 1 pinned `UNSUPPORTED`;
- 0 errors.

The one unsupported case is the held-transaction fencing race that [Fencing and horizons](../sync/fencing-and-horizons.md) explains. A synchronous single-connection replay cannot orchestrate concurrent connections deterministically. It therefore cannot stage that race at all. Four [checkpoint](../resources/glossary.md#checkpoint)-reaping transcripts replay against the real [`kizunasync.reap_tombstones()`](../reference/sql-pack.md#kizunasyncreap_tombstones): `lifecycle/001`, `rebase/004`, and `lifecycle/005` reap through their seeded history, and `lifecycle/006` reaps in the middle of the transcript. The harness ages only the transcript's own tombstones past `_settings.tombstone_ttl_days`, then calls that function. The `CHECKPOINT_EXPIRED` horizon a pull sees is therefore the one the SQL derived. Separate database tests cover the SQL behavior that needs concurrent connections.

Every family is pinned to one outcome rather than checked as pass or fail. A `PASS-SEMANTIC` pin also accepts a byte-identical replay, because byte equality is the stronger result. A regression to divergence fails the gate, and an unsupported case that starts passing also fails it until the allowlist and its rationale are updated on purpose. The aggregate assertion of `46 / 0 / 1 / 0` catches net reshuffling that leaves the total unchanged.

This 47-family live replay is not the full corpus count. `packages/protocol/cases/manifest.json` holds 51 entries: the JavaScript and Rust runners execute 50 and skip 1, blocked on an open entry in [Protocol decisions](../resources/protocol-decisions.md). [Protocol overview](../sync/protocol-overview.md#conformance-boundary) describes what the corpus constrains, and [Test offline behavior](./test-offline-behavior.md#4-replay-the-protocol-corpus) runs the client half of it.

## Rust workflow

`ci.yml` runs for pushes to `develop`, for pull requests, as a reusable `workflow_call` from `release.yml` with `full: true`, and from manual dispatch on any ref, which takes a boolean `full` input (default `false`) that turns on every job regardless of the path filters. The `changes` job emits the six outputs the path-filtered lanes read.

When `rust` is true, `rust-lint` checks formatting, dependencies, code and documentation.

- `cargo fmt --all -- --check` checks formatting.
- `bun run cargo:deny` checks the locked dependency graph. For `1.0.0-rc.1` only, it accepts two maintenance notices. Turso 0.8.4 requires chrono 0.4.46 ([RUSTSEC-2026-0543](https://rustsec.org/advisories/RUSTSEC-2026-0543.html)). UniFFI 0.31.2 requires basic-toml 0.1.10 through Askama ([RUSTSEC-2026-0374](https://rustsec.org/advisories/RUSTSEC-2026-0374.html)). The check fails if a version, checksum, registry or caller in either dependency chain changes. Every other release uses the unmodified policy in `deny.toml`.
- Clippy rejects warnings, `unwrap_used`, `expect_used` and `panic` across the workspace.
- `cargo doc --workspace --no-deps` runs with `RUSTDOCFLAGS=-D warnings` so a broken link or a public item documenting a private one fails the job.

When `rust` is true, `rust-test` runs `cargo nextest run --workspace --features kizunasync-ffi/http --profile ci`, `cargo test --doc --workspace`, and `cargo build --workspace --locked --features kizunasync-ffi/http --bins`, then runs the `kizunasync-conformance` binary.

The property tests of those runs draw from the seed `.cargo/config.toml` pins, so `ci` is repeatable. `explore.yml` runs the same nextest command ten times every Monday, and on manual dispatch, with `PROPTEST_RNG_SEED` set to the run id followed by the round, 0 to 9, so each round draws new cases. Exporting that value as `PROPTEST_RNG_SEED` reproduces a failure locally.

The conformance binary prints `corpus: passed=<n> failed=<n> skipped_steps=<n>` and exits non-zero on any failure. It reports `passed=50 failed=0 skipped_steps=1` for the current manifest, where the skipped step is the pull step whose recorded request is not this client's identity pull.

`msrv` runs when `rust` is true. It installs the exact toolchain named in the root `Cargo.toml`'s `rust-version` and runs `cargo check --workspace --locked --features kizunasync-ffi/http`. A dependency bump that raises the workspace's real minimum supported Rust version therefore fails here, instead of surfacing only on `stable`.

The `@kizunasync/core` suite runs in the `js` job on the addon from `js-engine`. That engine is Rust through the addon, under the rules in [Engine selection](../getting-started/status.md#engine-selection). Without a loadable artifact the app client's first engine call fails with `ENGINE_UNAVAILABLE`, and the client keeps that failure. That suite includes the golden conformance corpus, which the Rust engine answers through the same transport a browser worker speaks.

The local call test holds a remote pull open and gives a write and a query 50 ms each to finish. On Linux runners it opens a database file in `/dev/shm` to isolate the wait for the remote from host disk latency. A separate test uses the ordinary temporary directory and checks that the edit stays readable and queued until the pull finishes, then reaches the test remote exactly once.

`js-engine` builds `kizunasync-wasm` for `wasm32-unknown-unknown` through `bun run cargo:wasm-lint` and `bun run cargo:wasm`. It runs `bun run wasm:smoke` to instantiate the glue and drive the engine. It runs `bun run check:wasm-glue`, which fails when a rebuild changes the `KizunaSyncWasmEngine` block of the committed `kizunasync_wasm.d.ts`. The build [Brotli](https://grokipedia.com/page/Brotli)-compresses `kizunasync_wasm_bg.wasm` at quality 11, prints the byte count beside the budget, and fails when the count is over it.

The check compares only the `KizunaSyncWasmEngine` block. The rest of the declarations is wasm-bindgen's internal symbol table, whose closure indices move with the compiler. The file may therefore change when the toolchain does. The wasm32 Rust target, binaryen, and the `wasm-bindgen` CLI pinned to the version in `Cargo.lock` all come from the shared `.github/actions/wasm-toolchain` composite action. `bun run cargo:wasm` is the same build locally. `scripts/build-wasm.ts` sets the size budget. A local build without binaryen skips both `wasm-opt` and the size check.

`browser` runs when `browser` is true, after `js-engine`, on one machine for each of Chromium, Firefox and WebKit. It downloads the glue, installs its browser through `bunx playwright install --with-deps`, then runs `bunx playwright test --project=<browser>` in `packages/web`. The Chromium machine also runs `bun test ./crates/kizunasync-db/tests/browser-storage.test.mjs`. That lane replays the executable client corpus and the query parity vectors against the wasm engine, through the `@kizunasync/web` worker transport.

The lane also covers seven browser-only obligations. A follower tab calls through the leader tab, and it takes over with a worker of its own when the leader closes. Both shapes that have no [OPFS](https://developer.mozilla.org/en-US/docs/Web/API/File_System_API/Origin_private_file_system) pool reach the `relaxed-idb` store at relaxed durability. The default path reports `opfs-sahpool` at full durability, and it reads a row back after the same database is closed and reopened. Two databases in one page each get the pool and keep only their own rows. A second worker on a held store fails with an error rather than falling back to [IndexedDB](https://en.wikipedia.org/wiki/Indexed_Database_API) in silence. A database of an earlier version is imported with its pending edits. A browser killed in the middle of a run of writes keeps every write whose call had returned.

The lane sits outside the Turbo `test` pipeline on purpose, because it needs a browser and a built glue. When it fails, it uploads the Playwright report of that browser as an artifact.

### Conditional native jobs

`apple-expo` builds the simulator library for the runner's architecture with `bash scripts/build-xcframework.sh --sim-only`. It passes that architecture to `xcodebuild` as `ARCHS` with `ONLY_ACTIVE_ARCH=YES`. After the build finishes, the job boots the simulator, installs and launches the app, and checks that it uses the Rust engine.

`android-device`, `apple-xcframework`, `binaries`, `package`, and `installed` run only on a `full` run.

On a `full` run, `android-device` runs the Kotlin client tests on API 26 and API 35 emulators against the packaged `libkizunasync_ffi.so`. The API 35 emulator also runs the R8-shrunk release build of todo-android. On iOS, `apple-xcframework` runs the Swift client tests and todo-ios in a simulator against the packaged XCFramework. Both native examples must add a todo to a local board, read it back and confirm the queued write. The check uses a separate database and needs no Supabase credentials.

On a full run, `expo-android` installs the release APK of todo-expo on an API 35 emulator. It waits for the main activity to open, then gives the app 60 seconds to report the Rust engine. The check fails if a previous launch left a result or if the process stops or restarts. Ten seconds after the first `rust` result, the test checks the result and process ID again to catch crashes during the first render.

This table lists what each job proves. Android jobs use JDK 17 and the committed [Gradle](https://gradle.org) wrapper. `android-engine` builds one ABI of `libkizunasync_ffi.so` on `ubuntu-24.04`. `js-engine` and Linux `binaries` stay on `ubuntu-22.04` so the addon and the published Linux binaries keep a glibc 2.35 baseline. `db` also uses `ubuntu-22.04` because its Cargo cache must match that baseline. Other Linux jobs use `ubuntu-24.04`. Explicit image versions are used rather than the floating `ubuntu-latest` tag. The Expo iOS job starts on `macos-26-intel`. GitHub runs the first retry on Apple silicon (`macos-26`) and later attempts on Intel. The installation matrix still requires both Mac architectures. The Swift host tests, XCFramework and macOS binaries use `macos-26-intel`. The `installed` job runs the packed npm packages on both architectures.

| Job | Intended check or artifact |
|---|---|
| `js-engine` | Browser glue and the Linux N-API addon, built once per content of `crates/` |
| `js` | Type-check, JavaScript tests, builds, ESLint, generated-output checks, and the example engine probe |
| `browser` | Browser storage tests and the hermetic conformance lane in Chromium, Firefox and WebKit |
| `db` | Live Supabase pack tests and the demo browser lane; scale tests and the CLI Postgres lane when `pack` is true |
| `rust-lint` | `fmt`, `cargo deny`, workspace Clippy, and rustdoc with warnings denied |
| `rust-test` | nextest, doctests, and the conformance binary |
| `msrv` | `cargo check` on the declared `rust-version` |
| `bindings` | UniFFI shape check, `cargo test -p kizunasync-ffi --locked`, Kotlin binding tests, and todo-android host tests |
| `android-engine` | One Android ABI of the engine library |
| `android` | AARs from the prebuilt engine libraries, a local Maven check, Robolectric, and the todo-android APK |
| `android-device` | The Kotlin client tests on API 26 and API 35 emulators, and an offline write and read in the shrunk todo-android release build on API 35 |
| `expo-android` | Expo Android assembly and an APK engine check, for one ABI or, on a full run, for all three with a release launch on an emulator |
| `apple-host` | Swift binding tests and todo-ios host tests |
| `apple-expo` | Expo iOS simulator launch against the framework of the runner's architecture |
| `apple-xcframework` | The XCFramework zip contains three slices for iOS devices (`arm64`), iOS Simulator (`arm64` and `x86_64`), and macOS (`arm64` and `x86_64`). The job runs the Swift client tests in the simulator and checks that todo-ios can save and read a todo offline. |
| `binaries` | Release N-API and CLI binaries for the five platform triples, plus native store tests |
| `package` | The six npm packages, packed once from the `binaries` and `js-engine` artifacts and uploaded as `npm-packages` |
| `installed` | Those tarballs installed and run on Linux x64 and arm64, macOS on Apple silicon and Intel, and Windows |
| `ok` | Requires one completed success per selected job and matrix entry |

### Published npm packages

`package` runs `bun scripts/prepare-npm-release.ts <version> --binaries dist/binaries --smoke` with the version of the root `package.json`, and keeps the tarballs and their `publish-order.txt` for 30 days. `installed` installs no workspace. It runs `bun scripts/test-npm-install.ts dist/npm/tarballs`, which serves the tarballs from a registry on `127.0.0.1` and passes every other package through to npm. Under Node 22.12.0 and Node 24 it uses npm, and under Node 26 it uses npm, pnpm, Yarn with Plug'n'Play, Bun, and Deno. Each one runs the one-shot `kizunasync` command, installs the package into a new project, runs a client through offline writes, a sync, and a reopen, and runs the installed CLI.

On `ubuntu-24.04` the job also passes `--apps` and `--database`. `--apps` type-checks the published subpaths, builds a [Vite](https://vite.dev) app and opens it in Chrome, and exports an [Expo](https://expo.dev) app for Android and iOS. `--database` runs `kizunasync init` and `kizunasync status` from the installed package against a Postgres 17 server.

With path filters, a successful workflow may skip jobs that aren't relevant to a given change. Any N-API, XCFramework, AAR, or APK produced here is a temporary CI artifact, not a public release. Simulator, emulator, and assembly jobs do not serve as evidence of running on real physical devices.

Before `bun run test:swift` or `bun run test:todo-ios` starts the Swift tests, `scripts/check-xcframework-fresh.sh` compares `KizunaSyncFfi.xcframework` with the Rust source. If the framework is stale, rebuild it with `bun run cargo:xcframework`.

The `apple-xcframework` job downloads the prebuilt [XcodeGen](https://github.com/yonaskolb/XcodeGen) archive and checks its SHA-256 digest before unpacking it. It generates the Xcode project and builds the SwiftUI example for the iOS Simulator against `TodoIosCore` and `KizunaSync`.

The `android` job runs `./gradlew :android:testDebugUnitTest` to test `KizunaSyncConnectivityPathMonitor` and `KizunaSyncProcessForegroundSource` on the JVM with Robolectric.

## Release workflows

A pushed `v*` tag runs `release.yml`. The workflow must run from the same tag and commit it publishes, including on a manual retry. `guard` checks out `refs/tags/<tag>` and runs `bash scripts/release-guard.sh "$TAG"`, which writes `version`, `npm_tag`, `prerelease`, and `commit`. `stage`, `swift`, and `kotlin` check out that `commit`, so a branch or a moved tag of the same name cannot replace what `guard` checked. `ci` then runs `ci.yml` with `full: true`.

Before creating the GitHub release, `stage` checks that the run produced five CLI binaries, both Android AARs, the XCFramework archive and its checksum. It rejects missing or empty files and verifies the archive against the checksum. Every run compares all nine published files with the staged copies, including on a retry.

`swift` and `kotlin` publish next. `npm` publishes after both succeed. It publishes the tarballs of that run's `npm-packages` artifact, the files `installed` tested, in the order of `publish-order.txt`, and skips a version npm already has. `demo` and `website` deploy after `npm` succeeds.

A maintainer finishes a stopped release from the same workflow:

| Where it stopped | What to do |
|---|---|
| A runner was lost, or `ci` failed by chance | Use **Re-run failed jobs**. Finished jobs keep their artifacts |
| `ci` found a real defect | Nothing is public. Fix on `develop` and release the next patch version |
| `stage` failed, or any publisher failed for an outside reason | Use **Re-run failed jobs**. Each publisher asks its registry first and skips what exists |
| Only one Maven module appeared | Wait until Central shows it, then re-run. The job publishes only the missing one |
| The original run cannot be re-run | Dispatch `release.yml` from the tag `v1.0.0` with `tag: v1.0.0` and the `run_id` whose `ci` passed. `stage` then checks that the run is the `release.yml` run of that tag push at the commit `guard` approved, and that every job in the full CI run, including `ci / ok`, succeeded |
| A published file is wrong | Release the next patch version, then run `npm deprecate` on the broken one. Never move a tag or replace a release file |
| Someone used **Re-run all jobs** after the GitHub release existed | The files are rebuilt, so `stage` compares them with the published ones and stops if they differ. If no earlier run still holds the original files, release the next patch version |

| Job | Builds | Publishes to | Secrets |
|---|---|---|---|
| `stage` | Release files from the run: CLI binaries, XCFramework zip and checksum, and both AARs | The matching GitHub Release | none beyond `GITHUB_TOKEN` |
| `swift` | The checksum already attached to the GitHub Release | A version tag on `kizunasync/kizunasync-swift`, which is the coordinate [Swift: Installing](../reference/swift/installing.md) gives readers; that package exports the `KizunaSync` and `KizunaSyncEngine` products | `KSYNC_SWIFT_DEPLOY_KEY` |
| `kotlin` | The client and engine AARs through `scripts/build-android-aar.sh --prebuilt` | Maven Central as `com.kizunasync:kizunasync`, which is the coordinate [Kotlin: Installing](../reference/kotlin/installing.md) gives readers, and `com.kizunasync:kizunasync-engine`, which it depends on | `MAVEN_CENTRAL_USERNAME`, `MAVEN_CENTRAL_PASSWORD`, `MAVEN_SIGNING_KEY`, `MAVEN_SIGNING_KEY_ID`, `MAVEN_SIGNING_PASSWORD` |
| `npm` | Nothing. It takes the tarballs `package` packed | npm for the five `@kizunasync/<platform>` packages and then `kizunasync`, the coordinate [JavaScript: Installing](../reference/javascript/installing.md) and [Install](../cli/install.md) give readers | none |

`swift`, `kotlin` and `npm` run in the GitHub environment `release`. To restrict the credentials in the table to that environment, a maintainer runs `bun run release:secrets` from a checkout with the local credentials, verifies publication and removes the repository copies. The command creates the environment if needed. Check these settings before publishing.

- the environment `release` accepts deployments from `v*` tags only;
- a tag ruleset limits who can create `v*` tags;
- the npm trusted publisher of each of the six packages is bound to the workflow `release.yml` and the environment `release`.

`guard` refuses a version that does not match `X.Y.Z` with an optional prerelease identifier, and one that disagrees with root `Cargo.toml`'s `[workspace.package].version` or root `package.json`'s `version`. A mistagged release therefore fails before any artifact publishes. `npm` publishes with the `npm_tag` that `guard` wrote. The publish job installs npm 11.20.0 and authenticates with GitHub OIDC. `binaries` asserts that each collected directory holds two files larger than 100 KiB.

The npm binary matrix covers `darwin-arm64`, `darwin-x64`, `linux-x64-gnu`, `linux-arm64-gnu`, and `win32-x64-msvc`. Each triple becomes one `@kizunasync/<triple>` package with `os` and `cpu` set, carrying the `kizunasync` binary under `bin/` and the N-API library at the package root. `kizunasync` pins the five as optional dependencies, so npm installs only the package your platform matches.

`package` takes the browser glue from the `js-engine` artifact. `kizunasync/web` publishes its `src/wasm/` directory, and two of those four files are generated rather than tracked. `scripts/prepare-npm-release.ts` stops the run when the staged web package lacks them.

A `full` `ci.yml` run is what a `v*` tag starts, and a manual dispatch of `ci.yml` with `full: true` starts the same jobs on the selected ref.

## Documentation gates

The website test suite treats the public docs registry as an executable boundary:

- every registered file exists, and slugs and file paths are unique;
- every Markdown document under `docs/` is registered exactly once, together with `GOVERNANCE.md` as the one registered root document;
- a page's YAML `title`, its H1, and its registry title are the same string;
- the closing heading matches the page's group and `docType`;
- public links resolve to existing repository targets, and every tracked Markdown file's relative targets and heading anchors resolve;
- links between registered documents resolve to the expected in-site route;
- reader-run `kizunasync` commands never use the cargo debug binary.

`apps/website/lib/copy.test.ts` runs the prose lint over the same files: no em dash, no banned filler, no AI lexicon, no machine-writing tells, and no `here` link text.

The website Turbo build inputs include both `../../docs/**` and `../../GOVERNANCE.md`, so a governance edit invalidates the same build cache that consumes it. Its test task inputs include `../../**/*.md`, matching the repository-wide link and anchor audit.

## Deployment state

Two workflows deploy, and `release.yml` calls both once `npm` has published. Each also accepts a manual dispatch. Both workflows read `VERCEL_ORG_ID`, `VERCEL_PROJECT_ID`, and `VERCEL_TOKEN` from the secrets of their GitHub Environment. Both run the `vercel` CLI that the root `package.json` pins and `bun.lock` locks, at `node_modules/.bin/vercel`, and the CLI reads the token from the environment.

`deploy-demo.yml` runs against the GitHub Environment `demo`. It builds `apps/demo` with the four `VITE_DEMO_*` values it reads from GitHub Actions variables, copies `apps/demo/dist` to `$RUNNER_TEMP/demo-deploy`, and runs `vercel deploy --prod --yes` from there as a static deployment. The workflow carries no database credential.

`deploy-website.yml` runs against the GitHub Environment `website`. It checks out the full history, because the site reads its modified date from `git log`. From the repository root it runs `vercel pull --yes --environment=production` and `vercel build --prod` with `NODE_ENV=production`. It then moves `.git` aside for the one command that deploys, `vercel deploy --prebuilt --prod --yes`, run from the repository root, because the prebuilt functions name files of the checkout by path and those files have to be inside the uploaded folder. The website build consumes no generated workspace artifact, so the job installs no Rust or wasm toolchain.

## Service-role key rule

The [sync inspector](../resources/repository-layout.md#tree) needs `INSPECTOR_SUPABASE_SERVICE_ROLE_KEY` for server-side reads of non-public Kizuna objects. A future host stores that value as a server-only secret. It never uses a `NEXT_PUBLIC_*` name, never enters a client component prop, and is never embedded in a browser bundle.

The browser-side inspector client uses only the project URL and the publishable key. A service-role key does what Supabase describes under [bypassing Row Level Security](https://supabase.com/docs/guides/database/postgres/row-level-security#bypassing-row-level-security), so it reads every Kizuna-owned table regardless of policy and must not cross the server boundary. The [grants the pack installs](../reference/sql-pack.md#grants-and-security) are what the browser client relies on instead.

## Local commands

Run the smallest lane relevant to a change:

```bash
bun test apps/website/lib/docs.test.ts
bun test packages/core
bun test packages/supabase
cargo test -p kizunasync-cli
bun run cargo:conformance
bun scripts/test-compatibility.ts --database postgresql://postgres:postgres@127.0.0.1:55322
```

Live SQL tests need [`bun run db:start`](../cli/local-supabase.md#1-start-the-stack). Stop the stack with [`bun run db:stop`](../cli/local-supabase.md#4-stop-without-losing-data). [`db:reset`](../cli/local-supabase.md#5-reset-only-when-you-mean-it) destroys and recreates local data, so it is no substitute for startup.

[Build and test](../resources/contribute.md#1-build-and-test) has the full workspace setup and check sequence a contributor runs before opening a pull request.

## Related pages

- [Project status](../getting-started/status.md)
- [Roadmap](../resources/roadmap.md)
- [Test offline behavior](./test-offline-behavior.md)
- [Contributing](../../CONTRIBUTING.md)
