<h1 align="center" style="display: flex; align-items: center; justify-content: center; gap: 12px;">
  <img src="../../branding/mark-dark-rounded.png" width="40"/>
  <span style="margin: 0; font-size: 1.2em;">@kizunasync/rn-uniffi</span>
</h1>

A [UniFFI](https://mozilla.github.io/uniffi-rs/) Turbo Module for `crates/kizunasync-ffi`. `uniffi-bindgen-react-native` 0.31.0-8 generates it against UniFFI 0.31.2.

This workspace is private at version `0.3.0-alpha.1`. Its module ships inside the `kizunasync` npm package and autolinks in Expo and React Native apps, so an app installs `kizunasync` and never imports it. Its loader API and generated bridge are not a stable public application API.

This package stays separate from `@kizunasync/expo` because ubrn names the ObjC/Java module from the npm package suffix. Hosting it under `@kizunasync/expo` produced `Expo.mm` and collided with the Expo SDK.

## Status

The generated module is committed and exports `KizunaSyncEngine`. `isUniffiNativeAvailable`, `tryLoadUniffiNativeEngine`, `loadUniffiNativeEngine`, and `requireUniffiNativeEngine` probe or require that constructor at runtime. A Bun process has no React Native Turbo Module, so the loader answers `not_linked` there. A registered Turbo Module whose generated module throws while it loads answers `install_failed`, with the thrown message as `cause`. Availability comes from an autolinked native build.

A React Native host can supply this handle through `uniffiHandle` or a locator’s `loadNativeEngine`. The host needs a native build that links one of the [engine libraries](#engine-library). Expo SDK 58 uses its own `KizunaSyncExpo` module through Expo Modules API 2.0. Its drivers call `loadExpoNativeEngine`.

For a custom Android locator, get the app’s private directory from `context.filesDir` and check that the parent directory exists before opening the database. Android may create that directory on first access. A hard-coded path can fail even on a fresh install. If a known replica goes missing, follow the [recovery guide](../../docs/operations/turso-migration.md) before opening another store. The Expo driver already resolves its directory through the native module.

The `simulator-smoke` job in `.github/workflows/rust-ci.yml` launches `examples/todo-expo` on an iOS simulator and checks for `rust` in `Documents/kizunasync-engine.txt`. That check covers the Expo host. To test the separate Turbo Module in an app, run a native build with a locator that loads its handle. The unit tests in this workspace cover the loader and the availability probe.

## Engine library

The React Native CLI looks for a podspec in the root of the installed npm package. Keep only `RnUniffi.podspec` there. Expo finds `expo/KizunaSyncExpo.podspec` through `expo-module.config.json`. Putting both files at the root can make a bare React Native app try to link `ExpoModulesCore`.

On iOS, `RnUniffi.podspec` uses the first available engine source.

1. `build/KizunaSyncFfi.xcframework`, which `bun run ubrn:ios` writes in this repository, is vendored as is.
2. When `KIZUNASYNC_SWIFT_PACKAGE_PATH` holds an absolute path to a tree that `bun run cargo:swift-package <dir> --version <X.Y.Z> --local-xcframework <xcframework>` rendered, the podspec links the `KizunaSyncEngine` product of that tree. A maintainer sets it to check a release before it ships. The first source wins whenever its directory exists, so that check runs in a checkout without it.
3. Otherwise the podspec links the `KizunaSyncEngine` product of `https://github.com/kizunasync/kizunasync-swift` at exactly this package's version.

The second and third sources go through React Native's `spm_dependency`, so the podspec raises an error when `pod install` runs outside a React Native Podfile. The podspec declares iOS 16.0, the floor of the Swift package. `src/podspec.test.ts` evaluates the podspec for each source with Ruby and checks that floor against `scripts/swift-package/ios-floor.sh`.

On Android, `android/build.gradle` packages `android/src/main/jniLibs/<abi>/libkizunasync_ffi.so` when `bun run ubrn:android` has written it. Otherwise it depends on `com.kizunasync:kizunasync-engine` at this package's version, links against the library inside that AAR, and leaves packaging to the dependency, so each ABI carries the library once. Both paths cover `arm64-v8a`, `armeabi-v7a`, and `x86_64`, limited to the architectures the app builds.

`release.yml` publishes the Swift package and the Maven artifact before npm, so the engine version this package names exists on both registries by the time the package reaches npm.

## Exports

`src/index.ts` re-exports fourteen names from `src/spec.ts`. None is a stable public application API. Applications call `createKizunaSync`.

| Export | Kind | What it is |
| --- | --- | --- |
| `isUniffiNativeAvailable` | function | `true` when the generated module registers `KizunaSyncEngine` |
| `tryLoadUniffiNativeEngine` | function | Loads the engine, or answers `not_linked`, `invalid_module`, or `install_failed` with its `cause` |
| `loadUniffiNativeEngine` | function | Engine or `null` |
| `requireUniffiNativeEngine` | function | Engine or a thrown `Error` carrying the `describeUniffiLoadFailure` message |
| `describeUniffiLoadFailure` | function | The message for a failed load: the fix for `not_linked` and `invalid_module`, and the quoted `cause` of `install_failed` |
| `isUniffiHandle` | function | Type guard for the six-method handle shape |
| `TKizunaSyncNativeEngine` | type | `create`, `call`, `callAsync`, `subscribe`, `unsubscribe`, `shutdown` |
| `TKizunaSyncNativeEngineCtor` | type | `new () => TKizunaSyncNativeEngine` |
| `TKizunaSyncNativeEngineModule` | type | `{ KizunaSyncEngine: TKizunaSyncNativeEngineCtor }` |
| `TKizunaSyncEventObserver` | type | `onEvent(event)` handler for `subscribe` |
| `TKizunaSyncEngineEvent` | type | Engine event mirroring generated `FfiEngineEvent` |
| `TUniffiLoadFailureReason` | type | `'not_linked' \| 'invalid_module' \| 'install_failed'` |
| `TUniffiLoadFailure` | type | `{ ok: false; reason }`, plus `cause: string` when `reason` is `install_failed` |
| `TUniffiLoadResult` | type | `{ ok: true; engine } \| TUniffiLoadFailure` |

## Get started

From this directory:

```bash
bun run ubrn:ios       # rust + xcframework + generate
bun run ubrn:android   # rust + jniLibs + generate
```

`ubrn:ios` exports `IPHONEOS_DEPLOYMENT_TARGET` from `scripts/swift-package/ios-floor.sh`, so the engine it builds targets the Swift package's iOS floor instead of the newest SDK.

Two ubrn 0.31.0-8 details shape this package:

`ubrn.config.yaml` points `turboModule.ts` at `src/generated`, and `package.json` sets `codegenConfig.jsSrcsDir` to match. The generator renders the installer import as `./NativeRnUniffi` beside the entrypoint while writing that file into `turboModule.ts`, so the directories must be the same. Point them apart and Metro fails on every platform.

The ubrn Android template writes a `package` attribute into `AndroidManifest.xml`, and Android Gradle Plugin 8 requires it absent. `ubrn.config.yaml` lists the manifest under `noOverwrite`, so an `--and-generate` run leaves the committed manifest alone. The build files ubrn would otherwise rewrite, `RnUniffi.podspec`, `android/build.gradle`, and `android/CMakeLists.txt`, sit under `noOverwrite` as well, because they choose where the engine library comes from.

The Android release build also reads `android/proguard-rules.pro`. Its rule keeps the class and method names that JNI uses to find the two native functions in `cpp-adapter.cpp` when R8 shrinks the app. The npm package must include this file even when the app disables shrinking.

The repository commits `src/generated/**`, `ios/`, and `android/` as generated output, apart from the files under `noOverwrite`, which are maintained by hand. After regenerating the bindings, review the diff in `src/generated` before committing. `build/KizunaSyncFfi.xcframework` and `android/src/main/jniLibs` are compiled libraries and do not belong in a commit. When the app builds, it runs React Native codegen for `NativeRnUniffi` from `codegenConfig` in `package.json`, so the package ships none of that codegen output. The `codegenConfig.ios.modulesProvider` entry maps the module name `RnUniffi` to the ObjC class `RnUniffi`, which is how React Native registers the Turbo Module on iOS.

## Pins

Do not bump UniFFI to 0.32. Ubrn 0.31.0-8 generates for 0.31.

## Related

- [`@kizunasync/expo`](../expo/README.md)
- [Expo guide](../../docs/getting-started/expo.md)
- [Native packaging](../../docs/resources/native-packaging.md)
