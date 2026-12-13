import type { IKizunaSync } from '../query/kizunasync'
import { EConflictMode, EEngineEventType, ERejectReason, ERejectionKind, type TEngineEvent, type TOverwriteRecord, type TRejectionRecord } from '../wire/types'

export function makeOverwriteRecord(id: number, dismissed = false): TOverwriteRecord {
  return {
    id,
    table: 'todos',
    pk: 'p1',
    column: 'title',
    loserValue: 'mine',
    winnerMutationId: 'm-peer',
    conflictMode: EConflictMode.arrival,
    winnerSeq: null,
    at: 0,
    dismissed,
  }
}

export function makeOverwriteEvent(): TEngineEvent {
  return {
    type: EEngineEventType.COLUMN_OVERWRITTEN,
    table: 'todos',
    pk: 'p1',
    column: 'title',
    loserValue: 'mine',
    winnerMutationId: 'm-peer',
    conflictMode: EConflictMode.arrival,
  }
}

export function makeRejectionRecord(mutationId: string, dismissed = false): TRejectionRecord {
  return {
    mutationId,
    table: 'todos',
    pk: 'p1',
    kind: ERejectionKind.REJECTED,
    reason: ERejectReason.RLS_DENIED,
    changedColumns: ['title'],
    columns: dismissed ? null : { title: 'draft' },
    serverRow: null,
    at: 0,
    dismissed,
  }
}

export interface IJournalFake<TRow> {
  client: IKizunaSync
  emit: (event: TEngineEvent) => void
  setRecords: (next: TRow[]) => void
  failReadsWith: (failure: Error | null) => void
  failDismissWith: (failure: Error | null) => void
}

function createJournal<TRow extends { dismissed: boolean }>(initial: TRow[], methods: { read: 'overwrites' | 'rejections'; dismiss: 'dismissOverwrite' | 'dismissRejection' }, dismissRow: (row: TRow, key: unknown) => TRow): IJournalFake<TRow> {
  let records = initial
  let readFailure: Error | null = null
  let dismissFailure: Error | null = null
  const handlers = new Set<(event: TEngineEvent) => void>()
  const client = {
    on: (handler: (event: TEngineEvent) => void) => {
      handlers.add(handler)

      return () => handlers.delete(handler)
    },
    [methods.read]: (options?: { includeDismissed?: boolean }) =>
      readFailure !== null
        ? Promise.reject(readFailure)
        : Promise.resolve(records.filter((record) => options?.includeDismissed === true || !record.dismissed)),
    [methods.dismiss]: (key: unknown) => {
      if (dismissFailure !== null) {
        return Promise.reject(dismissFailure)
      }
      records = records.map((record) => dismissRow(record, key))

      return Promise.resolve()
    },
  } as unknown as IKizunaSync

  return {
    client,
    emit: (event) => handlers.forEach((handler) => handler(event)),
    setRecords: (next) => {
      records = next
    },
    failReadsWith: (failure) => {
      readFailure = failure
    },
    failDismissWith: (failure) => {
      dismissFailure = failure
    },
  }
}

function isOverwriteRow(row: TOverwriteRecord | TRejectionRecord): row is TOverwriteRecord {
  return 'id' in row
}

export function createJournalClient(list: 'overwrites', initial: TOverwriteRecord[]): IJournalFake<TOverwriteRecord>
export function createJournalClient(list: 'rejections', initial: TRejectionRecord[]): IJournalFake<TRejectionRecord>
export function createJournalClient(list: 'overwrites' | 'rejections', initial: TOverwriteRecord[] | TRejectionRecord[]): IJournalFake<TOverwriteRecord> | IJournalFake<TRejectionRecord> {
  if (list === 'overwrites') {
    return createJournal(initial.filter(isOverwriteRow), { read: 'overwrites', dismiss: 'dismissOverwrite' }, (row, id) => (row.id === id ? { ...row, dismissed: true } : row))
  }

  return createJournal(
    initial.filter((row): row is TRejectionRecord => !isOverwriteRow(row)),
    { read: 'rejections', dismiss: 'dismissRejection' },
    (row, id) => (row.mutationId === id ? { ...row, dismissed: true, columns: null } : row),
  )
}
