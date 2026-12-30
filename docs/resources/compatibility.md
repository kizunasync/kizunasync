---
title: Versions and compatibility
description: Which client and SQL pack versions sync with each other, what a major version keeps stable, how to upgrade a live app, and the supported runtimes.
status: stable
docType: reference
audience: app-developer
---

# Versions and compatibility

An app built with any release from `0.2.6-alpha.3` on syncs with a project provisioned by any other release from `0.2.6-alpha.3` on. Installed apps update on their users' schedule, so the database and the apps will run different versions for a while. Every release is tested against the earlier ones in both directions.

The npm package, the CLI, the SQL pack, the Swift package and the Maven artifacts share one version number. For the [release candidate](../getting-started/status.md), pin `1.0.0-rc.1` on each platform. An unversioned npm command can select a different release.

## What a major version keeps stable

Kizuna Sync follows [Semantic Versioning](https://semver.org). Until the next major version, the following only gain additions:

- the APIs on the [reference pages](../reference/client-libraries.md) for JavaScript, React, Vue, Expo, Swift, and Kotlin
- error codes and what each one means
- the names, parameters, and response fields of the RPCs in the [protocol reference](../reference/protocol.md)
- the columns of [`kizunasync._config`](../cli/configuration.md#kizunasync_config) and [`kizunasync._settings`](../cli/configuration.md#kizunasync_settings)
- [CLI](../cli/cli.md) commands, flags, exit codes, and `--json` fields
- the database on the device, so a newer client opens what an older one wrote

A minor version can change everything else. That includes any page or API marked `experimental`, the other objects in the `kizunasync` schema whose names start with an underscore, log lines, and the wording of messages. Match on an error's code, never on its text.

## Which versions work together

| Installed app | SQL pack in the project | What happens |
|---|---|---|
| Newer | Older | Both sync. A fix or feature that lives in the newer SQL pack is missing until you upgrade the project. |
| Older | Newer | Both sync. The app keeps the features of its own release. |
| Several versions on different devices | Any | All devices converge on the same rows. |

The test suite runs these mixes for the five newest releases and for the first stable release of each major version. Each run writes on two devices, compares both with [Postgres](https://grokipedia.com/page/PostgreSQL), updates one device while it still has queued writes, and upgrades the project in the middle of a sync.

## Upgrade a live app

1. Upgrade the project with [`kizunasync upgrade --yes`](../cli/upgrading.md). It replaces the SQL pack in one transaction and keeps your synced tables, their data, and your settings.
2. Release the app with the new client version. Rebuild native apps, since the engine is compiled into them.

The other order also works. The app then lacks whatever the newer SQL pack adds until step 1 is done.

The new client reopens the database on the device with its rows, queued writes, rejections, and attachment uploads. Sync can resume from the saved checkpoint if the registered tables, primary keys, and bucket definitions still match. If they change or the checkpoint lacks a registration record, as in `0.2.6-alpha.3`, [plan for a full download](../operations/turso-migration.md#registering-tables-after-a-pull).

Plan to move forward only. The suite does open an upgraded database with the previous release, and natively the rows and the queue are intact, but later releases may drop that. In a browser, an app rolled back to `0.2.6-alpha.3` shows the data from before the update.

## Deprecation and support

A minor version marks an API as deprecated and names its replacement. The API stays until the next major version at the earliest.

The changelog of a major version states which client releases still sync with its SQL pack and which device databases it opens. The last release of a major version syncs with the next major version's SQL pack, so you can upgrade the project before the apps.

Fixes, including security fixes, go into the newest release. A minor version can raise a minimum version from the table below when its vendor has stopped supporting the old one, and the changelog says so.

## Supported versions

| Platform | Supported |
|---|---|
| Browsers | Tested in the Chromium, Firefox, and WebKit builds of [Playwright](https://playwright.dev). WebKit there is close to Safari, not Safari itself. |
| [Node](https://grokipedia.com/page/Node.js) | 22.12 and newer |
| [Bun](https://bun.sh) | 1.3 and newer |
| `@supabase/supabase-js` | 2.45.4 and newer 2.x versions |
| [React](https://react.dev) | 19 and newer |
| [Vue](https://vuejs.org) | 3.5.13 and newer 3.x versions |
| [Expo](https://expo.dev) | SDK 58 and 59 |
| [React Native](https://reactnative.dev) | 0.86 to 0.89 |
| Swift | Swift tools 5.9, iOS 16, macOS 13 |
| Kotlin and Android | Kotlin 2.2, Android 8 (API 26) |
| Postgres | 15 and 17, as Supabase runs them |
| CLI and Node engine | macOS on Apple silicon and Intel, Linux x64 and arm64 with glibc, Windows x64 |

CI runs the client on Android emulators and an iOS simulator. It doesn't run on physical phones, so test on the devices your users have before you ship.

## Related pages

- [Upgrade](../cli/upgrading.md)
- [Upgrade and recover local data](../operations/turso-migration.md)
- [Project status](../getting-started/status.md)
- [Status taxonomy](../reference/status-taxonomy.md)
