import type { IKizunaSync } from '../query/kizunasync'
import { getQueriedTable, type TQuery } from './query-cardinality'
import { EEngineEventType, type TEngineEvent } from '../wire/types'

/**
 * The events that can change what a row read would return: a committed local
 * write or a committed pull (LOCAL_CHANGED), and the two lifecycle signals
 * (RESET_REQUIRED, CHECKPOINT_EXPIRED) that gate or rehydrate the local
 * snapshot (@../../../../docs/sync/protocol-overview.md). Every other event
 * either carries no row change of its own (QUEUE_DEPTH, a verdict) or rides a
 * LOCAL_CHANGED from the same commit (COLUMN_OVERWRITTEN), so it needs no read
 * of its own. With `table`, a LOCAL_CHANGED that names only other tables answers
 * `false`, while the two lifecycle signals answer `true` for every table.
 */
export function reReadsRows(event: TEngineEvent, table?: string): boolean {
  if (event.type === EEngineEventType.LOCAL_CHANGED) {
    return table === undefined || event.tables === undefined || event.tables.includes(table)
  }

  return event.type === EEngineEventType.RESET_REQUIRED || event.type === EEngineEventType.CHECKPOINT_EXPIRED
}

/** `reReadsRows` for a query build, which is asked for its table only when the event names tables. */
export function reReadsBuild(event: TEngineEvent, build: (kizunasync: IKizunaSync) => Pick<TQuery, 'table'>, client: IKizunaSync): boolean {
  const isNamingTables = event.type === EEngineEventType.LOCAL_CHANGED && event.tables !== undefined

  return reReadsRows(event, isNamingTables ? getQueriedTable(build, client) : undefined)
}
