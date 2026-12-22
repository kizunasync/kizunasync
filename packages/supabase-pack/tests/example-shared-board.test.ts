/**
 * Demo fixture shared board and abuse caps (the example fixture
 * 0002_example.sql) against real Postgres. RLS and the caps are
 * integrator-declared, not protocol; the corpus never covers them.
 *
 *   Shared board: every signed-in visitor reads every row, and any visitor
 *       edits or deletes a row an anonymous visitor owns. A REGISTERED owner's
 *       row (mary, the demo's RLS-refusal subject) stays readable by everyone,
 *       writable only by her. An insert is still stamped as the caller.
 *   Row cap: the 101st todo of one visitor raises SQLSTATE 23514.
 *   Churn cap: the 301st write of one visitor inside a minute raises 23514.
 *   Attachments and helpers: a visitor reads no other visitor's attachment
 *       metadata row, and an image path names the todo's owner and then the
 *       todo. PUBLIC and anon execute no fixture function, `authenticated`
 *       executes only the two policy helpers, and no API role runs the reaper,
 *       even where the platform grants EXECUTE on new functions. The reaper
 *       runs with an empty search_path.
 *   Labels and image path size: labels hold at most 2048 bytes as text and an
 *       image path at most 200. An insert, an update and an arrayUnion over a
 *       limit are refused with a CONSTRAINT rejection, and the fixture's size
 *       section adds both checks to a todos table that lacks them.
 *   Title length: a title holds at most 50 code points. The 51st raises
 *       SQLSTATE 23514, push answers it with a CONSTRAINT rejection, and the
 *       fixture's title-length section adds the check to a todos table that
 *       lacks it.
 *   Fixed owner: a todo keeps the user_id it was inserted with. A direct
 *       update that changes it raises SQLSTATE 23514, push answers it with a
 *       CONSTRAINT rejection while its siblings apply, and a push insert that
 *       names user_id and an ordinary title update still apply.
 *
 * 23514 (check_violation) is the coded raise, a class-23 integrity failure that
 * push answers as the capped write's own CONSTRAINT rejection. A write the USING
 * clause hides touches zero rows and raises nothing; a WITH CHECK violation on
 * insert raises 42501.
 *
 * Every case runs inside a rolled-back txn. Seeded visitors, todos, and counter
 * buckets never commit; the DB is left as found. Never resets / drops /
 * truncates. Skips loudly (named reason) when no DB is reachable.
 */

import { describe, expect, test } from 'bun:test'
import type { SQL } from 'bun'
import { EXAMPLE_SQL, exampleSection } from './support/example-sql'
import { connectOrSkip } from './support/pg'
import { actAs, becomeUser, closeAfterAll, inRolledBackTxn, inSavepoint, insertUser, sqlstateOf, type IVerdict } from './support/transaction'

const { db, reachable } = await connectOrSkip('example-shared-board')

closeAfterAll(db)

/** The caps are one row per visitor per minute, so they must not be shared. */
const ROW_CAP = 100
const WRITE_CAP = 300

/** The fixture's title cap, in code points, and the check constraint that enforces it. */
const TITLE_MAX_LENGTH = 50
const TITLE_CHECK = 'todos_title_length'

/** The fixture's size caps, in bytes, and the check constraints that enforce them. A one-label array is its label plus two braces. */
const LABELS_MAX_BYTES = 2048
const IMAGE_PATH_MAX_BYTES = 200
const LABEL_MAX_LENGTH = LABELS_MAX_BYTES - 2
const SIZE_CHECKS = ['todos_image_path_length', 'todos_labels_size']

/** The fixture's trigger that keeps a todo's user_id fixed after insert. */
const OWNER_TRIGGER = 'todos_keep_user_id'

/** Every function the fixture defines, and whether `authenticated` executes it: only the helpers its policies call do. */
const EXAMPLE_FUNCTIONS = {
  'public.todos_touch_updated_at()': false,
  'public.todos_keep_user_id()': false,
  'public.todo_owner_is_anonymous(uuid)': true,
  'public.todo_image_writable(text)': true,
  'public.todos_enforce_row_cap()': false,
  'public.todos_enforce_write_cap()': false,
  'public.reap_demo_visitors()': false,
} as const satisfies Record<string, boolean>

interface IFunctionGrants {
  signature: string
  public: boolean
  anon: boolean
  authenticated: boolean
}

/** The fixture's own EXECUTE statements, re-runnable on their own. */
const EXAMPLE_FUNCTION_PRIVILEGES = EXAMPLE_SQL.match(/^(?:grant|revoke) [^;]* on function public\.[^;]*;/gm) ?? []

/** The grants every fixture function should carry: nothing for PUBLIC or anon, EXECUTE for authenticated on the policy helpers. */
const EXPECTED_FUNCTION_GRANTS: IFunctionGrants[] = Object.entries(EXAMPLE_FUNCTIONS).map(([signature, authenticated]) => ({
  signature,
  public: false,
  anon: false,
  authenticated,
}))

/** Who may execute each fixture function, in the matrix's order. */
async function readFunctionGrants(conn: SQL): Promise<IFunctionGrants[]> {
  const signatures = Object.keys(EXAMPLE_FUNCTIONS)
  const rows = await conn<IFunctionGrants[]>`
    select
      f.signature,
      has_function_privilege('public', f.signature, 'execute') as public,
      has_function_privilege('anon', f.signature, 'execute') as anon,
      has_function_privilege('authenticated', f.signature, 'execute') as authenticated
    from jsonb_array_elements_text(${signatures}::jsonb) with ordinality as f(signature, position)
    order by f.position`

  return rows.map((row) => ({ ...row }))
}

interface IVisitorTxn {
  tx: SQL

  /** A fresh anonymous auth.users row: one demo visitor. */
  mintVisitor: () => Promise<string>

  /**
   * Become a visitor: JWT claims populate auth.uid(), then drop to the
   * authenticated role so the fixture policies and caps apply.
   */
  become: (visitorId: string) => Promise<void>

  /** Reset to the connection's own role so bookkeeping reads bypass RLS. */
  becomeSuperuser: () => Promise<void>

  /** Seed a todo bypassing RLS, as another actor's committed write would be. */
  seedTodo: (ownerId: string, title: string) => Promise<string>
}

async function inTxn<T>(conn: SQL, fn: (ctx: IVisitorTxn) => Promise<T>): Promise<T> {
  return inRolledBackTxn(conn, async (tx) => {
    return fn({
      tx,
      mintVisitor: () => insertUser(tx),
      become: async (visitorId) => {
        await becomeUser(tx, visitorId)
      },
      becomeSuperuser: async () => {
        await tx`reset role`
      },
      seedTodo: async (ownerId, title) => {
        const [todo] = await tx`
          insert into public.todos (id, user_id, title, done)
          values (gen_random_uuid(), ${ownerId}, ${title}, false)
          returning id`

        return todo.id as string
      },
    })
  })
}

/**
 * The SQLSTATE + message of a rejected statement, or null when it succeeded.
 * Bun surfaces the SQLSTATE as `errno` on PostgresError. A rejection aborts the
 * surrounding transaction, so a case that expects one issues nothing after it.
 */
type TRejection = { sqlstate: string; message: string } | null

async function rejectionOf(run: () => Promise<unknown>): Promise<TRejection> {
  try {
    await run()

    return null
  } catch (error) {
    const pg = error as { errno?: unknown; message?: unknown }

    return {
      sqlstate: typeof pg.errno === 'string' ? pg.errno : String(pg.errno),
      message: typeof pg.message === 'string' ? pg.message : String(error),
    }
  }
}

/** One non-atomic push batch as the current role; the verdicts come back in mutation order. */
async function pushBatch(tx: SQL, mutations: Record<string, unknown>[]): Promise<IVerdict[]> {
  const batch = { atomic: false, mutations }
  const [row] = await tx<{ resp: { verdicts: IVerdict[] } }[]>`
    select kizunasync.push(${batch}::jsonb, null::uuid, 1) as resp`

  return row.resp.verdicts
}

// MARK: - Shared board cells

const CALLERS = ['anonymous', 'registered'] as const
const OWNERS = ['caller', 'another anonymous visitor', 'another registered user'] as const
const TODO_OPERATIONS = ['select', 'insert', 'update', 'delete'] as const
const IMAGE_OPERATIONS = ['insert', 'update', 'delete'] as const
const IMAGE_PATHS = ['owner/todo', "a stranger's id/todo", 'owner/missing todo', 'not a uuid/todo', 'a single segment'] as const

interface ICell {
  caller: string
  ownerId: string
  todo: string
}

/** 'effect' when the statement took, 'none' when it touched no row, otherwise its SQLSTATE and what refused it. */
async function readOutcome(run: () => Promise<unknown[]>): Promise<string> {
  try {
    return (await run()).length > 0 ? 'effect' : 'none'
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)

    return `${sqlstateOf(error)} ${message.includes('row-level security') ? 'row-level security' : message}`
  }
}

async function runTodoCell(tx: SQL, cell: ICell, operation: (typeof TODO_OPERATIONS)[number]): Promise<string> {
  return inSavepoint(tx, async () => {
    await actAs(tx, cell.caller)

    return readOutcome(() => {
      if (operation === 'select') {
        return tx`select id from public.todos where id = ${cell.todo}::uuid`
      }
      if (operation === 'insert') {
        // No RETURNING, which would ask the SELECT policy as well: an insert that does not raise took.
        return tx`insert into public.todos (id, user_id, title, done) values (gen_random_uuid(), ${cell.ownerId}::uuid, 'new', false)`.then(() => [true])
      }
      if (operation === 'update') {
        return tx`update public.todos set title = 'edited' where id = ${cell.todo}::uuid returning id`
      }
      return tx`delete from public.todos where id = ${cell.todo}::uuid returning id`
    })
  })
}

function imagePath(cell: ICell, shape: (typeof IMAGE_PATHS)[number]): string {
  const file = `${crypto.randomUUID()}.jpg`
  const segments: Record<(typeof IMAGE_PATHS)[number], string[]> = {
    'owner/todo': [cell.ownerId, cell.todo],
    "a stranger's id/todo": [crypto.randomUUID(), cell.todo],
    'owner/missing todo': [cell.ownerId, crypto.randomUUID()],
    'not a uuid/todo': ['not-a-uuid', cell.todo],
    'a single segment': [cell.ownerId],
  }

  return [...segments[shape], file].join('/')
}

async function runImageCell(tx: SQL, cell: ICell, operation: (typeof IMAGE_OPERATIONS)[number], path: string): Promise<string> {
  return inSavepoint(tx, async () => {
    const store = (): Promise<unknown> => tx`insert into storage.objects (bucket_id, name, owner_id) values ('todos', ${path}, ${cell.caller})`

    if (operation !== 'insert') {
      await store()
    }
    await actAs(tx, cell.caller)

    return readOutcome(async () => {
      if (operation === 'insert') {
        await store()

        return [true]
      }
      if (operation === 'update') {
        return tx`update storage.objects set metadata = '{}'::jsonb where bucket_id = 'todos' and name = ${path} returning id`
      }
      await tx`set local storage.allow_delete_query to 'true'`

      return tx`delete from storage.objects where bucket_id = 'todos' and name = ${path} returning id`
    })
  })
}

/** Runs the cells of one caller and owner, and lists each beside what the rule allows. */
async function runBoard(tx: SQL, caller: (typeof CALLERS)[number], owner: (typeof OWNERS)[number]): Promise<{ actual: string[]; expected: string[] }> {
  const callerId = await insertUser(tx, { anonymous: caller === 'anonymous' })
  const ownerId = owner === 'caller' ? callerId : await insertUser(tx, { anonymous: owner === 'another anonymous visitor' })
  // The rule the example's own comments give its readers.
  const ownerIsAnonymous = owner === 'another anonymous visitor' || (owner === 'caller' && caller === 'anonymous')
  const writable = owner === 'caller' || ownerIsAnonymous
  const [todo] = await tx`insert into public.todos (id, user_id, title, done) values (gen_random_uuid(), ${ownerId}::uuid, 'seeded', false) returning id::text as id`
  const cell: ICell = { caller: callerId, ownerId, todo: todo.id as string }
  const actual: string[] = []
  const expected: string[] = []

  for (const operation of TODO_OPERATIONS) {
    const allowed = { select: 'effect', insert: owner === 'caller' ? 'effect' : '42501 row-level security', update: writable ? 'effect' : 'none', delete: writable ? 'effect' : 'none' }[operation]
    const label = `${caller} caller, todo of ${owner}: ${operation}`

    actual.push(`${label} -> ${await runTodoCell(tx, cell, operation)}`)
    expected.push(`${label} -> ${allowed}`)
  }
  for (const shape of IMAGE_PATHS) {
    for (const operation of IMAGE_OPERATIONS) {
      const allowed = shape === 'owner/todo' && writable
      const refused = operation === 'insert' ? '42501 row-level security' : 'none'
      const label = `${caller} caller, todo of ${owner}: ${operation} image at ${shape}`

      actual.push(`${label} -> ${await runImageCell(tx, cell, operation, imagePath(cell, shape))}`)
      expected.push(`${label} -> ${allowed ? 'effect' : refused}`)
    }
  }

  return { actual, expected }
}

describe.skipIf(!reachable)('demo fixture: shared board and abuse caps', () => {
  // MARK: - Shared board

  test('every visitor, owner and operation on todos and their images is allowed exactly when the shared-board rule says so', async () => {
    const boards = await inRolledBackTxn(db!, async (tx) => {
      const results = []

      // A Supabase project grants these to `authenticated` itself; the explicit grants stand in for them on a server that does not.
      await tx`grant usage on schema storage to authenticated`
      await tx`grant select, insert, update, delete on storage.objects to authenticated`

      for (const caller of CALLERS) {
        for (const owner of OWNERS) {
          results.push(await runBoard(tx, caller, owner))
        }
      }
      return results
    })
    const actual = boards.flatMap((board) => board.actual)

    expect(actual).toHaveLength(114)
    expect(actual).toEqual(boards.flatMap((board) => board.expected))
  })

  // MARK: - Row cap

  test(`todo number ${ROW_CAP + 1} is rejected with SQLSTATE 23514`, async () => {
    const outcome = await inTxn(db!, async (ctx) => {
      const visitor = await ctx.mintVisitor()

      await ctx.become(visitor)

      // One statement per row, as the push path issues them: a BEFORE ROW trigger counting inside a single multi-row INSERT would not see its own statement's earlier rows.
      const insert = (n: number): Promise<unknown> =>
        ctx.tx`insert into public.todos (id, user_id, title, done)
               values (gen_random_uuid(), ${visitor}, ${`todo ${n}`}, false)`

      for (let n = 1; n < ROW_CAP; n++) {
        await insert(n)
      }
      const atCap = await rejectionOf(() => insert(ROW_CAP))
      const overCap = await rejectionOf(() => insert(ROW_CAP + 1))

      return { atCap, overCap }
    })

    expect(outcome.atCap).toBeNull()
    expect(outcome.overCap?.sqlstate).toBe('23514')
    expect(outcome.overCap?.message).toContain('demo cap: 100 todos per visitor')
  })

  // MARK: - Churn cap

  test(`write number ${WRITE_CAP + 1} within the minute is rejected with SQLSTATE 23514`, async () => {
    const outcome = await inTxn(db!, async (ctx) => {
      const visitor = await ctx.mintVisitor()

      await ctx.become(visitor)

      // now() is the transaction timestamp, so every write below lands in the same minute bucket: the boundary is exact, not timing-dependent.
      const [todo] = await ctx.tx`
        insert into public.todos (id, user_id, title, done)
        values (gen_random_uuid(), ${visitor}, 'churn', false)
        returning id`
      const update = (n: number): Promise<unknown> =>
        ctx.tx`update public.todos set title = ${`churn ${n}`} where id = ${todo.id}::uuid`

      for (let n = 2; n < WRITE_CAP; n++) {
        await update(n)
      }
      const atCap = await rejectionOf(() => update(WRITE_CAP))
      const overCap = await rejectionOf(() => update(WRITE_CAP + 1))

      return { atCap, overCap }
    })

    expect(outcome.atCap).toBeNull()
    expect(outcome.overCap?.sqlstate).toBe('23514')
    expect(outcome.overCap?.message).toContain('demo cap: 300 writes per minute')
  })

  // MARK: - Attachments and helpers

  test("a visitor reads no other visitor's attachment metadata row, while its owner does", async () => {
    const seen = await inTxn(db!, async (ctx) => {
      const owner = await ctx.mintVisitor()
      const peer = await ctx.mintVisitor()
      const todo = await ctx.seedTodo(owner, 'carries an image')
      const path = `${owner}/${todo}/${crypto.randomUUID()}.jpg`

      await ctx.tx`
        insert into kizunasync.attachments (id, bucket_id, object_path, sha256, size, media_type, created_by)
        values (gen_random_uuid(), 'todos', ${path}, ${'a'.repeat(64)}, 10, 'image/jpeg', ${owner}::uuid)`
      const countAs = async (visitor: string): Promise<number> => {
        await ctx.become(visitor)
        const [row] = await ctx.tx`select count(*)::int as n from kizunasync.attachments where object_path = ${path}`

        return row.n as number
      }

      return { byPeer: await countAs(peer), byOwner: await countAs(owner) }
    })

    expect(seen).toEqual({ byPeer: 0, byOwner: 1 })
  })

  test("an image path is writable only under the todo's owner and then the todo", async () => {
    const verdicts = await inTxn(db!, async (ctx) => {
      const owner = await ctx.mintVisitor()
      const editor = await ctx.mintVisitor()
      const todo = await ctx.seedTodo(owner, 'carries an image')
      const file = `${crypto.randomUUID()}.jpg`

      await ctx.become(editor)
      const writable = async (path: string): Promise<boolean> => {
        const [row] = await ctx.tx`select public.todo_image_writable(${path}) as ok`

        return row.ok as boolean
      }

      return {
        ownerThenTodo: await writable(`${owner}/${todo}/${file}`),
        editorThenTodo: await writable(`${editor}/${todo}/${file}`),
        strangerThenTodo: await writable(`${crypto.randomUUID()}/${todo}/${file}`),
        notAUuidThenTodo: await writable(`not-a-uuid/${todo}/${file}`),
        ownerThenNoTodo: await writable(`${owner}/${crypto.randomUUID()}/${file}`),
      }
    })

    expect(verdicts).toEqual({
      ownerThenTodo: true,
      editorThenTodo: false,
      strangerThenTodo: false,
      notAUuidThenTodo: false,
      ownerThenNoTodo: false,
    })
  })

  test('the anonymity probe is executable by authenticated alone', async () => {
    const [grants] = await db!`
      select
        has_function_privilege('anon', 'public.todo_owner_is_anonymous(uuid)', 'execute') as anon,
        has_function_privilege('authenticated', 'public.todo_owner_is_anonymous(uuid)', 'execute') as authenticated,
        has_function_privilege('service_role', 'public.todo_owner_is_anonymous(uuid)', 'execute') as service_role`

    expect(grants).toEqual({ anon: false, authenticated: true, service_role: false })
  })

  // Supabase's default privileges grant EXECUTE on a new function in `public` to each API role by name, which a revoke from PUBLIC leaves in place; the explicit grant below stands in for that entry.
  test('no API role executes the reaper, even with an explicit EXECUTE grant in place', async () => {
    const grants = await inTxn(db!, async (ctx) => {
      await ctx.tx`grant execute on function public.reap_demo_visitors() to anon, authenticated`
      await ctx.tx.unsafe(exampleSection("Reaper: a visitor's rows die with the visitor", 'Reaper schedule'))
      const [row] = await ctx.tx`
        select
          has_function_privilege('anon', 'public.reap_demo_visitors()', 'execute') as anon,
          has_function_privilege('authenticated', 'public.reap_demo_visitors()', 'execute') as authenticated`

      return { anon: row.anon as boolean, authenticated: row.authenticated as boolean }
    })

    expect(grants).toEqual({ anon: false, authenticated: false })
  })

  test('the churn counter table is unreachable by the API roles', async () => {
    const grants = await db!`
      select grantee, privilege_type
      from information_schema.role_table_grants
      where table_schema = 'public'
        and table_name = 'demo_write_counters'
        and grantee in ('anon', 'authenticated', 'service_role')`

    expect(grants.length).toBe(0)
  })

  test('the grant matrix names every function the fixture defines', () => {
    const defined = [...EXAMPLE_SQL.matchAll(/create (?:or replace )?function (public\.\w+)\s*\(/g)].map((match) => match[1])
    const covered = Object.keys(EXAMPLE_FUNCTIONS).map((signature) => signature.slice(0, signature.indexOf('(')))

    expect([...new Set(defined)].sort()).toEqual(covered.sort())
  })

  test('PUBLIC and anon execute no fixture function, and authenticated only the helpers its policies call', async () => {
    expect(await readFunctionGrants(db!)).toEqual(EXPECTED_FUNCTION_GRANTS)
  })

  // Supabase's default privileges grant EXECUTE on a new function in `public` to each API role by name; the explicit grants stand in for those entries before the fixture's own grant statements run again.
  test('the fixture grant statements hold where every API role holds an explicit EXECUTE grant', async () => {
    const grants = await inTxn(db!, async (ctx) => {
      for (const signature of Object.keys(EXAMPLE_FUNCTIONS)) {
        await ctx.tx.unsafe(`grant execute on function ${signature} to public, anon, authenticated`)
      }
      for (const statement of EXAMPLE_FUNCTION_PRIVILEGES) {
        await ctx.tx.unsafe(statement)
      }
      return readFunctionGrants(ctx.tx)
    })

    expect(grants).toEqual(EXPECTED_FUNCTION_GRANTS)
  })

  test('the reaper runs with an empty search_path', async () => {
    const [row] = await db!`select proconfig from pg_proc where oid = 'public.reap_demo_visitors()'::regprocedure`

    expect(row.proconfig).toEqual(['search_path=""'])
  })

  // MARK: - Title length

  test(`a title of ${TITLE_MAX_LENGTH} code points is accepted and one of ${TITLE_MAX_LENGTH + 1} is refused with SQLSTATE 23514`, async () => {
    const outcome = await inTxn(db!, async (ctx) => {
      const visitor = await ctx.mintVisitor()

      await ctx.become(visitor)
      const insert = (title: string): Promise<unknown> =>
        ctx.tx`insert into public.todos (id, user_id, title, done)
               values (gen_random_uuid(), ${visitor}, ${title}, false)`
      const atLimit = await rejectionOf(() => insert('t'.repeat(TITLE_MAX_LENGTH)))
      // An astral code point is two UTF-16 units and four bytes, and still one character.
      const astralAtLimit = await rejectionOf(() => insert(String.fromCodePoint(0x1f600).repeat(TITLE_MAX_LENGTH)))
      const overLimit = await rejectionOf(() => insert('t'.repeat(TITLE_MAX_LENGTH + 1)))

      return { atLimit, astralAtLimit, overLimit }
    })

    expect(outcome.atLimit).toBeNull()
    expect(outcome.astralAtLimit).toBeNull()
    expect(outcome.overLimit?.sqlstate).toBe('23514')
    expect(outcome.overLimit?.message).toContain(TITLE_CHECK)
  })

  test(`push applies a ${TITLE_MAX_LENGTH}-character title and answers a ${TITLE_MAX_LENGTH + 1}-character one with CONSTRAINT`, async () => {
    const outcome = await inTxn(db!, async (ctx) => {
      const visitor = await ctx.mintVisitor()
      const kept = crypto.randomUUID()
      const refused = crypto.randomUUID()
      const atLimit = 'k'.repeat(TITLE_MAX_LENGTH)
      const overLimit = 'k'.repeat(TITLE_MAX_LENGTH + 1)

      await ctx.become(visitor)
      const verdicts = await pushBatch(ctx.tx, [
        { mutation_id: crypto.randomUUID(), table: 'todos', pk: kept, op: 'insert', columns: { user_id: visitor, title: atLimit, done: false } },
        { mutation_id: crypto.randomUUID(), table: 'todos', pk: refused, op: 'insert', columns: { user_id: visitor, title: overLimit, done: false } },
        { mutation_id: crypto.randomUUID(), table: 'todos', pk: kept, op: 'update', columns: { title: overLimit } },
      ])

      await ctx.becomeSuperuser()
      const rows = await ctx.tx`
        select id::text as id, title from public.todos where id in (${kept}::uuid, ${refused}::uuid)`

      return {
        verdicts: verdicts.map((verdict) => ({ verdict: verdict.verdict, reason: verdict.reason ?? null })),
        rows: rows.map((row: { id: string; title: string }) => ({ id: row.id, title: row.title })),
        kept,
        atLimit,
      }
    })

    expect(outcome.verdicts).toEqual([
      { verdict: 'applied', reason: null },
      { verdict: 'rejected', reason: 'CONSTRAINT' },
      { verdict: 'rejected', reason: 'CONSTRAINT' },
    ])
    expect(outcome.rows).toEqual([{ id: outcome.kept, title: outcome.atLimit }])
  })

  test('the title-length section adds the check to a todos table that lacks it, and a second run changes nothing', async () => {
    const checks = await inTxn(db!, async (ctx) => {
      const titleChecks = async (): Promise<string[]> => {
        const rows = await ctx.tx`
          select pg_get_constraintdef(oid) as definition
          from pg_constraint
          where conrelid = 'public.todos'::regclass and conname = ${TITLE_CHECK}`

        return rows.map((row: { definition: string }) => row.definition)
      }

      await ctx.tx.unsafe(`alter table public.todos drop constraint ${TITLE_CHECK}`)
      const dropped = await titleChecks()

      await ctx.tx.unsafe(exampleSection('Title length', 'Grants'))
      const added = await titleChecks()

      await ctx.tx.unsafe(exampleSection('Title length', 'Grants'))
      const rerun = await titleChecks()

      return { dropped, added, rerun }
    })
    const definition = `CHECK ((char_length(title) <= ${TITLE_MAX_LENGTH}))`

    expect(checks).toEqual({ dropped: [], added: [definition], rerun: [definition] })
  })

  // MARK: - Labels and image path size

  test('labels and an image path at their byte limits are accepted and one byte more is refused with SQLSTATE 23514', async () => {
    const outcome = await inTxn(db!, async (ctx) => {
      const visitor = await ctx.mintVisitor()

      await ctx.become(visitor)
      const insert = (labelLength: number, path: string): Promise<TRejection> =>
        rejectionOf(() => inSavepoint(ctx.tx, () => ctx.tx`
          insert into public.todos (id, user_id, title, labels, image_path)
          values (gen_random_uuid(), ${visitor}, 'sized', array[repeat('a', ${labelLength}::int)], ${path})`))

      return {
        atLimit: await insert(LABEL_MAX_LENGTH, 'p'.repeat(IMAGE_PATH_MAX_BYTES)),
        labelsOver: await insert(LABEL_MAX_LENGTH + 1, 'p'),
        pathOver: await insert(1, 'p'.repeat(IMAGE_PATH_MAX_BYTES + 1)),
        // Two bytes a character: half the limit in characters is already over it in bytes.
        wideOver: await insert(1, 'é'.repeat(IMAGE_PATH_MAX_BYTES / 2 + 1)),
      }
    })

    expect(outcome.atLimit).toBeNull()
    expect(outcome.labelsOver?.message).toContain('todos_labels_size')
    expect(outcome.pathOver?.message).toContain('todos_image_path_length')
    expect(outcome.wideOver?.message).toContain('todos_image_path_length')
    expect([outcome.labelsOver?.sqlstate, outcome.pathOver?.sqlstate, outcome.wideOver?.sqlstate]).toEqual(['23514', '23514', '23514'])
  })

  test('push answers an oversized insert, update and arrayUnion with CONSTRAINT and keeps the row as it was', async () => {
    const outcome = await inTxn(db!, async (ctx) => {
      const visitor = await ctx.mintVisitor()
      const kept = crypto.randomUUID()
      const overLabels = ['a'.repeat(LABEL_MAX_LENGTH + 1)]
      const overPath = 'p'.repeat(IMAGE_PATH_MAX_BYTES + 1)
      const insert = (pk: string, columns: Record<string, unknown>) => ({
        mutation_id: crypto.randomUUID(), table: 'todos', pk, op: 'insert', columns: { user_id: visitor, title: 'sized', ...columns },
      })
      const update = (columns: Record<string, unknown>, transforms?: Record<string, unknown>) => ({
        mutation_id: crypto.randomUUID(), table: 'todos', pk: kept, op: 'update', columns, transforms,
      })

      await ctx.become(visitor)
      const verdicts = await pushBatch(ctx.tx, [
        insert(kept, { labels: ['a'.repeat(1500)] }),
        insert(crypto.randomUUID(), { labels: overLabels }),
        insert(crypto.randomUUID(), { image_path: overPath }),
        update({ labels: overLabels }),
        update({ image_path: overPath }),
        update({}, { labels: { op: 'arrayUnion', values: ['b'.repeat(1000)] } }),
      ])

      await ctx.becomeSuperuser()
      const rows = await ctx.tx`
        select octet_length(labels::text) as labels_bytes, image_path from public.todos where user_id = ${visitor}::uuid`

      return {
        verdicts: verdicts.map((verdict) => verdict.reason ?? verdict.verdict),
        rows: rows.map((row: { labels_bytes: number; image_path: string | null }) => ({ ...row })),
      }
    })

    expect(outcome.verdicts).toEqual(['applied', 'CONSTRAINT', 'CONSTRAINT', 'CONSTRAINT', 'CONSTRAINT', 'CONSTRAINT'])
    expect(outcome.rows).toEqual([{ labels_bytes: 1502, image_path: null }])
  })

  test('the size section adds both checks to a todos table that lacks them, and a second run changes nothing', async () => {
    const checks = await inTxn(db!, async (ctx) => {
      const sizeChecks = async (): Promise<string[]> => {
        const rows = await ctx.tx`
          select conname::text as name from pg_constraint
          where conrelid = 'public.todos'::regclass and conname in ('todos_labels_size', 'todos_image_path_length')
          order by conname`

        return rows.map((row: { name: string }) => row.name)
      }

      for (const name of SIZE_CHECKS) {
        await ctx.tx.unsafe(`alter table public.todos drop constraint ${name}`)
      }
      const dropped = await sizeChecks()

      await ctx.tx.unsafe(exampleSection('Labels and image path size', 'Grants'))
      const added = await sizeChecks()

      await ctx.tx.unsafe(exampleSection('Labels and image path size', 'Grants'))

      return { dropped, added, rerun: await sizeChecks() }
    })

    expect(checks).toEqual({ dropped: [], added: SIZE_CHECKS, rerun: SIZE_CHECKS })
  })

  // MARK: - Fixed owner

  test('a direct update that changes user_id is refused with SQLSTATE 23514 naming the column', async () => {
    const rejection = await inTxn(db!, async (ctx) => {
      const visitor = await ctx.mintVisitor()
      const peer = await ctx.mintVisitor()
      const todo = await ctx.seedTodo(visitor, 'mine')

      await ctx.become(visitor)

      // The UPDATE policy admits a row any anonymous visitor owns, so only the owner trigger refuses handing the todo to a peer.
      return rejectionOf(() => ctx.tx`update public.todos set user_id = ${peer}::uuid where id = ${todo}::uuid`)
    })

    expect(rejection?.sqlstate).toBe('23514')
    expect(rejection?.message).toContain('user_id')
  })

  test('push applies an insert naming user_id and a title update, and answers a user_id change with CONSTRAINT', async () => {
    const outcome = await inTxn(db!, async (ctx) => {
      const visitor = await ctx.mintVisitor()
      const peer = await ctx.mintVisitor()
      const todo = crypto.randomUUID()

      await ctx.become(visitor)
      const verdicts = await pushBatch(ctx.tx, [
        { mutation_id: crypto.randomUUID(), table: 'todos', pk: todo, op: 'insert', columns: { user_id: visitor, title: 'mine', done: false } },
        { mutation_id: crypto.randomUUID(), table: 'todos', pk: todo, op: 'update', columns: { user_id: peer } },
        { mutation_id: crypto.randomUUID(), table: 'todos', pk: todo, op: 'update', columns: { title: 'still mine' } },
      ])

      await ctx.becomeSuperuser()
      const [row] = await ctx.tx`select user_id::text as user_id, title from public.todos where id = ${todo}::uuid`

      return {
        verdicts: verdicts.map((verdict) => ({ verdict: verdict.verdict, reason: verdict.reason ?? null })),
        row: { userId: row.user_id as string, title: row.title as string },
        visitor,
      }
    })

    expect(outcome.verdicts).toEqual([
      { verdict: 'applied', reason: null },
      { verdict: 'rejected', reason: 'CONSTRAINT' },
      { verdict: 'applied', reason: null },
    ])
    expect(outcome.row).toEqual({ userId: outcome.visitor, title: 'still mine' })
  })

  test('an update that leaves user_id as it is applies, whether or not it names the column', async () => {
    const after = await inTxn(db!, async (ctx) => {
      const visitor = await ctx.mintVisitor()
      const todo = await ctx.seedTodo(visitor, 'mine')

      await ctx.become(visitor)
      await ctx.tx`update public.todos set title = 'renamed' where id = ${todo}::uuid`
      await ctx.tx`update public.todos set user_id = ${visitor}::uuid, done = true where id = ${todo}::uuid`

      await ctx.becomeSuperuser()
      const [row] = await ctx.tx`select user_id::text as user_id, title, done from public.todos where id = ${todo}::uuid`

      return { userId: row.user_id as string, title: row.title as string, done: row.done as boolean, visitor }
    })

    expect(after).toEqual({ userId: after.visitor, title: 'renamed', done: true, visitor: after.visitor })
  })

  test('the fixed-owner section installs its trigger on a todos table that lacks it, and a second run changes nothing', async () => {
    const triggers = await inTxn(db!, async (ctx) => {
      const ownerTriggers = async (): Promise<string[]> => {
        const rows = await ctx.tx`
          select pg_get_triggerdef(oid) as definition
          from pg_trigger
          where tgrelid = 'public.todos'::regclass and tgname = ${OWNER_TRIGGER}`

        return rows.map((row: { definition: string }) => row.definition)
      }

      await ctx.tx.unsafe(`drop trigger ${OWNER_TRIGGER} on public.todos`)
      const dropped = await ownerTriggers()

      await ctx.tx.unsafe(exampleSection('Fixed owner', 'Title length'))
      const added = await ownerTriggers()

      await ctx.tx.unsafe(exampleSection('Fixed owner', 'Title length'))
      const rerun = await ownerTriggers()

      return { dropped, added, rerun }
    })
    const definition = `CREATE TRIGGER ${OWNER_TRIGGER} BEFORE UPDATE ON public.todos FOR EACH ROW EXECUTE FUNCTION todos_keep_user_id()`

    expect(triggers).toEqual({ dropped: [], added: [definition], rerun: [definition] })
  })
})
