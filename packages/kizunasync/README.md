<h1 align="center" style="display: flex; align-items: center; justify-content: center; gap: 12px;">
  <img src="https://raw.githubusercontent.com/kizunasync/kizunasync/main/branding/mark-dark-rounded.png" width="40"/>
  <span style="margin: 0; font-size: 1.2em;">Kizuna Sync</span>
</h1>

<p align="center">
  <a href="https://socket.dev/npm/package/kizunasync"><img src="https://socket.dev/api/badge/npm/package/kizunasync" alt="Socket" /></a>
</p>

Kizuna Sync gives a Supabase app a local Turso database, so the app keeps reading and writing while the device is offline. A durable outbox holds writes until the server accepts them. The client pulls incremental changes and resolves conflicts by column. The `kizunasync` CLI installs the server’s SQL pack in your Supabase project.

`kizunasync` is the one npm package an app installs. It holds the CLI, the SQL pack, every JavaScript entry point as a subpath, and the React Native module that autolinks in Expo and React Native apps. npm also installs the single `@kizunasync/<platform>` package that matches the machine, which carries the CLI binary and the Rust engine for Node and Bun.

## Install

```bash
npm install kizunasync@1.0.0-rc.1 --save-exact @supabase/supabase-js
```

Install the framework peers your app uses. For [Expo SDK 58 or 59](https://kizunasync.com/docs/reference/expo/installing), set the Android minimum SDK to API 26 or higher and rebuild the native app. Before upgrading an app with offline data, read [Upgrade and recover local data](https://kizunasync.com/docs/turso-migration).

## Entry points

| Import path | What it gives an app |
|---|---|
| `kizunasync` | `createKizunaSync`, the local query builder, and the shared types |
| `kizunasync/config` | `defineConfig` and the bucket and attachment helpers |
| `kizunasync/constants` | The shared constants |
| `kizunasync/testing` | Test helpers such as `createTempDatabase` |
| `kizunasync/supabase` | `createSupabaseKizunaSync` and the Supabase RPC, Storage, and Realtime adapters |
| `kizunasync/web` | The browser driver, which runs the Rust engine as WebAssembly in a worker |
| `kizunasync/react` | `KizunaSyncProvider` and the React hooks |
| `kizunasync/vue` | `createKizunaSyncPlugin` and the Vue composables |
| `kizunasync/react-native` | [The bare React Native driver](https://kizunasync.com/docs/reference/expo/rust-engine#bare-react-native) for apps that link the UniFFI Turbo Module |
| `kizunasync/expo` | The Expo driver for the Turso engine, connectivity and foreground signals |
| `kizunasync/expo/op-sqlite` | The op-sqlite driver (opt-in) |
| `kizunasync/expo/file-store` | The attachment file store for Expo |
| `kizunasync/expo/transfer` | The native attachment download over Supabase Storage |

## CLI

```bash
npx kizunasync@1.0.0-rc.1 init
npx kizunasync@1.0.0-rc.1 doctor
```

`init` reports the project, proposes the synced tables from your Row Level Security policies, and provisions the SQL pack. `doctor` checks the provisioned server and the engine the app installed.

## Documentation

- [Quick start](https://kizunasync.com/docs/quickstart)
- [JavaScript reference](https://kizunasync.com/docs/reference/javascript/introduction)
- [All docs](https://kizunasync.com/docs)

## License

Apache-2.0
