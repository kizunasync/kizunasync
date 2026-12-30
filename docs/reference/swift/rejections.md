---
title: List rejections
description: Read the journal of writes the server refused or the client dropped.
status: stable
docType: reference
library: swift
pageKind: method
audience: app-developer
---

# Swift: List rejections

`rejections(includeDismissed:)` lists writes the server refused or the client dropped, newest first. Your app can recover a draft from `columnsJson` even when the server returned no row.

## Examples

### Basic

```swift
// TodoApp/TodoListView.swift (excerpt)
import KizunaSync

let entries = try await kizunasync.rejections()
for entry in entries {
  print("\(entry.table)/\(entry.pk) \(entry.kind) \(entry.reason)")
}
```

### Read the latest rejected todo draft

```swift
// TodoApp/TodoListView.swift (excerpt)
import Foundation
import KizunaSync

let entries = try await kizunasync.rejections()
guard let entry = entries.first(where: { $0.table == "todos" && !$0.columnsJson.isEmpty }) else { return }
let draft = try JSONSerialization.jsonObject(with: Data(entry.columnsJson.utf8)) as? [String: Any]
```

## Parameters

| Name | Type | Required | Description |
|---|---|---|---|
| `includeDismissed` | `Bool` | No | Whether entries already acknowledged with [Dismiss a rejection](./dismiss-rejection.md) are returned. Default: `false`. |

## Returns

`[KizunaSyncRejection]`, newest first, with these fields.

| Name | Type | Required | Description |
|---|---|---|---|
| `mutationId` | `String` | — | Id of the write that failed, the same value passed to [Insert data](./insert-data.md#parameters) or generated for it. |
| `table` | `String` | — | Table the write targeted. |
| `pk` | `String` | — | Primary key the write targeted. |
| `kind` | `String` | — | `REJECTED` for an ordinary refusal, `SUPERSEDED` when a newer write won, `BATCH_ABORTED` for the offender of an atomic batch, and `DEAD_LETTER` for a write the retry budget dropped. |
| `reason` | `String` | — | `RLS_DENIED`, `COLUMN_DENIED`, `CONSTRAINT`, `PRECONDITION`, `DELETE_WINS`, or `SUPERSEDED` from the server, and `PERMANENT_TRANSPORT` on a dead letter, except a batch-too-large refusal (`KZP02`) of an atomic batch, whose reason is the server's own message. |
| `changedColumns` | `[String]` | — | The column names the refused write carried. |
| `columnsJson` | `String` | — | The submitted values as a JSON object. An update contains only the patch. A write without literal values returns `"{}"`. Dismissed entries and older entries without a saved copy return an empty string. |
| `serverRowJson` | `String` | — | The row as the server's own policies rendered it, encoded as JSON. Empty when the server sent none, for example because the row is hidden from this user. |
| `at` | `Int64` | — | When the entry was journalled, in milliseconds since the Unix epoch. |
| `dismissed` | `Bool` | — | Whether the entry has been acknowledged. Always `false` unless `includeDismissed` is `true`. |

## Errors

| Code | Condition |
|---|---|
| `STORE`, `JSON` | The journal could not be read or its stored columns could not be parsed. |
| `ENGINE_UNAVAILABLE` | The client has no engine because [Initializing](./initializing.md) has not run. |

## Notes

The engine saves the entry in the same transaction that reverts the local write. Save any draft you need before you [dismiss the entry](./dismiss-rejection.md). If the same mutation ID fails again, the new entry replaces the old one and appears in the default list.

Read the journal again when you receive `.mutationRejected`, `.batchAborted`, or `.deadLetter` through [Subscribe to events](./on.md#returns). [Validate writes](../../sync/validate-writes.md#4-read-the-journal-in-the-app) shows how to handle a refused edit.

## Related reference

- [Dismiss a rejection](./dismiss-rejection.md)
- [Push once](./push-once.md)
- [Subscribe to events](./on.md)
- [Types](./types.md)
- [Kotlin: List rejections](../kotlin/rejections.md)
- [JavaScript: List rejections](../javascript/rejections.md)
