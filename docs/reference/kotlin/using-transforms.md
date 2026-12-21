---
title: Using transforms
description: Increment a counter and edit a set without reading the row first.
status: stable
docType: reference
library: kotlin
pageKind: guide
audience: app-developer
---

# Kotlin: Using transforms

A transform describes a change to one column rather than the value that column ends with, so two devices that both raise a counter offline end at the sum instead of one overwriting the other. Transforms travel with the mutation on [Update data](./update-data.md) and [Write with filters](./apply-where.md), keyed by column name.

## Supported transforms

| Name | Type | Required | Description |
|---|---|---|---|
| `increment` | `mapOf("op" to "increment", "by" to Int or String)` | `by` is required | Adds `by` to the current value, treating a missing or null column as `0`. `by` is a signed integer, either a number or a decimal string; the stored result is a number up to 64 bits and a decimal string past them. |
| `arrayUnion` | `mapOf("op" to "arrayUnion", "values" to List<Any>)` | `values` is required | Appends each member of `values` that the array does not already hold, comparing members by their JSON form. A column that is missing or not an array starts from an empty array. |
| `arrayRemove` | `mapOf("op" to "arrayRemove", "values" to List<Any>)` | `values` is required | Drops every member equal to one of `values`, comparing members by their JSON form. A column that is missing or not an array yields an empty array. |

## Usage

```kotlin
// app/src/main/kotlin/com/example/todo/TodoScreen.kt (excerpt)
import com.kizunasync.kizunasync.KizunaSyncOp

kizunasync.apply(
    table = "todos",
    pk = todoId,
    op = KizunaSyncOp.Update,
    transforms = mapOf(
        "views" to mapOf("op" to "increment", "by" to 1),
        "tags" to mapOf("op" to "arrayUnion", "values" to listOf("offline")),
    ),
)
```

A transform rides on an update rather than replacing it, and the same call may assign plain columns at the same time. The engine applies the assignments first and the transforms on top of the result.

```kotlin
// app/src/main/kotlin/com/example/todo/TodoScreen.kt (excerpt)
import com.kizunasync.kizunasync.KizunaSyncOp

kizunasync.apply(
    table = "todos",
    pk = todoId,
    op = KizunaSyncOp.Update,
    columns = mapOf("done" to true),
    transforms = mapOf("views" to mapOf("op" to "increment", "by" to 1)),
)
```

## Errors

A malformed transform throws `LOCAL_CONSTRAINT` before anything is written: an entry that is not an object, a missing `op`, an `op` outside the three names above, an `increment` without `by` or with a `by` that is not a signed integer, or an `arrayUnion` or `arrayRemove` without a non-empty `values` array of strings, integers or booleans. A column whose current value is not an integer is left as it is rather than raising.

## Notes

The local row changes at once and the transform is replayed against the server row when the push lands, so the value a peer reads after sync is the merged one rather than the local guess. [Collaborative fields](../../sync/collaborative-fields.md#2-count-with-increment) shows the pattern in an app, including the case a transform cannot fix. A transform rides only an update: on an insert or a delete it throws `LOCAL_CONSTRAINT`.

## Related reference

- [Update data](./update-data.md)
- [Write with filters](./apply-where.md)
- [Sync](./sync.md)
- [Swift: Using transforms](../swift/using-transforms.md)
- [JavaScript: Using transforms](../javascript/using-transforms.md)
