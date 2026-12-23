/// <reference types="bun" />
import { describe, expect, test } from 'bun:test'
import { reReadsBuild, reReadsRows } from './re-reads-rows'
import type { IKizunaSync } from '../query/kizunasync'
import { EConflictMode, EEngineEventType, ERejectReason, ESoftBlockReason, type TEngineEvent } from '../wire/types'

/** One event of every type the engine emits. */
const EVERY_EVENT: Record<TEngineEvent['type'], TEngineEvent> = {
  [EEngineEventType.LOCAL_CHANGED]: { type: EEngineEventType.LOCAL_CHANGED },
  [EEngineEventType.MUTATION_REJECTED]: { type: EEngineEventType.MUTATION_REJECTED, mutationId: 'm1', reason: ERejectReason.RLS_DENIED },
  [EEngineEventType.BATCH_ABORTED]: { type: EEngineEventType.BATCH_ABORTED, offenderMutationId: 'm1', reason: ERejectReason.CONSTRAINT },
  [EEngineEventType.CHECKPOINT_EXPIRED]: { type: EEngineEventType.CHECKPOINT_EXPIRED },
  [EEngineEventType.RESET_REQUIRED]: { type: EEngineEventType.RESET_REQUIRED },
  [EEngineEventType.DEAD_LETTER]: { type: EEngineEventType.DEAD_LETTER, mutationId: 'm1', reason: 'permanent' },
  [EEngineEventType.QUEUE_DEPTH]: { type: EEngineEventType.QUEUE_DEPTH, depth: 2 },
  [EEngineEventType.COLUMN_OVERWRITTEN]: {
    type: EEngineEventType.COLUMN_OVERWRITTEN,
    table: 'todos',
    pk: 'p1',
    column: 'title',
    loserValue: 'mine',
    winnerMutationId: 'm2',
    conflictMode: EConflictMode.hlc,
  },
  [EEngineEventType.ROW_UNREADABLE]: { type: EEngineEventType.ROW_UNREADABLE, table: 'todos', pk: 'p1', reason: 'number out of range' },
}

/** The table a subscriber asks about: none, one the event may name, and one it never names. */
const ASKED_TABLES = [undefined, 'todos', 'notes'] as const

/** What a LOCAL_CHANGED can name, and the asked tables that answer `true` for it. */
const NAMED_TABLES: { tables: string[] | undefined; answering: readonly (string | undefined)[] }[] = [
  { tables: undefined, answering: [undefined, 'todos', 'notes'] },
  { tables: ['lists', 'todos'], answering: [undefined, 'todos'] },
  { tables: ['lists'], answering: [undefined] },
]

const LIFECYCLE_TYPES: readonly TEngineEvent['type'][] = [EEngineEventType.CHECKPOINT_EXPIRED, EEngineEventType.RESET_REQUIRED]

const OTHER_EVENTS = Object.values(EVERY_EVENT).filter((event) => event.type !== EEngineEventType.LOCAL_CHANGED)

describe('reReadsRows', () => {
  test.each(NAMED_TABLES.flatMap((named) => ASKED_TABLES.map((table) => ({ ...named, table }))))(
    'a LOCAL_CHANGED naming $tables, asked about $table',
    ({ tables, answering, table }) => {
      const event: TEngineEvent = tables === undefined ? { type: EEngineEventType.LOCAL_CHANGED } : { type: EEngineEventType.LOCAL_CHANGED, tables }

      expect(reReadsRows(event, table)).toBe(answering.includes(table))
    },
  )

  test.each(OTHER_EVENTS.flatMap((event) => ASKED_TABLES.map((table) => ({ event, type: event.type, table }))))(
    '$type, asked about $table, re-reads only when it is a lifecycle signal',
    ({ event, type, table }) => {
      expect(reReadsRows(event, table)).toBe(LIFECYCLE_TYPES.includes(type))
    },
  )

  test('a reset carrying its reason re-reads like one without', () => {
    expect(reReadsRows({ type: EEngineEventType.RESET_REQUIRED, reason: ESoftBlockReason.identityChanged }, 'todos')).toBe(true)
  })
})

describe('reReadsBuild', () => {
  const client = {} as IKizunaSync

  // Whether the event re-reads a query over `todos`, and how often its build ran to find out.
  function ask(event: TEngineEvent): { reReads: boolean; builds: number } {
    let builds = 0
    const build = () => {
      builds += 1

      return { table: 'todos' }
    }

    return { reReads: reReadsBuild(event, build, client), builds }
  }

  test('a build that throws re-reads on every named change', () => {
    const failing = (): never => {
      throw new Error('boom')
    }

    expect(reReadsBuild({ type: EEngineEventType.LOCAL_CHANGED, tables: ['lists'] }, failing, client)).toBe(true)
  })

  test('the build runs only when the event names tables', () => {
    expect(ask({ type: EEngineEventType.LOCAL_CHANGED, tables: ['lists'] })).toEqual({ reReads: false, builds: 1 })
    expect(ask({ type: EEngineEventType.LOCAL_CHANGED, tables: ['lists', 'todos'] })).toEqual({ reReads: true, builds: 1 })

    for (const event of Object.values(EVERY_EVENT)) {
      expect(ask(event).builds).toBe(0)
    }
  })
})
