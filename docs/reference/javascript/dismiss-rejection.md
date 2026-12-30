---
title: Dismiss a rejection
description: Acknowledge one journalled rejection so it stops being listed.
status: stable
docType: reference
library: javascript
pageKind: method
audience: app-developer
---

# JavaScript: Dismiss a rejection

`dismissRejection(mutationId)` acknowledges one rejection and clears its submitted values from the journal. Save any draft you need from [List rejections](./rejections.md) first.

## Examples

### Basic

```ts
// src/todo-list.ts
import type { TRejectionRecord } from 'kizunasync'
import { kizunasync } from './kizunasync'

export async function acknowledgeRejection(record: TRejectionRecord): Promise<void> {
  await kizunasync.dismissRejection(record.mutationId)
}
```

### Acknowledge everything shown

```ts
// src/todo-list.ts
import { kizunasync } from './kizunasync'

for (const record of await kizunasync.rejections()) {
  await kizunasync.dismissRejection(record.mutationId)
}
```

## Parameters

| Name | Type | Required | Description |
|---|---|---|---|
| `mutationId` | `TUuid` | Yes | The `mutationId` of a record from [List rejections](./rejections.md). |

## Returns

The `Promise<void>` resolves after the update. A later call to `rejections({ includeDismissed: true })` returns the entry with `dismissed: true` and `columns: null`. The column names, reason and server response remain available.

## Errors

An unknown ID or a second dismissal succeeds without changing the journal. The promise rejects if the engine cannot update the local store.

## Notes

Dismissal leaves the local row and outbox alone. To submit a corrected edit, let the user review the draft and make a new write. [Read the journal in the app](../../sync/validate-writes.md#4-read-the-journal-in-the-app) shows the steps.

[React: useRejections](../react/use-rejections.md) returns this method beside the journal rows, so a component lists and acknowledges through one hook.

Dismissal applies only to this device. It leaves the separate dead-letter history intact. [Reset](./reset.md) clears both histories.

## Related reference

- [List rejections](./rejections.md)
- [Subscribe to events](./on.md)
- [Reset](./reset.md)
- [Swift: Dismiss a rejection](../swift/dismiss-rejection.md)
- [Kotlin: Dismiss a rejection](../kotlin/dismiss-rejection.md)
