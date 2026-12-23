/**
 * SECURITY DEFINER ownership guards against the real Postgres. The RPCs granted
 * to `authenticated` bypass the attachments and _clients RLS (the definer owns
 * the tables), so each one has to check for itself that the caller only touches
 * its own rows. A is the victim and B the other user; every case runs in a
 * rolled-back savepoint, so the DB is left as found. Skips loudly when no DB is
 * reachable.
 */

import { describe, expect, test } from 'bun:test'
import type { SQL } from 'bun'
import * as fc from 'fast-check'
import { connectOrSkip } from './support/pg'
import { actAs, closeAfterAll, inRolledBackTxn, inSavepoint, insertUser, sqlstateOf } from './support/transaction'

const { db, reachable } = await connectOrSkip('rpc-security-definer')

closeAfterAll(db)

const BUCKET = 'attachments'
const SHA = 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855'
const OTHER_SHA = 'a'.repeat(64)

type TWho = 'A' | 'B'
type TUsers = Record<TWho, string>

const BOTH: readonly TWho[] = ['A', 'B']

/** Runs `body` in a rolled-back txn that holds the bucket and two users. */
async function withUsers<T>(conn: SQL, body: (tx: SQL, users: TUsers) => Promise<T>): Promise<T> {
  return inRolledBackTxn(conn, async (tx) => {
    await tx`insert into storage.buckets (id, name) values (${BUCKET}, ${BUCKET}) on conflict (id) do nothing`

    return body(tx, { A: await insertUser(tx), B: await insertUser(tx) })
  })
}

/** An object `ownerId` uploaded at `path`, written as the table owner; a null owner is an upload no user made. */
const storeObject = (tx: SQL, path: string, ownerId: string | null): Promise<unknown> =>
  tx`insert into storage.objects (bucket_id, name, owner_id) values (${BUCKET}, ${path}, ${ownerId})`

/** An attachment row written as the table owner, so states no RPC produces are covered too. */
const recordRow = (tx: SQL, path: string, createdBy: string, sha256: string | null): Promise<unknown> =>
  tx`insert into kizunasync.attachments (id, bucket_id, object_path, sha256, size, media_type, created_by)
     values (gen_random_uuid(), ${BUCKET}, ${path}, ${sha256}, 10, 'image/jpeg', ${createdBy}::uuid)`

/** Runs `run` in a savepoint as the role it sets, keeps its writes unless it raises, and returns the SQLSTATE it raised. */
async function attempt(tx: SQL, run: () => Promise<unknown>): Promise<string | null> {
  await tx`savepoint kz_call`
  let raised: string | null = null

  try {
    await run()
  } catch (error) {
    raised = sqlstateOf(error) ?? String(error)
    await tx`rollback to savepoint kz_call`
  }
  await tx`release savepoint kz_call`
  await tx`reset role`

  return raised
}

const setClaims = (tx: SQL, sub: string): Promise<unknown> =>
  tx`select set_config('request.jwt.claims', ${JSON.stringify({ sub, role: 'authenticated', session_id: crypto.randomUUID() })}, true)`

const callAs = (tx: SQL, sub: string, call: () => Promise<unknown>): Promise<string | null> =>
  attempt(tx, async () => {
    await setClaims(tx, sub)
    await tx`set local role authenticated`
    await call()
  })

/** `_register_client` is not executable by `authenticated`, so the owner connection calls it under the caller's claims. */
const registerAs = (tx: SQL, sub: string, userId: string, clientId: string, schemaVersion: number): Promise<string | null> =>
  attempt(tx, async () => {
    await setClaims(tx, sub)
    await tx`select kizunasync._register_client(gen_random_uuid(), ${userId}::uuid, ${schemaVersion}, '0', null, ${clientId}::uuid)`
  })

const recordClient = (tx: SQL, clientId: string, userId: string): Promise<unknown> =>
  tx`insert into kizunasync._clients (client_id, user_id, cursor, schema_version) values (${clientId}::uuid, ${userId}::uuid, '7', 1)`

/** The attachment rows and registrations as JSON, all of them or only those of `userId`. */
async function snapshot(tx: SQL, userId: string | null = null): Promise<string> {
  const [rows] = await tx`
    select jsonb_build_object(
      'attachments', (select coalesce(jsonb_agg(to_jsonb(a) order by a.object_path), '[]'::jsonb)
                        from kizunasync.attachments a where ${userId}::uuid is null or a.created_by = ${userId}::uuid),
      'clients', (select coalesce(jsonb_agg(to_jsonb(c) order by c.client_id), '[]'::jsonb)
                    from kizunasync._clients c where ${userId}::uuid is null or c.user_id = ${userId}::uuid)
    )::text as state`

  return rows.state as string
}

/** A refused call reads as its SQLSTATE and whether any row moved. */
const describeRefusal = async (tx: SQL, raised: string, before: string): Promise<string> =>
  `${raised} ${(await snapshot(tx)) === before ? 'unchanged' : 'changed'}`

const readCreator = async (tx: SQL, path: string): Promise<string | null> => {
  const [row] = await tx`select created_by::text as creator from kizunasync.attachments where bucket_id = ${BUCKET} and object_path = ${path}`

  return (row as { creator: string } | undefined)?.creator ?? null
}

interface IResults {
  actual: string[]
  expected: string[]
}

const note = (results: IResults, cell: string, actual: string, expected: string): void => {
  results.actual.push(`${cell} -> ${actual}`)
  results.expected.push(`${cell} -> ${expected}`)
}

// MARK: - Exhaustive cells

async function runConfirmCells(tx: SQL, users: TUsers, results: IResults): Promise<void> {
  const cells = BOTH.flatMap((caller) =>
    BOTH.flatMap((segment) =>
      (['A', 'B', 'nobody'] as const).flatMap((uploader) => (['none', 'A', 'B'] as const).map((creator) => ({ caller, segment, uploader, creator }))),
    ),
  )

  for (const { caller, segment, uploader, creator } of cells) {
    await inSavepoint(tx, async () => {
      const path = `${users[segment]}/${crypto.randomUUID()}/f.jpg`

      await storeObject(tx, path, uploader === 'nobody' ? null : users[uploader])

      if (creator !== 'none') {
        await recordRow(tx, path, users[creator], SHA)
      }
      const before = await snapshot(tx)
      const raised = await callAs(tx, users[caller], () => tx`select kizunasync.attachment_confirm(${BUCKET}, ${path}, ${SHA}, 10, 'image/jpeg')`)
      const actual = raised === null ? `confirmed for ${await readCreator(tx, path)}` : await describeRefusal(tx, raised, before)
      const allowed = caller === segment && uploader === caller && (creator === 'none' || creator === caller)

      note(results, `confirm: caller ${caller}, path of ${segment}, uploaded by ${uploader}, row of ${creator}`, actual, allowed ? `confirmed for ${users[caller]}` : '42501 unchanged')
    })
  }
}

async function runVacuumCells(tx: SQL, users: TUsers, results: IResults): Promise<void> {
  const cells = BOTH.flatMap((caller) => BOTH.flatMap((creator) => (['present', 'gone'] as const).map((object) => ({ caller, creator, object }))))

  for (const { caller, creator, object } of cells) {
    await inSavepoint(tx, async () => {
      const path = `${users[creator]}/${crypto.randomUUID()}/f.jpg`

      if (object === 'present') {
        await storeObject(tx, path, users[creator])
      }
      await recordRow(tx, path, users[creator], SHA)
      const before = await snapshot(tx)
      const raised = await callAs(tx, users[caller], () => tx`select kizunasync.attachment_vacuum(${BUCKET}, ${path})`)
      const kept = (await snapshot(tx)) === before ? 'kept' : 'changed'
      const actual = raised ?? ((await readCreator(tx, path)) === null ? 'removed' : kept)
      const removable = creator === caller && object === 'gone'

      note(results, `vacuum: caller ${caller}, row of ${creator}, object ${object}`, actual, removable ? 'removed' : 'kept')
    })
  }
}

async function runRegistrationCells(tx: SQL, users: TUsers, results: IResults): Promise<void> {
  const cells = BOTH.flatMap((caller) => BOTH.flatMap((argument) => (['new', 'A', 'B'] as const).map((holder) => ({ caller, argument, holder }))))

  for (const { caller, argument, holder } of cells) {
    await inSavepoint(tx, async () => {
      const clientId = crypto.randomUUID()

      if (holder !== 'new') {
        await recordClient(tx, clientId, users[holder])
      }
      const before = await snapshot(tx)
      const raised = await registerAs(tx, users[caller], users[argument], clientId, 2)
      const [row] = await tx`select user_id::text as holder, schema_version as version from kizunasync._clients where client_id = ${clientId}::uuid`
      const actual = raised === null ? `registered for ${row.holder} at ${row.version}` : await describeRefusal(tx, raised, before)
      const allowed = argument === caller && (holder === 'new' || holder === caller)

      note(results, `register: caller ${caller}, for ${argument}, client id of ${holder}`, actual, allowed ? `registered for ${users[caller]} at 2` : '42501 unchanged')
    })
  }
}

// MARK: - Calls by one user

interface IAttachment {
  segment: TWho
  uploader: TWho
  present: boolean
  row: 'none' | 'unconfirmed' | 'confirmed'
}

interface IClientPick {
  of: TWho | 'new'
  index: number
}

type TCall =
  | { kind: 'vacuum' | 'confirm'; item: number }
  | { kind: 'pull' | 'push'; client: IClientPick }
  | { kind: 'register'; user: TWho; client: IClientPick }

interface IScenario {
  attachments: IAttachment[]
  clients: TWho[]
  calls: TCall[]
}

const whoArb = fc.constantFrom<TWho>('A', 'B')
/** The draws lean to the attacks: records of A, uploads by B, and calls B makes against them. */
const weigh = (a: number, b: number): fc.Arbitrary<TWho> => fc.oneof({ weight: a, arbitrary: fc.constant<TWho>('A') }, { weight: b, arbitrary: fc.constant<TWho>('B') })
const clientArb: fc.Arbitrary<IClientPick> = fc.record({ of: fc.constantFrom<IClientPick['of']>('A', 'A', 'B', 'new'), index: fc.nat(3) })
const attachmentArb: fc.Arbitrary<IAttachment> = fc.record({ segment: weigh(3, 1), uploader: weigh(1, 2), present: fc.boolean(), row: fc.constantFrom<IAttachment['row']>('none', 'unconfirmed', 'confirmed') })
const callArb: fc.Arbitrary<TCall> = fc.oneof(
  { weight: 3, arbitrary: fc.record({ kind: fc.constant('vacuum' as const), item: fc.nat(5) }) },
  { weight: 3, arbitrary: fc.record({ kind: fc.constant('confirm' as const), item: fc.nat(5) }) },
  { weight: 1, arbitrary: fc.record({ kind: fc.constantFrom('pull' as const, 'push' as const), client: clientArb }) },
  { weight: 3, arbitrary: fc.record({ kind: fc.constant('register' as const), user: weigh(1, 2), client: clientArb }) },
)
const scenarioArb: fc.Arbitrary<IScenario> = fc.record({
  attachments: fc.array(attachmentArb, { minLength: 1, maxLength: 6, size: 'max' }),
  clients: fc.array(whoArb, { minLength: 1, maxLength: 4, size: 'max' }),
  calls: fc.array(callArb, { minLength: 1, maxLength: 8, size: 'max' }),
})

/** A vacuum of A's gone object, a confirm under A of an object B uploaded, and registrations for A, and for B under A's client id. */
const ATTACKS: IScenario = {
  attachments: [
    { segment: 'A', uploader: 'A', present: false, row: 'confirmed' },
    { segment: 'A', uploader: 'B', present: true, row: 'none' },
    { segment: 'A', uploader: 'B', present: false, row: 'unconfirmed' },
  ],
  clients: ['A', 'B'],
  calls: [
    { kind: 'vacuum', item: 0 },
    { kind: 'vacuum', item: 2 },
    { kind: 'confirm', item: 1 },
    { kind: 'register', user: 'A', client: { of: 'new', index: 0 } },
    { kind: 'register', user: 'B', client: { of: 'A', index: 0 } },
  ],
}

interface ISeeded {
  paths: string[]
  clientIds: Record<TWho, string[]>
}

/** Writes the whole scenario as the table owner, one statement per table: a property case has a fraction of a second. */
async function seedScenario(tx: SQL, users: TUsers, scenario: IScenario): Promise<ISeeded> {
  const attachments = scenario.attachments.map(({ segment, uploader, present, row }) => ({
    path: `${users[segment]}/${crypto.randomUUID()}/f.jpg`,
    uploader: users[uploader],
    creator: users[segment],
    present,
    row,
  }))
  const clients = scenario.clients.map((who) => ({ who, client_id: crypto.randomUUID(), user_id: users[who] }))

  await tx`
    insert into storage.objects (bucket_id, name, owner_id)
    select ${BUCKET}, a.path, a.uploader from jsonb_to_recordset(${attachments}::jsonb) as a (path text, uploader text, present boolean)
    where a.present`
  await tx`
    insert into kizunasync.attachments (id, bucket_id, object_path, sha256, size, media_type, created_by)
    select gen_random_uuid(), ${BUCKET}, a.path, case a.row when 'confirmed' then ${SHA} end, 10, 'image/jpeg', a.creator
    from jsonb_to_recordset(${attachments}::jsonb) as a (path text, creator uuid, "row" text)
    where a.row <> 'none'`
  await tx`
    insert into kizunasync._clients (client_id, user_id, cursor, schema_version)
    select c.client_id, c.user_id, '7', 1 from jsonb_to_recordset(${clients}::jsonb) as c (client_id uuid, user_id uuid)`
  const idsOf = (who: TWho): string[] => clients.filter((client) => client.who === who).map((client) => client.client_id)

  return { paths: attachments.map(({ path }) => path), clientIds: { A: idsOf('A'), B: idsOf('B') } }
}

/** One call with the claims of B. Its refusal is as good an answer as its success: only what it leaves behind counts. */
async function runCall(tx: SQL, users: TUsers, seeded: ISeeded, call: TCall): Promise<void> {
  const clientId = ({ of, index }: IClientPick): string => (of === 'new' ? undefined : seeded.clientIds[of][index % seeded.clientIds[of].length]) ?? crypto.randomUUID()

  if (call.kind === 'register') {
    await registerAs(tx, users.B, users[call.user], clientId(call.client), 2)

    return
  }
  if ('client' in call) {
    const buckets = [{ table: 'todos', params: {} }]
    const batch = { atomic: false, mutations: [{ mutation_id: crypto.randomUUID(), table: 'todos', pk: crypto.randomUUID(), op: 'insert', columns: { user_id: users.B, title: 'of B', done: false } }] }
    const client = clientId(call.client)

    await callAs(tx, users.B, () =>
      call.kind === 'pull' ? tx`select kizunasync.pull(${buckets}::jsonb, '0', 1, 10, ${client}::uuid)` : tx`select kizunasync.push(${batch}::jsonb, null::uuid, 1, ${client}::uuid)`,
    )

    return
  }
  const path = seeded.paths[call.item % seeded.paths.length]

  await callAs(tx, users.B, () =>
    call.kind === 'vacuum' ? tx`select kizunasync.attachment_vacuum(${BUCKET}, ${path})` : tx`select kizunasync.attachment_confirm(${BUCKET}, ${path}, ${OTHER_SHA}, 20, 'image/png')`,
  )
}

describe.skipIf(!reachable)('SECURITY DEFINER RPCs enforce caller ownership', () => {
  test('each identity-taking function succeeds only when every owner involved is the caller', async () => {
    const results = await withUsers(db!, async (tx, users) => {
      const collected: IResults = { actual: [], expected: [] }

      await runConfirmCells(tx, users, collected)
      await runVacuumCells(tx, users, collected)
      await runRegistrationCells(tx, users, collected)

      return collected
    })

    expect(results.actual).toHaveLength(56)
    expect(results.actual).toEqual(results.expected)
  })

  test("no call by one user touches another user's attachments or registrations", async () => {
    await withUsers(db!, async (tx, users) => {
      await fc.assert(
        fc.asyncProperty(scenarioArb, async (scenario) => {
          await inSavepoint(tx, async () => {
            const seeded = await seedScenario(tx, users, scenario)
            const before = await snapshot(tx, users.A)

            for (const call of scenario.calls) {
              await runCall(tx, users, seeded, call)
            }
            expect(await snapshot(tx, users.A)).toBe(before)
          })
        }),
        { seed: 3301, numRuns: 40, examples: [[ATTACKS]] },
      )

      return true
    })
  })
})
