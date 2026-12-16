/** The server fixture models the example's visibility and columns. Live RLS runs in the SQL suite. */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { createKizunaSync, type IKizunaSync, type IProtocolRemote } from 'kizunasync'
import { createTempDatabase } from 'kizunasync/testing'
import { makeTodosConfig, makeUuid } from '../testing'

type TOptions = {
  visibility: 'shared' | 'owner'
  createdAt: boolean
}

type TServerRow = {
  id: string
  user_id: string
  title: string
  done: boolean
  image_path: string | null
  created_at?: string
  updated_at: string
  deleted_at: string | null
}

const OWNER = 'user-1'
const CREATED_AT = new Date(0).toISOString()

class FakeBackend {
  rows = new Map<string, TServerRow>()
  private tick = 0

  private readonly options: TOptions

  constructor(options: TOptions) {
    this.options = options
  }

  private remove(key: string): void {
    const existing = this.rows.get(key)

    if (existing !== undefined) {
      const stamp = this.nextStamp()

      this.rows.set(key, { ...existing, deleted_at: stamp, updated_at: stamp })
    }
  }

  private nextStamp(): string {
    this.tick += 1

    return new Date(1_900_000_000_000 + this.tick * 1000).toISOString()
  }

  remoteFor(owner: string): IProtocolRemote {
    return {
      pull: (request) => {
        const out = [...this.rows.values()]
          .filter((row) => (this.options.visibility === 'shared' || row.user_id === owner) && row.updated_at > request.cursor)
          .sort((a, b) => (a.updated_at < b.updated_at ? -1 : 1))
        let cursor = request.cursor
        const rows = []
        const tombstones = []

        for (const row of out) {
          if (row.updated_at > cursor) {
            cursor = row.updated_at
          }
          if (row.deleted_at !== null) {
            tombstones.push({
              deleted_at: row.deleted_at,
              pk: row.id,
              seq: row.updated_at,
              table: 'todos',
            })
            continue
          }
          rows.push({
            pk: row.id,
            row: {
              id: row.id,
              user_id: row.user_id,
              title: row.title,
              done: row.done,
              image_path: row.image_path,
              ...(row.created_at === undefined ? {} : { created_at: row.created_at }),
            },
            seq: row.updated_at,
            table: 'todos',
          })
        }
        return Promise.resolve({ cursor, has_more: false, rows, signal: null, tombstones })
      },
      push: (request) => {
        const verdicts = []

        for (const mutation of request.batch.mutations) {
          if (mutation.op === 'delete') {
            this.remove(mutation.pk)
          } else {
            const existing = this.rows.get(mutation.pk)
            const merged: TServerRow = {
              id: mutation.pk,
              user_id: owner,
              title: '',
              done: false,
              image_path: null,
              ...(this.options.createdAt ? { created_at: this.nextStamp() } : {}),
              deleted_at: null,
              updated_at: this.nextStamp(),
              ...existing,
            }

            if (typeof mutation.columns.title === 'string') {
              merged.title = mutation.columns.title
            }
            if (typeof mutation.columns.done === 'boolean') {
              merged.done = mutation.columns.done
            }
            if ('image_path' in mutation.columns) {
              merged.image_path = (mutation.columns.image_path as string | null) ?? null
            }
            if (this.options.createdAt && typeof mutation.columns.created_at === 'string') {
              merged.created_at = mutation.columns.created_at
            }
            merged.updated_at = this.nextStamp()
            this.rows.set(mutation.pk, merged)
          }
          verdicts.push({ mutation_id: mutation.mutation_id, verdict: 'applied' as const })
        }
        return Promise.resolve({ verdicts })
      },
    }
  }
}

function setup(options: TOptions) {
  const add = (device: IKizunaSync, title: string) => device.from('todos').insert({
    id: 'todo-a',
    title,
    done: false,
    image_path: null,
    ...(options.createdAt ? { created_at: CREATED_AT } : {}),
  })
  let backend: FakeBackend
  const open: IKizunaSync[] = []

  const makeDevice = (owner = OWNER): IKizunaSync => {
    const device = createKizunaSync(createTempDatabase().driver, backend.remoteFor(owner), makeTodosConfig(), {
      uuid: makeUuid(),
      now: () => new Date(1_900_000_000_000).toISOString(),
      pollIntervalMs: 0,
      shouldSyncAutomatically: () => false,
    })

    open.push(device)

    return device
  }

  const titlesOn = async (device: IKizunaSync): Promise<string[]> =>
    (await device.from('todos').select()).data.map((row) => String(row.title))

  beforeEach(() => {
    backend = new FakeBackend(options)
  })

  afterEach(() => {
    while (open.length > 0) {
      open.pop()?.dispose()
    }
  })

  return { add, makeDevice, titlesOn, rows: () => backend.rows }
}

export function testTodoSyncFlow(options: TOptions): void {
  const { add, makeDevice, titlesOn, rows } = setup(options)

  describe('the engine under the example', () => {
    test('the suite runs on the Rust engine', () => {
      expect(makeDevice().engine).toBe('rust')
    })
  })

  describe('offline → online round trip', () => {
    test('an offline add queues, then lands on the server after one sync', async () => {
      const device = makeDevice()

      await add(device, 'buy ink')
      expect(await device.getOutboxDepth()).toBe(1)
      expect(rows().size).toBe(0)

      await device.sync()

      expect(await device.getOutboxDepth()).toBe(0)
      expect(rows().get('todo-a')?.title).toBe('buy ink')
    })

    test('a second device pulls the first device\'s row', async () => {
      const deviceA = makeDevice()

      await add(deviceA, 'from A')
      await deviceA.sync()

      const deviceB = makeDevice()

      await deviceB.sync()

      expect(await titlesOn(deviceB)).toEqual(['from A'])
    })
  })

  describe('mutations propagate', () => {
    test('a toggle propagates to a second device', async () => {
      const deviceA = makeDevice()

      await add(deviceA, 'toggle me')
      await deviceA.sync()
      await deviceA.from('todos').update({ done: true }).eq('id', 'todo-a')
      await deviceA.sync()

      const deviceB = makeDevice()

      await deviceB.sync()

      expect((await deviceB.from('todos').select().eq('id', 'todo-a')).data[0]?.done).toBe(true)
    })

    test('a delete propagates as a tombstone and removes the row downstream', async () => {
      const deviceA = makeDevice()

      await add(deviceA, 'delete me')
      await deviceA.sync()

      const deviceB = makeDevice()

      await deviceB.sync()
      expect((await deviceB.from('todos').select()).data).toHaveLength(1)

      await deviceA.from('todos').delete().eq('id', 'todo-a')
      await deviceA.sync()

      await deviceB.sync()
      expect((await deviceB.from('todos').select()).data).toHaveLength(0)
    })
  })

  describe('idempotency', () => {
    test('a second sync with no new work is a no-op', async () => {
      const device = makeDevice()

      await add(device, 'once')
      await device.sync()
      const cursorAfterFirst = (await device.getCheckpoint()).cursor
      const rowCountAfterFirst = rows().size

      await device.sync()

      expect(await device.getOutboxDepth()).toBe(0)
      expect(rows().size).toBe(rowCountAfterFirst)
      expect((await device.from('todos').select()).data).toHaveLength(1)
      expect((await device.getCheckpoint()).cursor >= cursorAfterFirst).toBe(true)
    })
  })

  test(`the ${options.visibility} fixture enforces visibility across owners`, async () => {
    const deviceA = makeDevice('user-1')
    const title = options.visibility === 'shared' ? 'alice added this' : 'alice only'

    await add(deviceA, title)
    await deviceA.sync()

    const deviceB = makeDevice('user-2')

    await deviceB.sync()
    expect(await titlesOn(deviceB)).toEqual(options.visibility === 'shared' ? [title] : [])
  })
}
