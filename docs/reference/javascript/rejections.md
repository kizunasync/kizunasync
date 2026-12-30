---
title: List rejections
description: Recover a rejected edit from the local journal and compare it with the row the server returned.
status: stable
docType: reference
library: javascript
pageKind: method
audience: app-developer
---

# JavaScript: List rejections

`rejections(options?)` lists writes the server refused or the client dropped, newest first. An app can recover a draft from `columns` even after a restart or when a rejected insert has disappeared from the local table.

## Examples

### Basic

```ts
// src/todo-list.ts
import { kizunasync } from './kizunasync'

const records = await kizunasync.rejections()
```

### Recover a rejected title

Look up the mutation by ID. Two edits to the same todo can have different titles, and an empty string can be an intentional edit.

```ts
// src/todo-list.ts
import { kizunasync } from './kizunasync'

export async function readTodoDraft(mutationId: string): Promise<string | null> {
  const records = await kizunasync.rejections()
  const record = records.find((r) => r.table === 'todos' && r.mutationId === mutationId)
  const title = record?.columns?.title

  return typeof title === 'string' ? title : null
}
```

## Parameters

| Name | Type | Required | Description |
|---|---|---|---|
| `options.includeDismissed` | `boolean` | No | When true, entries already acknowledged through [Dismiss a rejection](./dismiss-rejection.md) are returned as well. Default: `false`, so only undismissed entries come back. |

## Returns

`Promise<TRejectionRecord[]>`, ordered by the recorded timestamp, newest first.

| Name | Type | Required | Description |
|---|---|---|---|
| `mutationId` | `TUuid` | — | The id of the refused mutation, and the argument [Dismiss a rejection](./dismiss-rejection.md) takes. |
| `table` | `string` | — | The table the mutation targeted. |
| `pk` | `TRowKey` | — | The row the mutation targeted. |
| `kind` | `TRejectionKind` | — | How the write died, from the four values below. |
| `reason` | `string` | — | The verdict reason for the first three kinds, one of `CONSTRAINT`, `COLUMN_DENIED`, `DELETE_WINS`, `PRECONDITION`, `RLS_DENIED`, and `SUPERSEDED`. A dead letter carries `PERMANENT_TRANSPORT`, or the server's own message when the server refused an atomic batch's size (`KZP02`), which drops the batch at once rather than counting toward the budget. |
| `changedColumns` | `string[]` | — | The names of the submitted columns. These remain available after dismissal. |
| `columns` | `TColumnValues \| null` | — | The values the client submitted. An update contains only the patch. A delete or a write with only transforms returns `{}`. Dismissed entries and older entries without a saved copy return `null`. |
| `serverRow` | `TColumnValues \| null` | — | The row the server returned with the verdict, or `null` if it sent none. A rejected insert can have a complete draft in `columns` while `serverRow` is `null`. |
| `at` | `number` | — | Epoch milliseconds the entry was recorded. |
| `dismissed` | `boolean` | — | Whether the entry was acknowledged. |

### The four kinds

| Name | Type | Required | Description |
|---|---|---|---|
| `REJECTED` | `TRejectionKind` | — | One mutation was refused by its own verdict. |
| `SUPERSEDED` | `TRejectionKind` | — | Every masked column lost the origin-clock comparison, on a table configured with `conflict: 'hlc'`. |
| `BATCH_ABORTED` | `TRejectionKind` | — | An atomic batch was refused. Only the offender gets an entry; the other members reverted as a consequence and are not journalled. |
| `DEAD_LETTER` | `TRejectionKind` | — | A permanent failure that names one write, a lone unbatched mutation or an atomic batch, dropped it after five consecutive attempts; the server's size refusal (`KZP02`) on an atomic batch drops it on the first attempt instead, since the batch can never be split to fit. A permanent failure of an unbatched run of several writes narrows the next attempt to a shorter run rather than charging any of them, until the run is down to the one write that owns the failure. |

The same four kinds are listed project-wide under [Rejection kinds](../status-taxonomy.md#rejection-kinds).

## Notes

The engine saves the entry in the same transaction that reverts the local write. Read the journal when you receive `MUTATION_REJECTED`, `BATCH_ABORTED`, or `DEAD_LETTER` through [Subscribe to events](./on.md). The events omit the draft.

The journal stays on this device. Entries can contain private text, so keep the full record out of logs. Save any draft you need before you [dismiss the entry](./dismiss-rejection.md).

Dismissal clears the journal's copy of the submitted values. Dead letters have a separate local copy that the journal can also read for undismissed entries from older versions. [Reset](./reset.md) clears both histories.

[Read the journal in the app](../../sync/validate-writes.md#4-read-the-journal-in-the-app) shows the pattern end to end, from a server-side rule to the message a user sees. React apps read the same rows through [React: useRejections](../react/use-rejections.md), which returns them newest first alongside the action that dismisses one.

## Related reference

- [Dismiss a rejection](./dismiss-rejection.md)
- [Subscribe to events](./on.md)
- [Push once](./push-once.md)
- [Update data](./update-data.md)
- [React: useRejections](../react/use-rejections.md)
- [Swift: List rejections](../swift/rejections.md)
- [Kotlin: List rejections](../kotlin/rejections.md)
