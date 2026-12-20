/**
 * The schedule surface of kizunasync._settings against real Postgres: the crontab
 * grammar the check constraints enforce, and kizunasync._schedule_jobs() applying
 * those columns to pg_cron.
 *
 * The grammar cases are pure function calls. The re-apply case runs on every
 * database, and checks the jobs in cron.job only where pg_cron is installed;
 * elsewhere it checks what kizunasync._schedule_jobs() reports. The install
 * block is the one statement Supabase documents, with no grant on the `cron`
 * schema, in the pack and in the demo hardening file alike. Every write runs in a
 * rolled-back transaction.
 */

import { describe, expect, test } from 'bun:test'
import { SQL } from 'bun'
import * as fc from 'fast-check'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { withSession } from './support/session'
import { closeAfterAll, inRolledBackTxn, inSavepoint, type TConn } from './support/transaction'

const DB_URL =
  process.env.SUPABASE_DB_URL ?? 'postgresql://postgres:postgres@127.0.0.1:55322/postgres'

let db: SQL | null = null
let reachable = false
let cronInstalled = false
let cronCreatable = false
let cronDatabase: string | null = null
let hasJobsStatus = false

try {
  const probe = new SQL(DB_URL)

  await probe`select 1`
  const [row] = await probe`
    select
      exists (select 1 from pg_extension where extname = 'pg_cron') as installed,
      exists (select 1 from pg_available_extensions where name = 'pg_cron') as available,
      current_database() = current_setting('cron.database_name', true) as in_cron_database,
      current_setting('cron.database_name', true) as cron_database,
      exists (
        select 1 from pg_proc p
        join pg_namespace n on n.oid = p.pronamespace
        where n.nspname = 'kizunasync' and p.proname = 'jobs_status'
      ) as has_jobs_status`
  const facts = row as {
    installed: boolean
    available: boolean
    in_cron_database: boolean | null
    cron_database: string | null
    has_jobs_status: boolean
  }

  cronInstalled = facts.installed
  cronCreatable = facts.available && facts.in_cron_database === true
  cronDatabase = facts.cron_database
  hasJobsStatus = facts.has_jobs_status
  db = probe
  reachable = true
} catch (error) {
  console.warn(
    `[settings-schedules] SKIPPED: no Postgres at ${DB_URL}. Run \`bun run db:start\` or set ` +
      `SUPABASE_DB_URL. (${error instanceof Error ? error.message : String(error)})`,
  )
}

if (reachable && !cronInstalled) {
  console.warn(
    `[settings-schedules] SKIPPED (scheduling only): pg_cron is not installed on ${DB_URL}, so ` +
      'kizunasync._schedule_jobs() has no cron.job to write. The extension exists only in the ' +
      'database named by cron.database_name, which a scratch database is not. Only the cron.job half ' +
      'of the re-apply case and the two jobs_status cases that need pg_cron do not run.',
  )
}

if (reachable && !cronCreatable) {
  console.warn(
    `[settings-schedules] SKIPPED (pg_cron install block): pg_cron can be created only in the database ` +
      `named by cron.database_name (${cronDatabase ?? 'unset'}), and ${DB_URL} is not it, so the pack's ` +
      'install block absorbs the refusal and _schedule_jobs() has no cron.job to write.',
  )
}

closeAfterAll(db)

const vectors = JSON.parse(
  readFileSync(join(import.meta.dir, 'fixtures/cron-schedule-vectors.json'), 'utf8'),
) as { accepted: string[]; refused: string[] }

const ACCEPTED = vectors.accepted
const REFUSED = vectors.refused

const PACK_SQL = readFileSync(join(import.meta.dir, '../supabase/migrations/0001_kizuna_init.sql'), 'utf8')
const DEMO_SQL = readFileSync(join(import.meta.dir, '../supabase/demo/0001_public_demo_hardening.sql'), 'utf8')

/** Supabase's documented install, guarded so every refusal that means "no cron here" leaves the migration clean. */
const CRON_INSTALL_BLOCK = `do $$
begin
  create extension if not exists pg_cron with schema pg_catalog;
exception
  when undefined_file or feature_not_supported or insufficient_privilege
    or object_not_in_prerequisite_state or raise_exception then
    null;
end $$;`

// MARK: - Generated settings

/** One crontab item inside `low..high`: every value, every nth, one value, or a range. A step never qualifies a lone value. */
const cronItemArb = (low: number, high: number): fc.Arbitrary<string> => {
  const valueArb = fc.integer({ min: low, max: high })
  const rangeArb = fc.tuple(valueArb, valueArb).map((ends) => ends.sort((a, b) => a - b).join('-'))

  return fc.oneof(fc.constant('*'), fc.integer({ min: 1, max: high }).map((step) => `*/${step}`), valueArb.map(String), rangeArb)
}

const cronFieldArb = ([low, high]: readonly [number, number]): fc.Arbitrary<string> =>
  fc.array(cronItemArb(low, high), { minLength: 1, maxLength: 3 }).map((items) => items.join(','))

const FIELD_BOUNDS = [[0, 59], [0, 23], [1, 31], [1, 12], [0, 7]] as const
const DEFAULT_SCHEDULES = ['16 3 * * *', '47 3 * * *', '31 3 * * *']
const scheduleArb = fc
  .tuple(...FIELD_BOUNDS.map(cronFieldArb))
  .map((fields) => fields.join(' '))
  .filter((schedule) => !DEFAULT_SCHEDULES.includes(schedule))

const settingsArb = fc.record({
  schedules: fc.uniqueArray(scheduleArb, { minLength: 3, maxLength: 3 }),
  max_batch_size: fc.option(fc.integer({ min: 1, max: 100_000 }), { nil: null }),
  require_atomic: fc.boolean(),
  client_ttl_days: fc.integer({ min: 1, max: 3650 }),
  hlc_max_skew_ms: fc.integer({ min: 0, max: 600_000 }),
  tombstone_ttl_days: fc.integer({ min: 1, max: 3650 }),
  max_pull_scan: fc.integer({ min: 1, max: 1_000_000 }),
})

type TGeneratedSettings = typeof settingsArb extends fc.Arbitrary<infer T> ? T : never

/** Writes the generated row, applies the pack `times` times, and reads what the row and the jobs then say. */
async function reapply(conn: TConn, { schedules, ...columns }: TGeneratedSettings, times: number): Promise<void> {
  const [reap, compact, prune] = schedules as [string, string, string]
  const row = { ...columns, reap_schedule: reap, compact_schedule: compact, client_prune_schedule: prune }
  const jobs = { 'kizunasync-compact-changelog': compact, 'kizunasync-prune-clients': prune, 'kizunasync-reap-tombstones': reap }

  await conn`update kizunasync._settings set ${conn(row)} where id`

  for (let time = 0; time < times; time++) {
    await conn.unsafe(PACK_SQL)
  }
  const [kept] = await conn`select to_jsonb(s) - 'id' as settings from kizunasync._settings s`
  const [cron] = await conn`select exists (select 1 from pg_extension where extname = 'pg_cron') as installed`
  const installed = cron.installed as boolean
  // Read before the function is called again, so the jobs are the ones the pack's own install scheduled.
  const scheduled = installed
    ? await conn`select jobname::text as jobname, schedule::text as schedule from cron.job
        where jobname in ('kizunasync-compact-changelog', 'kizunasync-prune-clients', 'kizunasync-reap-tombstones')
        order by jobname`
    : []
  const [report] = await conn`select kizunasync._schedule_jobs() as applied`

  expect(kept.settings).toEqual(row)
  expect(Object.fromEntries(scheduled.map((job: { jobname: string; schedule: string }) => [job.jobname, job.schedule]))).toEqual(installed ? jobs : {})
  expect(report.applied).toEqual(expect.objectContaining({ pg_cron: installed, jobs }))
}

/** The `do` block of `sql` that creates pg_cron, empty when there is none. */
function cronInstallBlock(sql: string): string {
  return sql.match(/do \$\$\nbegin\n {2}create extension if not exists pg_cron[\s\S]*?end \$\$;/)?.[0] ?? ''
}

describe.skipIf(!reachable)('kizunasync._is_cron_schedule', () => {
  test('accepts the five-field crontab shapes the pack schedules with', async () => {
    const results = await Promise.all(
      ACCEPTED.map(async (schedule) => {
        const [row] = await db!`select kizunasync._is_cron_schedule(${schedule}) as ok`

        return { schedule, ok: (row as { ok: boolean }).ok }
      }),
    )

    expect(results.filter((r) => !r.ok).map((r) => r.schedule)).toEqual([])
  })

  test('refuses names, seconds, macros and out-of-range fields', async () => {
    const results = await Promise.all(
      REFUSED.map(async (schedule) => {
        const [row] = await db!`select kizunasync._is_cron_schedule(${schedule}) as ok`

        return { schedule, ok: (row as { ok: boolean }).ok }
      }),
    )

    expect(results.filter((r) => r.ok).map((r) => r.schedule)).toEqual([])
  })

  test('a null schedule is not a schedule', async () => {
    const [row] = await db!`select kizunasync._is_cron_schedule(null) as ok`

    expect((row as { ok: boolean }).ok).toBe(false)
  })

  test('the check constraint refuses a malformed schedule write', async () => {
    let refused = false

    try {
      await inRolledBackTxn(db!, async (tx) => {
        await tx`update kizunasync._settings set reap_schedule = '@midnight' where id`

        return true
      })
    } catch {
      refused = true
    }
    expect(refused).toBe(true)
  })
})

describe.skipIf(!reachable)('a re-applied pack', () => {
  test('a re-applied pack keeps the project settings and schedules the jobs from them', async () => {
    await withSession(async (conn) => {
      await conn`begin`

      try {
        await fc.assert(
          fc.asyncProperty(settingsArb, fc.constantFrom(1, 2), async (settings, times) => {
            await inSavepoint(conn, () => reapply(conn, settings, times))
          }),
          { seed: 5171, numRuns: 5 },
        )
      } finally {
        await conn`rollback`
      }
    })
  })
})

describe('the pg_cron install block', () => {
  test('the pack creates the extension and grants nothing on the cron schema', () => {
    expect(cronInstallBlock(PACK_SQL)).toBe(CRON_INSTALL_BLOCK)
    expect(PACK_SQL).not.toMatch(/grant [^;]*schema cron/)
    expect(PACK_SQL).not.toMatch(/undefined_object/)
  })

  test('the demo hardening file runs the same block and grants nothing on the cron schema', () => {
    expect(cronInstallBlock(DEMO_SQL)).toBe(CRON_INSTALL_BLOCK)
    expect(DEMO_SQL).not.toMatch(/grant [^;]*schema cron/)
  })
})

describe.skipIf(!reachable || !cronCreatable)('the pg_cron install block on a database cron runs in', () => {
  test('_schedule_jobs() schedules the three jobs right after the block', async () => {
    const captured = await inRolledBackTxn(db!, async (tx) => {
      await tx.unsafe(cronInstallBlock(PACK_SQL))
      const [row] = await tx`select kizunasync._schedule_jobs() as applied`
      const applied = (row as { applied: { pg_cron: boolean } }).applied
      const jobs = ((await tx`
        select jobname from cron.job
         where jobname in ('kizunasync-reap-tombstones', 'kizunasync-compact-changelog', 'kizunasync-prune-clients')
         order by jobname`) as unknown as { jobname: string }[]).map((job) => job.jobname)

      return { applied, jobs }
    })
    const applied = captured.applied
    const jobs = captured.jobs

    expect(applied?.pg_cron).toBe(true)
    expect(jobs).toEqual(['kizunasync-compact-changelog', 'kizunasync-prune-clients', 'kizunasync-reap-tombstones'])
  })
})

describe.skipIf(!reachable || !hasJobsStatus)('kizunasync.jobs_status', () => {
  interface IJobStatus {
    jobname: string
    schedule: string
    active: boolean
    last_start: Date | null
    last_status: string | null
    last_message: string | null
  }

  const read = async (): Promise<IJobStatus[]> => {
    const rows = await db!`select * from kizunasync.jobs_status()`

    return rows as unknown as IJobStatus[]
  }

  test.skipIf(!cronInstalled)('lists the three pack jobs with their settings schedules', async () => {
    const [settings] = await db!`
      select reap_schedule, compact_schedule, client_prune_schedule from kizunasync._settings`
    const expected = settings as {
      reap_schedule: string
      compact_schedule: string
      client_prune_schedule: string
    }
    const rows = await read()

    expect(rows.map((r) => r.jobname)).toEqual([
      'kizunasync-compact-changelog',
      'kizunasync-prune-clients',
      'kizunasync-reap-tombstones',
    ])
    expect(rows.map((r) => r.schedule)).toEqual([
      expected.compact_schedule,
      expected.client_prune_schedule,
      expected.reap_schedule,
    ])
    expect(rows.every((r) => r.active)).toBe(true)

    // A job that has not run yet reports its schedule with a null run, never a row that pretends it ran.
    for (const row of rows) {
      if (row.last_start === null) {
        expect(row.last_status).toBeNull()
        expect(row.last_message).toBeNull()
      } else {
        expect(typeof row.last_status).toBe('string')
      }
    }
  })

  test.skipIf(!cronInstalled)('never reports a job the pack did not schedule', async () => {
    const rows = await read()

    expect(rows.filter((r) => !r.jobname.startsWith('kizunasync-'))).toEqual([])
    expect(rows.some((r) => r.jobname === 'kizunasync-demo-reap-visitors')).toBe(false)
  })

  test.skipIf(cronInstalled)('returns no rows where pg_cron is absent', async () => {
    expect(await read()).toEqual([])
  })

  // Two layers refuse a client, and both matter. The EXECUTE grant stops a request that has already become `authenticated` or `anon`, and the in-body guard stops a caller that can execute but carries a client JWT. The operator passes both: it arrives as service_role with a service_role claim.
  const callAs = async (role: string | null, claimRole: string): Promise<string> => {
    try {
      await inRolledBackTxn(db!, async (tx) => {
        const claims = JSON.stringify({ sub: crypto.randomUUID(), role: claimRole })

        await tx`select set_config('request.jwt.claims', ${claims}, true)`

        if (role !== null) {
          await tx.unsafe(`set local role ${role}`)
        }
        await tx`select * from kizunasync.jobs_status()`

        return true
      })

      return 'returned'
    } catch (error) {
      return error instanceof Error ? error.message : String(error)
    }
  }

  test('the service role reads it, the client roles are refused by the grant', async () => {
    expect(await callAs('service_role', 'service_role')).toBe('returned')
    expect(await callAs('authenticated', 'authenticated')).toContain('permission denied')
    expect(await callAs('anon', 'anon')).toContain('permission denied')
  })

  test('the guard admits a service_role claim and refuses every other one', async () => {
    expect(await callAs(null, 'service_role')).toBe('returned')
    expect(await callAs(null, 'authenticated')).toContain('not a client RPC')
    expect(await callAs(null, 'anon')).toContain('not a client RPC')
  })
})
