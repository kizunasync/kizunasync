---
title: Dismiss a rejection
description: Acknowledge one journal entry so it stops appearing in the list.
status: stable
docType: reference
library: kotlin
pageKind: method
audience: app-developer
---

# Kotlin: Dismiss a rejection

`dismissRejection` acknowledges one rejection and clears its submitted values from the journal. Save any draft you need from `columnsJson` first.

## Examples

### Basic

```kotlin
// app/src/main/kotlin/com/example/todo/TodoScreen.kt (excerpt)
val acknowledged = kizunasync.dismissRejection(mutationId)
```

### Clear what the user has seen

```kotlin
// app/src/main/kotlin/com/example/todo/TodoScreen.kt (excerpt)
for (entry in kizunasync.rejections()) {
    kizunasync.dismissRejection(entry.mutationId)
}
```

## Parameters

| Name | Type | Required | Description |
|---|---|---|---|
| `mutationId` | `String` | Yes | The `mutationId` of the entry, as [List rejections](./rejections.md#returns) reports it. |

## Returns

`Boolean`. `true` when an entry carried that id, whether it was already dismissed or not; `false` only when no entry carries that id.

## Errors

| Code | Condition |
|---|---|
| `STORE` | The journal could not be updated. |
| `ENGINE_UNAVAILABLE` | The client has no engine because [Initializing](./initializing.md) has not run. |

## Notes

Dismissal leaves the local row, the outbox and the separate dead-letter history intact. The dismissed entry still carries the reason, column names and server response, with `columnsJson` set to an empty string.

A later run that journals the same mutation id replaces the entry and clears the flag, so a repeated failure comes back into view rather than staying hidden. Read the dismissed entries with `rejections(includeDismissed = true)`.

## Related reference

- [List rejections](./rejections.md)
- [Update data](./update-data.md)
- [Subscribe to events](./on.md)
- [Swift: Dismiss a rejection](../swift/dismiss-rejection.md)
- [JavaScript: Dismiss a rejection](../javascript/dismiss-rejection.md)
