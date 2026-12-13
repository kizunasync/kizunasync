/// <reference types="bun" />
/**
 * `dispose` is what an app calls from a teardown hook, so it returns without
 * waiting for the backend to let go of its engine thread and database file.
 * The addon releases those asynchronously and answers with a promise; the
 * worker transport and the UniFFI adapter release at once and answer with
 * `void`. These pin that both shapes leave the caller on the same line, and
 * that the release waits for the calls already issued on either lane.
 *
 * A fake addon stands in for the native one: the release contract is under
 * test, not the Rust core, so the suite does not need `cargo build`.
 */

import { describe, expect, test } from 'bun:test'
import { createIdleRemote } from '../fakes/remotes'
import { openScriptedEngine } from '../fakes/scripted-engine'
import type { IAppClientEngine } from './select-engine'

const idleRemote = createIdleRemote('the dispose suite never syncs')

const EMPTY_OK = JSON.stringify({ ok: true, value: null })

/** Holds every `sync` and `apply` until the test answers it; every other call answers at once. */
const holdingAnswer = (): { respond: (method: string) => string | Promise<string>; answer: (method: string) => void } => {
  const answers = new Map<string, () => void>()

  return {
    respond: (method) => {
      if (method !== 'sync' && method !== 'apply') {
        return EMPTY_OK
      }

      return new Promise<string>((resolve) => {
        answers.set(method, () => resolve(EMPTY_OK))
      })
    },
    answer: (method) => {
      answers.get(method)?.()
    },
  }
}

const engineOver = (close: () => void | Promise<void>, answer: (method: string, paramsJson: string) => string | Promise<string> = () => EMPTY_OK): IAppClientEngine =>
  openScriptedEngine({ answer, close, remote: idleRemote }).engine

describe('dispose over both close shapes', () => {
  test('a promise-returning close leaves dispose synchronous and the release pending', () => {
    let release: () => void = () => undefined
    let released = false
    const releasing = new Promise<void>((resolve) => {
      release = resolve
    })

    void releasing.then(() => {
      released = true
    })
    const engine = engineOver(() => releasing)

    expect(engine.dispose?.()).toBeUndefined()
    expect(released).toBe(false)

    release()
  })

  test('a void-returning close leaves dispose synchronous and the release done', async () => {
    let closes = 0
    const engine = engineOver(() => {
      closes += 1
    })

    // The checkpoint read the engine makes as it opens settles first, so no call is in flight.
    await Bun.sleep(1)
    expect(engine.dispose?.()).toBeUndefined()
    expect(closes).toBe(1)
  })

  test('dispose during a held sync and a held write releases the engine once both lanes drain', async () => {
    let closes = 0
    const close = (): void => {
      closes += 1
    }
    const fake = holdingAnswer()
    const engine = engineOver(close, fake.respond)
    const syncing = engine.sync()
    const applying = engine.apply({ table: 'todos', pk: 'p1', op: 'insert', columns: { id: 'p1', owner_id: 'user-a' } })

    await Bun.sleep(1)
    expect(engine.dispose?.()).toBeUndefined()
    expect(closes).toBe(0)

    fake.answer('sync')
    await syncing
    await Bun.sleep(1)
    expect(closes).toBe(0)

    fake.answer('apply')
    await applying
    await Bun.sleep(1)
    expect(closes).toBe(1)
  })
})
