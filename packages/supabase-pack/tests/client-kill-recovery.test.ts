/**
 * The client killed with SIGKILL while it writes and syncs, against real
 * Postgres. Two devices of one account are started and killed again and again
 * over a network that drops requests and loses replies after the server has
 * committed. Each keeps changing the rows it wrote before earlier kills, and
 * both edit one shared row. Then both drain. Every acknowledged insert or update
 * must be on the server at that version or later, every acknowledged delete must
 * stay gone, and both devices must match the server. Skips loudly when no DB is
 * reachable or the native addon is not built.
 *
 * KZ_KILL_ROUNDS sets the kills per device.
 */

import { afterAll, describe, expect, test } from 'bun:test'
import { appendFileSync, existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createKizunaSync, defineConfig, type IKizunaSync } from '@kizunasync/core'
import { loadNapiAddon } from '@kizunasync/core/conformance'
import { readKillLog } from './support/kill-log'
import { connectOrSkip, DB_URL } from './support/pg'
import { sqlRemote } from './support/sql-remote'

const ROUNDS = Number(process.env.KZ_KILL_ROUNDS ?? 15)
const DEVICES = ['one', 'two']
const TABLE = '_client_kill_recovery'
const TEST_TIMEOUT_MS = 60_000 + ROUNDS * 3_000

const { db, reachable } = await connectOrSkip('client-kill-recovery')
const addon = loadNapiAddon()

if (reachable && addon === null) {
  console.warn('[client-kill-recovery] SKIPPED: no native addon. Run `bun run cargo:napi`.')
}

afterAll(async () => {
  await db?.end()
})

/** Starts a device, lets it work for a random moment, kills it. */
async function killOnce(args: string[]): Promise<NodeJS.Signals | number | null> {
  const child = Bun.spawn(['bun', join(import.meta.dir, 'support/kill-device.ts'), ...args], {
    env: { ...process.env, SUPABASE_DB_URL: DB_URL },
    stdout: 'ignore',
    stderr: 'inherit',
  })

  await Bun.sleep(500 + Math.random() * 900)
  child.kill('SIGKILL')
  await child.exited

  return child.signalCode
}

describe.skipIf(!reachable || addon === null)('a client killed while syncing', () => {
  test(
    'keeps every acknowledged write through repeated SIGKILLs',
    async () => {
      const sql = db!
      const dir = mkdtempSync(join(tmpdir(), 'kz-kill-'))
      const faultLog = join(dir, 'faults.log')
      const user = crypto.randomUUID()
      const shared = crypto.randomUUID()
      const apps: IKizunaSync[] = []
      const remotes: Array<ReturnType<typeof sqlRemote>> = []

      await sql.unsafe(`
        drop table if exists public.${TABLE} cascade;
        create table public.${TABLE} (id uuid primary key, user_id uuid not null, body text not null);
        alter table public.${TABLE} enable row level security;
        grant select, insert, update, delete on public.${TABLE} to authenticated;
        create policy own_rows on public.${TABLE} for all to authenticated
          using (user_id = (select auth.uid())) with check (user_id = (select auth.uid()));
        create trigger kizunasync_track_change after insert or update on public.${TABLE}
          for each row execute function kizunasync.track_change();
        create trigger kizunasync_track_delete after delete on public.${TABLE}
          for each row execute function kizunasync.track_delete();
      `)
      await sql`
        insert into kizunasync._config (table_name, sync_mode, bucket_column, min_schema_version, register_clients)
        values (${TABLE}, 'read-write', null, 1, false)
        on conflict (table_name) do nothing`
      await sql`insert into auth.users (id, is_anonymous) values (${user}::uuid, true)`
      await sql.unsafe(`insert into public.${TABLE} (id, user_id, body) values ($1::uuid, $2::uuid, 'v0')`, [shared, user])

      try {
        const signals = await Promise.all(
          DEVICES.map(async (device) => {
            const seen: Array<NodeJS.Signals | number | null> = []

            for (let round = 0; round < ROUNDS; round++) {
              appendFileSync(join(dir, `${device}.log`), '')
              seen.push(
                await killOnce([
                  join(dir, `${device}.db`),
                  join(dir, `${device}.log`),
                  faultLog,
                  user,
                  TABLE,
                  shared,
                ]),
              )
            }
            return seen
          }),
        )

        // A child that died on its own would make the run prove nothing.
        expect(signals.flat().filter((signal) => signal === 'SIGKILL')).toHaveLength(DEVICES.length * ROUNDS)

        const versions = new Map<string, number>()
        const deleted = new Set<string>()

        for (const device of DEVICES) {
          const log = readKillLog(join(dir, `${device}.log`))

          for (const [id, version] of log.versions) {
            versions.set(id, Math.max(versions.get(id) ?? 0, version))
          }
          for (const id of log.deleted) {
            deleted.add(id)
          }
        }
        expect(versions.size).toBeGreaterThan(0)
        expect(deleted.size).toBeGreaterThan(0)
        expect(existsSync(faultLog)).toBe(true)

        const config = defineConfig({ tables: { [TABLE]: { sync: 'read-write' } } })

        for (const device of DEVICES) {
          const remote = sqlRemote({ user })

          remotes.push(remote)
          apps.push(
            createKizunaSync({ databasePath: join(dir, `${device}.db`) }, remote, config, {
              shouldSyncAutomatically: () => false,
            }),
          )
        }
        const queued = await Promise.all(apps.map((app) => app.getOutboxDepth()))

        // Drain both, then one more round so each sees what the other pushed last.
        for (let pass = 0; pass < 200; pass++) {
          for (const app of apps) {
            await app.sync()
          }
          if ((await Promise.all(apps.map((app) => app.getOutboxDepth()))).every((depth) => depth === 0) && pass > 3) {
            break
          }
        }

        const rows = await sql.unsafe(`select id::text as id, body from public.${TABLE} where user_id = $1`, [user])
        const server = new Map<string, string>(rows.map((row: { id: string; body: string }) => [row.id, row.body]))
        const lostWrites = [...versions].filter(([id]) => !server.has(id))
        const oldVersions = [...versions].filter(
          ([id, version]) => server.has(id) && Number(server.get(id)!.slice(1)) < version,
        )
        const resurrected = [...deleted].filter((id) => server.has(id))

        console.log(
          `[client-kill-recovery] ${DEVICES.length * ROUNDS} kills, ${versions.size} rows acknowledged, ` +
            `${deleted.size} deleted, ${server.size} on the server, ${readFileSync(faultLog, 'utf8').trim().split('\n').length} replies lost, ` +
            `queued at restart: ${queued.join(' and ')}`,
        )
        expect(lostWrites).toEqual([])
        expect(oldVersions).toEqual([])
        expect(resurrected).toEqual([])
        expect(server.has(shared)).toBe(true)
        expect(server.get(shared)).not.toBe('v0')

        for (const app of apps) {
          expect(await app.getOutboxDepth()).toBe(0)
          expect(await app.rejections()).toEqual([])

          const local = await app.from(TABLE).select('id,body').range(0, 999_999)

          expect(new Map((local.data as Array<{ id: string; body: string }>).map((row) => [row.id, row.body]))).toEqual(server)
        }
      } finally {
        for (const app of apps) {
          app.dispose()
        }
        for (const remote of remotes) {
          await remote.close()
        }
        await sql.unsafe(`drop table if exists public.${TABLE} cascade`)
        await sql`delete from kizunasync._changelog where table_name = ${TABLE}`
        await sql`delete from kizunasync._tombstones where table_name = ${TABLE}`
        await sql`delete from kizunasync._bucket_grants where table_name = ${TABLE}`
        await sql`delete from kizunasync._config where table_name = ${TABLE}`
        await sql`delete from kizunasync._verdicts where user_id = ${user}::uuid`
        await sql`delete from auth.users where id = ${user}::uuid`
        rmSync(dir, { recursive: true, force: true })
      }
    },
    TEST_TIMEOUT_MS,
  )
})
