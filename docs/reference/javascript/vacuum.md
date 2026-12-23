---
title: Vacuum attachments
description: Remove the Storage objects and local bytes no row references any more.
status: stable
docType: reference
library: javascript
pageKind: method
audience: app-developer
---

# JavaScript: Vacuum attachments

`attachments.vacuum()` collects the attachments this device dropped: it removes an object this device owns from Storage, deletes the local bytes no live row shares, and purges the queue row, or, when the object is not this device's to remove, evicts it locally instead. [`sync()`](./sync.md) calls it on its own once a push has drained, so the app rarely has to; call it directly for a sweep outside that cycle.

## Examples

### Basic

```ts
// src/todo-list.ts
import { kizunasync } from './kizunasync'

await kizunasync.attachments.vacuum()
```

### A storage clean-up button

```ts
// src/settings.ts
import { kizunasync } from './kizunasync'

document.querySelector('#clean-up-storage')?.addEventListener('click', () => {
  void kizunasync.attachments.vacuum()
})
```

`sync()` already runs a sweep after every push that leaves the outbox empty, so an explicit call matters mostly while writes stay queued and the automatic sweep waits for them.

## Parameters

| Name | Type | Required | Description |
|---|---|---|---|
| `(none)` | — | — | This method takes no arguments. |

## Returns

`Promise<void>` that settles once every entry due for cleanup has been visited. A visited entry takes one of two paths.

### A removable object

Before it removes anything, the vacuum asks the project through `kizunasync.attachment_removable`, because a row this device does not hold can still name the object. The answer decides what happens to the entry:

| Answer | What happens |
|---|---|
| The object is removable | It takes the steps in the table below. |
| The object stays | The entry is evicted, and Storage is never asked. |
| The project has no such function | The entry stays orphaned with no attempt counted, the client logs it once per call, and a later vacuum asks again. |
| The question fails | It counts like a failed removal. |

A custom transfer answers through its optional `removable` method. A transfer without that method removes every orphaned object it is handed.

| Name | Type | Required | Description |
|---|---|---|---|
| The Storage object | — | — | Removed through the transfer port, which on [Supabase](https://supabase.com) also records the removal so the server's own attachment metadata stays in step. |
| The sandbox bytes | — | — | The queue skips files that another live entry uses and [older browser and Expo files](../../operations/turso-migration.md#recovering-attachments) that another database might need. |
| The queue row | — | — | Purged last, so an entry whose removal failed remains for the next call. |

### A local eviction

| Name | Type | Required | Description |
|---|---|---|---|
| The sandbox bytes | — | — | Deleted the same way, unless a live entry shares them. |
| The queue row | — | — | Kept, moved to state `evicted` rather than purged. Storage is never asked. |

An entry becomes orphaned only on evidence the server sent: a pulled tombstone for the row that carried it, a pulled row that now carries a different object, an applied push verdict for this device's write that removed or replaced it, or a rejected verdict for the write that introduced it. The reference must also be named by no local row and no queued write, and its owner segment must be this device's own signed-in user; an orphaned reference a peer owns is evicted rather than removed, because only the owner may remove an object from Storage. A reference this device drops for any other reason, such as a rehydration that replaced the local scope or a bucket value that changed, is evicted the same way, with no removal attempt. A question or a removal refused with 401 or 403 ends as a local eviction after that one attempt; any other failure of either retries within the [`attachmentAttempts`](./define-config.md#parameters) budget and then evicts.

## Errors

The first call opens the engine if necessary. If the engine cannot open, the call rejects with the typed error described in [Initializing](./initializing.md#errors). A failure to read the queue can also reject the call.

If cleanup fails for an individual entry, the client logs the failure and continues with the other entries. A later vacuum retries the cleanup. A temporary file access problem therefore leaves row synchronization available. The client also remembers failed deletions for files that a completed download replaced. Keep that client open until cleanup succeeds.

On an app client built without both the `fileStore` and `transfer` ports, the call rejects with `ATTACHMENT_PORTS_MISSING`, as every attachment method does; [Troubleshooting](../../operations/troubleshooting.md#attachment_ports_missing) shows the fix.

## Notes

Only an entry marked orphaned or evicted is collected here, which makes this queue cleanup rather than cache eviction. A `synced` attachment keeps its sandbox copy on purpose, so the device that has the bytes never downloads them again.

[Reset](./reset.md) clears local rows and tries to delete the files that belong to this replica. It leaves remote objects alone.

Storage policies decide whether the removal is allowed at all. [Storage policies](../../attachments/media-and-attachments.md#storage-policies) shows the rules a bucket needs for the client to delete its own objects.

## Related reference

- [Attach a file](./from-file.md)
- [Get attachment status](./get-status.md)
- [Remove an attachment](./attachment-remove.md)
- [Sync](./sync.md)
- [Reset](./reset.md)
- [Create the Storage transfer](./create-supabase-transfer.md)
- [Swift: Vacuum attachments](../swift/vacuum.md)
- [Kotlin: Vacuum attachments](../kotlin/vacuum.md)
