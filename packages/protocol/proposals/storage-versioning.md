# Verifying retained Supabase Storage versions

This draft covers attachment recovery. It leaves the [pull and push format](../PROTOCOL.md) unchanged. File bytes stay outside row sync, as the [attachment decision](../decisions/D-attachments-outside-row-sync.md) specifies. The SQL changes below still need public review.

## What goes wrong

A tablet confirms a drawing with hash A. Another writer overwrites the same object key with drawing B. Both files have the same length. The tablet goes offline before a second device opens the drawing. On reconnect, a path-only read returns B. Checking the hash prevents a bad cache entry, but the second device still cannot recover A by itself.

With [Supabase Storage Versioning](https://supabase.com/docs/guides/storage/buckets/object-versioning) enabled, A may still exist under a version ID. A normal delete can leave a marker at the current path. Lifecycle rules may eventually remove A. A new `attachments.fromFile` call creates a different key, so the history of one key cannot reconstruct a drawing that spans several refs.

## Recovery with a known digest

The app saves a bucket, exact path, version ID and lowercase SHA-256 for a revision. It uses the caller's session to read the confirmed attachment and list one page at a time. Storage policies govern access to the versions. Every page must match the exact key. Reject a prefix result, a duplicate ID, missing version fields, folders or a cursor that cannot advance. Show delete markers separately and never select them as a source of bytes.

Request a short-lived signed URL for the selected version. Never retry the current object when this request fails. Hash the complete response before publishing it atomically. Leave any previous local copy unchanged on a refusal, expiry, timeout or digest mismatch. A previously signed URL can remain usable until it expires. Do not log it.

To restore, import the verified bytes under a fresh key. Update the row through the normal outbox and verify the new ref on a second device. Keep the original version history intact. Neither listing nor recovery requires a service key.

## Proposed automatic recovery

Keep the row ref and add a nullable `storage_version` to the attachment record. Each key already binds one immutable hash. Preserve that rule. Ordinary confirmation must check a live object owned by the caller. An archived row or delete marker alone must never let a new confirmation succeed.

1. Opt in only for a supported Storage deployment and pack. Before sending a standard upload or starting a resumable upload, record the expected hash with the operation. Include it in Storage user metadata. Treat that client-supplied metadata as a consistency check. The downloader still verifies the bytes against the independent confirmation.
2. Add a version-aware confirmation RPC. Lock the matching live object while binding the version, owner, exact key, size and digest to the existing confirmation rules. If a newer write replaced the intended object before confirmation, reject a conflicting digest or version. Keep the first confirmed binding on a replay. An already confirmed operation can return the original receipt on retry without changing the version.
3. Add a separate metadata RPC that returns the existing integrity fields and the optional version ID. Reuse `attachment_metadata` for visibility, including the peer's right to read the row and the exact ref on that row. Keep the existing RPC response shape and privileges. Never grant clients direct access to the attachment table.
4. A client with a version binding requests only that version, even after restart. If it loses authorization or the version expires, keep the local copy and pending operations. An adapter that cannot address the version must fail before fetching bytes. If a later metadata request returns no rows, keep the binding for the next attempt.
5. Vacuum may remove an orphan's live path only when the caller still owns it and no row or queued edit needs it. If the live version changed, leave it alone. Keep the confirmation while the bound bytes are retained. A marker alone has no bytes. Permanent deletion and lifecycle configuration remain explicit Storage administration tasks.

## Alternatives and tradeoffs

Reading the latest object is enough for existing unversioned uploads. It cannot recover archived bytes. Choosing the newest entry with the same size or timestamp can select another person's edit. Copying every version into a new local history table would replicate retention policy, add storage cost and keep records after the user loses access. A confirmed version ID lets the caller fetch exactly one file and check it locally.

## Migration and rollback

Ship read-only selection independently. Keep automatic binding off until all participating clients support it. Apply the reviewed additive migration once. Existing rows stay unbound. Never backfill IDs from the current object without independently verifying the bytes. A suspended bucket may still have archived versions. Feature support, bucket policy and the presence of a particular version are separate checks.

On rollback, stop creating new bindings. Keep the added column and existing receipts. Older clients can read legacy confirmations but may fail a digest check on an overwritten key. Preserve local files, queues and backups until a version-aware client verifies recovery. No rollback needs a database reset or a change to the bucket's lifecycle rules.

## Acceptance checks

Run the shared [version vectors](../vectors/attachment-version-vectors.json) on both HTTP adapters. Exercise standard and resumable writes, a lost acknowledgement, a concurrent overwrite, an equal-length replacement, a delete marker, a revoked peer, a restored peer, an expired version and a legacy bucket. Repeat with a private bucket and a second client. Count uploads and downloads. No failure may silently switch versions, replace verified bytes, erase a pending write or issue an unrequested permanent delete.
