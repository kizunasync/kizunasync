/**
 * kizunasync relies on NO default-privileges mechanism to lock down functions:
 * per PostgreSQL's documented behavior, a per-schema default-privileges entry is
 * ADDED to the built-in defaults and cannot SUBTRACT the built-in PUBLIC-execute
 * default a new function gets (see the Grants section of 0001_kizuna_init.sql).
 * Every function in the schema is locked by an explicit `revoke all on all
 * routines in schema kizunasync ...` at migration time; a migration that adds a
 * function must carry its own explicit revoke, and the exhaustive case below
 * enforces that discipline, for every relation and sequence too: the API roles
 * hold what the "Grants and security" table of docs/reference/sql-pack.md lists
 * and nothing else. Skips loudly when no DB is reachable.
 */

import { describe, expect, test } from 'bun:test'
import { connectOrSkip } from './support/pg'
import { closeAfterAll } from './support/transaction'

const { db, reachable } = await connectOrSkip('default-privileges')

closeAfterAll(db)

const CLIENT_RPCS = ['attachment_confirm', 'attachment_metadata', 'attachment_removable', 'attachment_vacuum', 'pull', 'push']
const SERVICE_TABLES = ['_bucket_grants', '_changelog', '_clients', '_config', '_conflict_journal', '_provisions', '_reap_state', '_row_hlc', '_settings', '_tombstones', '_verdicts', 'attachments']
const SERVICE_FUNCTIONS = ['_schedule_jobs', 'compact_changelog', 'jobs_status', 'prune_clients', 'reap_tombstones']

/** The reference table, one entry per privilege an API role holds; `usage` on the schema is not an object of the schema. */
const DOCUMENTED = [
  'authenticated select table attachments',
  ...CLIENT_RPCS.map((name) => `authenticated execute function ${name}`),
  ...SERVICE_TABLES.map((name) => `service_role select table ${name}`),
  ...SERVICE_FUNCTIONS.map((name) => `service_role execute function ${name}`),
].sort()

const RELATIONS = `
  select c.oid, c.relname::text as name, c.relowner as owner, c.relacl as acl,
         case when c.relkind = 'S' then 'sequence' else 'table' end as kind
  from pg_class c
  join pg_namespace n on n.oid = c.relnamespace
  where n.nspname = 'kizunasync' and c.relkind in ('r', 'p', 'v', 'm', 'f', 'S')`

const ROUTINES = `
  select p.oid, p.proname::text as name, p.proowner as owner, p.proacl as acl
  from pg_proc p
  join pg_namespace n on n.oid = p.pronamespace
  where n.nspname = 'kizunasync'`

describe.skipIf(!reachable)('kizunasync default privileges (no auto EXECUTE for authenticated)', () => {
  // Regression guard: no default-ACL mechanism is used at all (see the file docblock), so this should always find zero rows. A change that adds a default-privileges grant to authenticated fails here directly.
  test('pg_default_acl grants no functions/execute to authenticated for schema kizunasync', async () => {
    const rows = await db!`
      select d.defaclacl::text as acl
      from pg_default_acl d
      join pg_namespace n on n.oid = d.defaclnamespace
      where n.nspname = 'kizunasync' and d.defaclobjtype = 'f'`

    for (const row of rows) {
      expect(row.acl as string).not.toContain('authenticated=X')
    }
  })

  test('every relation, sequence and function of the schema grants each API role exactly what the reference lists', async () => {
    const held = await db!.unsafe(`
      with relations as (${RELATIONS}), routines as (${ROUTINES}),
      roles (role) as (values ('anon'), ('authenticated'), ('service_role'))
      select r.role || ' ' || p.privilege || ' ' || o.kind || ' ' || o.name as triple
      from relations o
      cross join roles r
      cross join unnest(case o.kind
        when 'sequence' then array['usage', 'select', 'update']
        else array['select', 'insert', 'update', 'delete', 'truncate', 'references', 'trigger']
      end) as p (privilege)
      where case o.kind
        when 'sequence' then has_sequence_privilege(r.role, o.oid, p.privilege)
        else has_table_privilege(r.role, o.oid, p.privilege)
      end
      union all
      select r.role || ' execute function ' || o.name
      from routines o
      cross join roles r
      where has_function_privilege(r.role, o.oid, 'execute')`)
    const heldByPublic = await db!.unsafe(`
      with relations as (${RELATIONS}), routines as (${ROUTINES})
      select lower(a.privilege_type) || ' ' || o.kind || ' ' || o.name as privilege
      from relations o
      cross join aclexplode(coalesce(o.acl, acldefault((case o.kind when 'sequence' then 's' else 'r' end)::"char", o.owner))) a
      where a.grantee = 0
      union all
      select lower(a.privilege_type) || ' function ' || o.name
      from routines o
      cross join aclexplode(coalesce(o.acl, acldefault('f', o.owner))) a
      where a.grantee = 0`)
    const rpcs = await db!`
      select p.proname::text as name, p.prosecdef as definer, pg_get_userbyid(p.proowner)::text as owner,
             coalesce(p.proconfig @> array['search_path=""'], false) as empty_search_path
      from pg_proc p
      join pg_namespace n on n.oid = p.pronamespace
      where n.nspname = 'kizunasync' and p.proname in ('attachment_confirm', 'attachment_metadata', 'attachment_removable', 'attachment_vacuum', 'pull', 'push')
      order by p.proname`

    expect(held.map((row: { triple: string }) => row.triple).sort()).toEqual(DOCUMENTED)
    expect(heldByPublic.map((row: { privilege: string }) => row.privilege)).toEqual([])
    expect([...rpcs]).toEqual(CLIENT_RPCS.map((name) => ({ name, definer: true, owner: 'postgres', empty_search_path: true })))
  })
})
