---
title: useRejections
description: Read the durable rejection journal and dismiss entries the reader has seen.
status: stable
docType: reference
library: react
pageKind: method
audience: app-developer
---

# React: useRejections

`useRejections` reads the client-local journal of every write the server refused, newest first, and returns the action that acknowledges one. The engine's rejection events are fire and forget; this journal survives reloads until each entry is dismissed, so a component can explain a write that vanished an hour ago.

## Examples

### Basic

```tsx
// src/components/rejection-count.tsx
import { useRejections } from 'kizunasync/react'

export function RejectionCount() {
  const { rejections } = useRejections()

  return <span>{rejections.length} writes refused</span>
}
```

### Render the journal

```tsx
// src/components/rejection-list.tsx
import { useRejections } from 'kizunasync/react'

export function RejectionList() {
  const { rejections, error, isLoading, dismiss } = useRejections()

  if (isLoading) return null
  if (error !== null) return <p>The journal could not be read: {error.message}</p>

  return (
    <ul>
      {rejections.map((entry) => (
        <li key={entry.mutationId}>
          {entry.table} {entry.kind}: {entry.reason}
          <button onClick={() => dismiss(entry.mutationId)}>Dismiss</button>
        </li>
      ))}
    </ul>
  )
}
```

## Parameters

| Name | Type | Required | Description |
|---|---|---|---|
| `opts` | `IRejectionsOption` | No | Client override plus the dismissed filter. Default: the context client and live entries only. |
| `opts.client` | `IKizunaSync` | No | Used instead of the [`KizunaSyncProvider`](./initializing.md) client, resolved through [useKizunaSync](./use-kizunasync.md). Default: the context client. |
| `opts.includeDismissed` | `boolean` | No | When `true`, entries already acknowledged stay in the list, which is what a history view wants. Changing it re-reads the journal. Default: `false`. |

## Returns

`IRejectionsResult`.

| Name | Type | Required | Description |
|---|---|---|---|
| `rejections` | `TRejectionRecord[]` | — | The journal rows the last read returned, newest first. `[]` before the first read resolves and after a failed one. |
| `error` | `Error \| null` | — | The failure the last read raised, wrapped in an `Error` when it was not one. Cleared by the next successful read. |
| `isLoading` | `boolean` | — | `true` until the first read settles, then `false` for the life of the subscription. |
| `dismiss` | `(mutationId: TUuid) => Promise<void>` | — | Calls [`dismissRejection`](../javascript/dismiss-rejection.md) for one entry and then awaits a fresh read, so the list already reflects the change when the promise settles. |

Fields on one `TRejectionRecord`, the same record [List rejections](../javascript/rejections.md#returns) returns from the client:

| Name | Type | Required | Description |
|---|---|---|---|
| `mutationId` | `TUuid` | — | The identity of the refused write, and the argument `dismiss` takes. |
| `table` | `string` | — | The table the write targeted. |
| `pk` | `TRowKey` | — | The primary key of the row the write targeted. |
| `kind` | `'REJECTED' \| 'SUPERSEDED' \| 'DEAD_LETTER' \| 'BATCH_ABORTED'` | — | Which path refused the write: a per-mutation verdict, a newer write that won, an exhausted retry budget, or an atomic batch the server refused. |
| `reason` | `string` | — | The verdict reason as the server worded it, one of `CONSTRAINT`, `COLUMN_DENIED`, `DELETE_WINS`, `PRECONDITION`, `RLS_DENIED`, and `SUPERSEDED` for the first three kinds. A `DEAD_LETTER` entry carries `PERMANENT_TRANSPORT`, except an atomic batch the server dead-letters at once for its size (`KZP02`), which carries the server's own message instead. |
| `changedColumns` | `string[]` | — | The names of the submitted columns. These remain available after dismissal. |
| `columns` | `TColumnValues \| null` | — | The submitted values, limited to the patch for an update. A write without literal values returns `{}`. Dismissed entries and older entries without a saved copy return `null`. |
| `serverRow` | `TColumnValues \| null` | — | The row the server returned with the verdict, or `null` if it sent none. |
| `at` | `number` | — | Epoch milliseconds when the entry was journalled. |
| `dismissed` | `boolean` | — | Whether this entry has been acknowledged. Only ever `true` in a list read with `includeDismissed`. |

## Errors

A failed read lands in `error` rather than being swallowed, because a component that cannot read this journal has to be able to say so instead of rendering an empty list as though nothing had gone wrong.

`dismiss` rejects when [`dismissRejection`](../javascript/dismiss-rejection.md) fails, so a button handler can catch it. A dismiss whose follow-up read fails resolves regardless, with that failure in `error`.

A component that renders outside [`KizunaSyncProvider`](./initializing.md) and passes no `{ client }` override throws from [useKizunaSync](./use-kizunasync.md).

## Notes

The list re-reads on `MUTATION_REJECTED`, `BATCH_ABORTED`, and `DEAD_LETTER`, and on nothing else. Those three are the only events that add or change a journal row. A [`SUPERSEDED`](../javascript/rejections.md#the-four-kinds) entry needs no event of its own, because it rides `MUTATION_REJECTED`. Narrowing the subscription to those three therefore misses nothing, and it keeps a pull of a thousand rows from re-reading the journal.

Save any draft you need from `entry.columns` before calling `dismiss(entry.mutationId)`. Dismissal clears those values from the journal. If the user corrects the edit, submit it as a new write through [useMutation](./use-mutation.md). [Read the journal in the app](../../sync/validate-writes.md#4-read-the-journal-in-the-app) shows how to handle a refused write.

An `RLS_DENIED` reason means [Row Level Security](https://supabase.com/docs/guides/database/postgres/row-level-security#write-a-policy-for-each-operation) refused the write on the server. Kizuna adds the timing: the policy is judged when the queued write reaches the server rather than when the component renders, so this journal is where the verdict surfaces.

## Related reference

- [useMutation](./use-mutation.md)
- [useSyncStatus](./use-sync-status.md)
- [JavaScript: List rejections](../javascript/rejections.md)
- [JavaScript: Dismiss a rejection](../javascript/dismiss-rejection.md)
- [Vue: useRejections](../vue/use-rejections.md)
