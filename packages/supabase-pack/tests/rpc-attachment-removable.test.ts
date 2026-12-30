/**
 * kizunasync.attachment_removable against real Postgres: whether the caller's
 * device may delete a Storage object.
 *
 * Only an object under the caller's own folder qualifies. One the server
 * recorded qualifies when the caller confirmed it and the row the path names, in
 * the table the confirm recorded, is gone or carries the path in no column. The
 * row is read whatever the caller's policies hide, and every answer the server
 * cannot verify is `false`. An object with no metadata row qualifies, because no
 * peer can verify or download it. Every case runs in a rolled-back transaction.
 * Skips loudly with a named reason when no database is reachable.
 */

import { describe, expect, test } from 'bun:test'
import type { SQL } from 'bun'
import { connectOrSkip } from './support/pg'
import { becomeUser, closeAfterAll, inRolledBackTxn, insertUser, sqlstateOf } from './support/transaction'

const { db, reachable } = await connectOrSkip('rpc-attachment-removable')

closeAfterAll(db)

const BUCKET = 'todos'
const SHA = 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855'
const TABLE = '_removable_rows'

interface IAttachment {
  owner: string
  pk: string
  path: string
}

/** A synced table whose every row one user alone reads and writes. */
async function provisionTable(tx: SQL, keyType = 'uuid'): Promise<void> {
  await tx.unsafe(`
    create table public.${TABLE} (id ${keyType} primary key, user_id uuid not null, image_path text);
    alter table public.${TABLE} enable row level security;
    grant select, insert, update, delete on public.${TABLE} to authenticated;
    create policy removable_own on public.${TABLE} for all to authenticated
      using (user_id = (select auth.uid())) with check (user_id = (select auth.uid()));
  `)
  await tx`
    insert into kizunasync._config (table_name, sync_mode, bucket_column, min_schema_version, register_clients)
    values (${TABLE}, 'read-write', 'user_id', 1, false)`
}

/** Stores the object as `owner`'s upload and confirms it as `owner`, recording `table` when one is named. */
async function confirmObject(tx: SQL, owner: string, path: string, table: string | null): Promise<void> {
  await tx`reset role`
  await tx`insert into storage.objects (bucket_id, name, owner_id) values (${BUCKET}, ${path}, ${owner})`
  await becomeUser(tx, owner)
  await tx`select kizunasync.attachment_confirm(${BUCKET}, ${path}, ${SHA}, 4096, 'image/jpeg', ${table})`
  await tx`reset role`
}

/** A new owner whose row carries the path of its confirmed object. */
async function seedAttachment(tx: SQL, table: string | null = TABLE): Promise<IAttachment> {
  const owner = await insertUser(tx)
  const pk = crypto.randomUUID()
  const path = `${owner}/${pk}/${crypto.randomUUID()}.jpg`

  await tx.unsafe(`insert into public.${TABLE} (id, user_id, image_path) values ($1, $2, $3)`, [pk, owner, path])
  await confirmObject(tx, owner, path, table)

  return { owner, pk, path }
}

async function askRemovable(tx: SQL, caller: string, path: string): Promise<boolean> {
  await becomeUser(tx, caller)
  const [row] = await tx`select kizunasync.attachment_removable(${BUCKET}, ${path}) as removable`

  await tx`reset role`

  return (row as { removable: boolean }).removable
}

/** The answer the owner gets for its confirmed object after `change` has run. */
async function askOwnerAfter(change: (tx: SQL, fx: IAttachment) => Promise<unknown>): Promise<boolean> {
  return inRolledBackTxn(db!, async (tx) => {
    await provisionTable(tx)
    const fx = await seedAttachment(tx)

    await change(tx, fx)

    return askRemovable(tx, fx.owner, fx.path)
  })
}

describe.skipIf(!reachable)('kizunasync.attachment_removable', () => {
  test('an object whose own row is gone is removable', async () => {
    const removable = await askOwnerAfter((tx, fx) => tx.unsafe(`delete from public.${TABLE} where id = $1`, [fx.pk]))

    expect(removable).toBe(true)
  })

  test('an object whose own row carries another file is removable', async () => {
    const removable = await askOwnerAfter((tx, fx) => tx.unsafe(`update public.${TABLE} set image_path = $1 where id = $2`, [`${fx.owner}/${fx.pk}/next.jpg`, fx.pk]))

    expect(removable).toBe(true)
  })

  test('an object its own row still carries is not removable', async () => {
    const removable = await askOwnerAfter(async () => {})

    expect(removable).toBe(false)
  })

  test('an object its row under an upper-case text key still carries is not removable', async () => {
    const removable = await inRolledBackTxn(db!, async (tx) => {
      await provisionTable(tx, 'text')
      const owner = await insertUser(tx)
      const pk = crypto.randomUUID().toUpperCase()
      const path = `${owner}/${pk}/${crypto.randomUUID()}.jpg`

      await tx.unsafe(`insert into public.${TABLE} (id, user_id, image_path) values ($1::text, $2, $3)`, [pk, owner, path])
      await confirmObject(tx, owner, path, TABLE)

      return askRemovable(tx, owner, path)
    })

    expect(removable).toBe(false)
  })

  test('an object whose row moved where the caller cannot see it is not removable', async () => {
    const result = await inRolledBackTxn(db!, async (tx) => {
      await provisionTable(tx)
      const fx = await seedAttachment(tx)
      const other = await insertUser(tx)

      await tx.unsafe(`update public.${TABLE} set user_id = $1 where id = $2`, [other, fx.pk])
      await becomeUser(tx, fx.owner)
      const visible = await tx.unsafe(`select id from public.${TABLE} where id = $1`, [fx.pk])

      await tx`reset role`

      return { visible: visible.length, removable: await askRemovable(tx, fx.owner, fx.path) }
    })

    expect(result).toEqual({ visible: 0, removable: false })
  })

  test('a path copied into a second row and cleared there leaves the object not removable', async () => {
    const removable = await askOwnerAfter(async (tx, fx) => {
      const second = crypto.randomUUID()

      await tx.unsafe(`insert into public.${TABLE} (id, user_id, image_path) values ($1, $2, $3)`, [second, fx.owner, fx.path])
      await tx.unsafe(`update public.${TABLE} set image_path = null where id = $1`, [second])
    })

    expect(removable).toBe(false)
  })

  test('another user\u2019s object is not removable, confirmed or not', async () => {
    const answers = await inRolledBackTxn(db!, async (tx) => {
      await provisionTable(tx)
      const fx = await seedAttachment(tx)
      const other = await insertUser(tx)

      await tx.unsafe(`delete from public.${TABLE} where id = $1`, [fx.pk])

      return [await askRemovable(tx, other, fx.path), await askRemovable(tx, other, `${fx.owner}/${fx.pk}/never-confirmed.jpg`)]
    })

    expect(answers).toEqual([false, false])
  })

  test('an object another user recorded under the caller\u2019s folder is not removable', async () => {
    const removable = await askOwnerAfter(async (tx, fx) => {
      const other = await insertUser(tx)

      await tx.unsafe(`delete from public.${TABLE} where id = $1`, [fx.pk])
      await tx`update kizunasync.attachments set created_by = ${other}::uuid where object_path = ${fx.path}`
    })

    expect(removable).toBe(false)
  })

  test('an object with no metadata row is removable', async () => {
    const removable = await inRolledBackTxn(db!, async (tx) => {
      const owner = await insertUser(tx)

      return askRemovable(tx, owner, `${owner}/${crypto.randomUUID()}/never-confirmed.jpg`)
    })

    expect(removable).toBe(true)
  })

  test('a caller with no user id is answered false', async () => {
    const removable = await inRolledBackTxn(db!, async (tx) => {
      await tx`select set_config('request.jwt.claims', '{"role":"authenticated"}', true)`
      await tx`set local role authenticated`
      const [row] = await tx`select kizunasync.attachment_removable(${BUCKET}, ${`${crypto.randomUUID()}/${crypto.randomUUID()}/file.jpg`}) as removable`

      return (row as { removable: boolean }).removable
    })

    expect(removable).toBe(false)
  })

  test('the anon role may not call it', async () => {
    const sqlstate = await inRolledBackTxn(db!, async (tx) => {
      await tx`set local role anon`

      try {
        await tx`select kizunasync.attachment_removable(${BUCKET}, 'a/b/c')`

        return 'called'
      } catch (error) {
        return sqlstateOf(error)
      }
    })

    expect(sqlstate).toBe('42501')
  })

  const unverifiable: [string, (tx: SQL, fx: IAttachment) => Promise<unknown>][] = [
    ['its table has left _config', (tx) => tx`delete from kizunasync._config where table_name = ${TABLE}`],
    ['its table no longer exists', (tx) => tx.unsafe(`drop table public.${TABLE}`)],
  ]

  for (const [name, change] of unverifiable) {
    test(`a confirmed object is not removable once ${name}`, async () => {
      const removable = await askOwnerAfter(change)

      expect(removable).toBe(false)
    })
  }

  test('an object confirmed without a table is not removable', async () => {
    const removable = await inRolledBackTxn(db!, async (tx) => {
      await provisionTable(tx)
      const fx = await seedAttachment(tx, null)

      await tx.unsafe(`delete from public.${TABLE} where id = $1`, [fx.pk])

      return askRemovable(tx, fx.owner, fx.path)
    })

    expect(removable).toBe(false)
  })

  const shapes: [string, (owner: string) => string][] = [
    ['has no key folder', (owner) => `${owner}/file.jpg`],
    ['has a key folder that is no uuid', (owner) => `${owner}/not-a-key/file.jpg`],
    ['nests a folder under the key', (owner) => `${owner}/${crypto.randomUUID()}/nested/file.jpg`],
  ]

  for (const [name, build] of shapes) {
    test(`a confirmed object whose path ${name} is not removable`, async () => {
      const removable = await inRolledBackTxn(db!, async (tx) => {
        await provisionTable(tx)
        const owner = await insertUser(tx)
        const path = build(owner)

        await confirmObject(tx, owner, path, TABLE)

        return askRemovable(tx, owner, path)
      })

      expect(removable).toBe(false)
    })
  }

  test('a confirmed object is not removable when a uuid cannot name a row of its table', async () => {
    const removable = await inRolledBackTxn(db!, async (tx) => {
      await provisionTable(tx, 'bigint')
      const owner = await insertUser(tx)
      const path = `${owner}/${crypto.randomUUID()}/file.jpg`

      await confirmObject(tx, owner, path, TABLE)

      return askRemovable(tx, owner, path)
    })

    expect(removable).toBe(false)
  })
})
