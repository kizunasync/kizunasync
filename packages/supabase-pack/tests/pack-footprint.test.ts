import { describe, expect, test } from 'bun:test'
import { readRepoFile } from './support/repo'
import { readFunctionBodies, stripSqlComments } from './support/sql-text'

const PACK = stripSqlComments(readRepoFile('packages/supabase-pack/supabase/migrations/0001_kizuna_init.sql'))
const DDL = /^(?:create|alter|drop|grant|revoke|comment)\b/i

const splitStatements = (sql: string): string[] =>
  (sql.match(/(?:'(?:[^']|'')*'|"(?:[^"]|"")*"|(\$\w*\$)[\s\S]*?\1|[^;'"$]|\$(?!\w*\$))+/g) ?? []).map((statement) => statement.trim().replace(/\s+/g, ' ')).filter(Boolean)

const unquote = (literal: string): string => literal.slice(1, -1).replaceAll("''", "'")

/** The DDL of a DO block: what stands outside its literals, and every string it passes to `execute`. */
function readBlockStatements(block: string): string[] {
  const body = /\$(\w*)\$([\s\S]*)\$\1\$/.exec(block)?.[2] ?? ''
  const masked = body.replace(/'(?:[^']|'')*'/g, (literal) => `'${' '.repeat(literal.length - 2)}'`)
  const direct = [...masked.matchAll(/\b(?:create|alter|drop|grant|revoke|comment)\b/gi)].map((match) => body.slice(match.index, masked.indexOf(';', match.index)).replace(/\s+/g, ' '))
  const lists = [...body.matchAll(/foreach\s+(\w+)\s+in\s+array\s+array\[([\s\S]*?)\]/gi)].map((match) => [match[1] ?? '', (match[2]?.match(/'(?:[^']|'')*'/g) ?? []).map(unquote)] as const)
  const executed = [...body.matchAll(/\bexecute\s+(?:format\(\s*)?('(?:[^']|'')*')\s*(?:,\s*([\s\S]*?))?\)?\s*;/gi)].flatMap((match) => {
    const args = (match[2] ?? '').split(',').map((arg) => arg.trim()).filter(Boolean)
    const values = lists.find(([name]) => name === args[0])?.[1] ?? [undefined]

    return values.map((value) => {
      let next = 0

      return unquote(match[1] ?? "''")
        .replace(/%[sIL]/g, (placeholder) => {
          const arg = args[next++] ?? placeholder

          return value !== undefined && next === 1 ? value : arg.startsWith("'") ? unquote(arg) : `<${arg}>`
        })
        .replace(/\s+/g, ' ')
    })
  })

  return [...direct, ...executed]
}

const STATEMENTS = splitStatements(PACK).flatMap((statement) => (/^do\b/i.test(statement) ? readBlockStatements(statement) : [statement]))
const DDL_STATEMENTS = STATEMENTS.filter((statement) => DDL.test(statement))

const WAKEUP_POLICY = /^(?:create policy|drop policy if exists) "kizunasync wakeup receive" on realtime\.messages\b/i
const CRON_EXTENSION = /^create extension if not exists pg_cron\b/i
const SYNCED_TABLE_TRIGGER = /^create trigger kizunasync_\w+ before truncate on public\.<v_table> for each statement execute function kizunasync\.track_truncate\(\)$/i

/** Whether the object the statement acts on is in the schema `kizunasync`, is that schema, or is the role `kizunasync_rls`. */
function staysInside(statement: string): boolean {
  const ours = [
    /^create (?:or replace )?(?:unlogged )?(?:table|sequence|function|view|type)(?: if not exists)? kizunasync\./i,
    /^create (?:unique )?index (?:concurrently )?(?:if not exists )?\w+ on (?:only )?kizunasync\./i,
    /^create (?:or replace )?(?:constraint )?trigger \w+ [^;]*? on kizunasync\./i,
    /^create policy "[^"]+" on kizunasync\./i,
    /^drop (?:policy|trigger) (?:if exists )?(?:"[^"]+"|\w+) on kizunasync\./i,
    /^drop (?:table|index|function|sequence|view|type)(?: concurrently)?(?: if exists)? kizunasync\./i,
    /^(?:alter|comment on) (?:table|sequence|function|index|column)(?: if exists)?(?: only)? kizunasync[._]/i,
    /^create schema (?:if not exists )?kizunasync\b/i,
    /^create role kizunasync_rls\b/i,
    /^(?:grant|revoke) [^;]*? on (?:schema kizunasync\b|all (?:tables|sequences|routines|functions) in schema kizunasync\b|(?:table |function |sequence )?kizunasync\.)/i,
    /^grant (?:authenticated to kizunasync_rls|kizunasync_rls to postgres)$/i,
  ]

  return WAKEUP_POLICY.test(statement) || CRON_EXTENSION.test(statement) || SYNCED_TABLE_TRIGGER.test(statement) || ours.some((shape) => shape.test(statement))
}

describe('pack footprint', () => {
  test('every statement of the pack targets the kizunasync schema or a documented foreign object', () => {
    const functions = DDL_STATEMENTS.filter((statement) => /^create or replace function kizunasync\./i.test(statement))
    const tables = DDL_STATEMENTS.filter((statement) => /^create (?:unlogged )?table if not exists kizunasync\./i.test(statement))

    expect(readFunctionBodies(PACK).length).toBeGreaterThanOrEqual(77)
    expect(functions.length).toBeGreaterThanOrEqual(77)
    expect(tables.length).toBeGreaterThanOrEqual(14)
    expect(DDL_STATEMENTS.filter((statement) => /^alter default privileges\b/i.test(statement))).toEqual([])
    expect(DDL_STATEMENTS.filter((statement) => /^alter table\b/i.test(statement) && !/^alter table (?:if exists )?(?:only )?kizunasync\./i.test(statement))).toEqual([])
    expect(DDL_STATEMENTS.filter((statement) => !staysInside(statement))).toEqual([])
  })
})
