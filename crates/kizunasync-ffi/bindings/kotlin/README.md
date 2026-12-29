<h1 align="center" style="display: flex; align-items: center; justify-content: center; gap: 12px;">
  <img src="../../../../branding/mark-dark-rounded.png" width="40"/>
  <span style="margin: 0; font-size: 1.2em;">Kotlin bindings</span>
</h1>

This Gradle project runs the JVM tests and publishes two AARs. Add `com.kizunasync:kizunasync:1.0.0-rc.1` to the app. Gradle resolves `com.kizunasync:kizunasync-engine` at the same version. The Expo SDK 58 and 59 host uses the client, and the separate React Native Turbo Module depends directly on the engine.

## Surfaces

| Surface | Role |
| --- | --- |
| `uniffi.kizunasync_ffi.KizunaSyncEngine` | Tracked UniFFI-generated API loaded through JNA |
| `com.kizunasync.kizunasync.KizunaSyncClient` | Typed coroutine wrapper; native calls run on `Dispatchers.IO` |

Proc-macro exports in [`kizunasync-ffi/src/lib.rs`](../../src/lib.rs) are the generation authority. `kizunasync.udl` is descriptive only. `Generated/uniffi/kizunasync_ffi/kizunasync_ffi.kt` is tracked and must not be edited by hand.

## Public types

`KizunaSyncClient`, builders and query types, `KizunaSyncConflictMode`, config types, `KizunaSyncAttachmentSpec`, `KizunaSyncOverwrite`, `KizunaSyncError`, inspector types, `KizunaSyncScheduler` and sync-health types, `KizunaSyncPathMonitor`, `KizunaSyncForegroundSource`, `KizunaSyncRealtimeWakeup`, and `KizunaSyncRealtimeSubscription`. Generated engine types are aliased as `KizunaSyncEngineEvent`, `KizunaSyncAttachmentStatus`, `KizunaSyncRejection`, `KizunaSyncCheckpoint`, and `KizunaSyncFromFileResult`. The `:android` module adds `KizunaSyncConnectivityPathMonitor` and `KizunaSyncProcessForegroundSource`.

## Configuration

`KizunaSyncClientConfig` carries `clientId`, `schemaVersion`, `tables`, `databasePath`, `remote`, `attachmentRoot`, `defaultLimit`, and `attachmentAttempts`. Keys left at engine defaults stay off the wire.

`clientId` must be a uuid or `create` refuses with `CONFIG_INVALID`. Passing null mints one (`deviceId` reports it).

`KizunaSyncTableConfig.conflictMode` is `Arrival` or `Hlc`. `select().includeDeleted()` brings back soft-deleted rows.

## Wake sources

`KizunaSyncScheduler` polls on its own timer and gates on `KizunaSyncPathMonitor`.

On Android, pass `KizunaSyncProcessForegroundSource` from the `:android` module (observes `ProcessLifecycleOwner`). The shared scheduler compiles for the plain JVM, which has no process lifecycle; a JVM host passes none and calls `notifyForeground()` when it knows.

`realtime` is an app-owned Supabase doorbell port. Copy an adapter over `supabase-kt`; this project declares no Supabase dependency. A message is only a hint.

Pass `needsResetSource` reading `client.checkpoint().softBlocked` so the scheduler publishes it on every health snapshot.

## Kernel methods beyond the typed surface

`KizunaSyncClient` reaches `attachmentRetry`, `attachmentCancel`, `attachmentRemove`, `overwrites`, and `dismissOverwrite` through JSON-RPC `call`, mapping refusals to `KizunaSyncError.Engine`.

## Tests

Checked-in wrapper: Gradle 9.9.4. Kotlin 2.5.0, JVM 17, JNA 5.19.1 when generated bindings are present.

```bash
cargo build -p kizunasync-ffi --features http
cd crates/kizunasync-ffi/bindings/kotlin
env -u ANDROID_HOME -u ANDROID_SDK_ROOT ./gradlew test
```

Clearing the SDK variables keeps this command on the JVM-only modules.

For offline queue and attachment scenarios, run these commands from the repository root with the generated Kotlin binding present. The test flag omits the HTTP configuration so the library can use its scripted remote.

```bash
cargo build --locked -p kizunasync-ffi --no-default-features
env -u ANDROID_HOME -u ANDROID_SDK_ROOT KSYNC_TEST_SCRIPTED_REMOTE=1 \
  crates/kizunasync-ffi/bindings/kotlin/gradlew -p crates/kizunasync-ffi/bindings/kotlin test
```

Rebuild with `--features http` before testing a networked client.

The same tests run on a device or an emulator, against the native library packaged in the `:engine` module. With one device on `adb`, the Android SDK present, and the libraries built by `bun run cargo:aar`, run `./gradlew :android:connectedDebugAndroidTest` from this directory.

| Source set | Backend | Coverage |
| --- | --- | --- |
| `src/testGenerated/kotlin` | Generated API through JNA | Shared scenarios, builders, inspector, typed error mapping |
| `src/test/kotlin` | None | Scheduler, query plans, configuration serialization, row keys, sync modes and scenario checks |
| `src/testFixtures/kotlin` | None | Scenario runner helpers (test-only; AAR ships the app client alone) |

With the Android SDK present, `./gradlew :android:testDebugUnitTest` runs connectivity and foreground unit tests under Robolectric. The CI `android` job runs it after assembling the AARs.

## Android artifacts

`bun run cargo:aar` requires the Android NDK and `cargo-ndk`. It builds `libkizunasync_ffi.so` for arm64-v8a, armeabi-v7a, and x86_64 with `http` into `engine/src/main/jniLibs`, then assembles two AARs with compileSdk 37. `engine/build/outputs/aar/engine-release.aar` holds the three libraries and no classes (minSdk 21, the API level `cargo-ndk` links against). `android/build/outputs/aar/android-release.aar` holds the app client and no native code (minSdk 26). JNI libraries and AAR outputs are gitignored.

A remote works only when the loaded library was built with `http`, as the test build above is. A library built without it refuses any remote and syncs only against the offline `ScriptedRemote`.

## Publishing

`release.yml` publishes `:engine` as `com.kizunasync:kizunasync-engine` and `:android` as `com.kizunasync:kizunasync`. The `:android` POM declares the engine as a compile dependency at the same version, so the client AAR carries no native library of its own. For a local check, run `./gradlew publishToMavenLocal -PkizunasyncVersion=1.0.0-rc.1` from this directory after `bun run cargo:aar`. The build signs only when the `signingInMemoryKey` Gradle property is set, as `release.yml` sets it for Maven Central, so a local run publishes unsigned artifacts.

## Regenerate

```bash
bun run cargo:bindgen
bun run cargo:bindgen:check
```

## Related

- [Multiplatform bindings](../README.md)
- [Native clients guide](../../../../docs/getting-started/native-clients.md)
- [`examples/todo-android`](../../../../examples/todo-android)
