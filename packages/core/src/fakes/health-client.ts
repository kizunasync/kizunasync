import { alwaysOnline, type IConnectivity } from '../ports/connectivity'
import type { IKizunaSync } from '../query/kizunasync'
import { ESyncPhase, type ISyncHealth } from '../host/sync-health'
import { INITIAL_CHECKPOINT_STATE } from '../wire/types'

export const IDLE_HEALTH: ISyncHealth = {
  phase: ESyncPhase.idle,
  consecutiveFailures: 0,
  nextAttemptAt: 15_000,
  attemptStartedAt: null,
  lastSuccessAt: 1_000,
  lastError: null,
}

export const STALLED_HEALTH: ISyncHealth = {
  phase: ESyncPhase.stalled,
  consecutiveFailures: 1,
  nextAttemptAt: 45_000,
  attemptStartedAt: 12_000,
  lastSuccessAt: 1_000,
  lastError: null,
}

export function createHealthClient(initial: ISyncHealth): { client: IKizunaSync; emit: (health: ISyncHealth) => void; listeners: () => number } {
  const listeners = new Set<(health: ISyncHealth) => void>()
  const client = {
    on: () => () => undefined,
    getOutboxDepth: () => Promise.resolve(0),
    getCheckpoint: () => Promise.resolve(INITIAL_CHECKPOINT_STATE),
    sync: () => Promise.resolve(),
    connectivity: alwaysOnline,
    getSyncHealth: () => initial,
    onSyncHealth: (listener: (health: ISyncHealth) => void) => {
      listeners.add(listener)

      return () => listeners.delete(listener)
    },
  } as unknown as IKizunaSync

  return {
    client,
    emit: (health) => listeners.forEach((listener) => listener(health)),
    listeners: () => listeners.size,
  }
}

export function createNetworkSwitch(initial: boolean): { port: IConnectivity; switchTo: (online: boolean) => void; listeners: () => number } {
  let online = initial
  const listeners = new Set<(online: boolean) => void>()

  return {
    port: {
      isOnline: () => online,
      subscribe: (onChange) => {
        listeners.add(onChange)

        return () => {
          listeners.delete(onChange)
        }
      },
    },
    switchTo: (next) => {
      online = next
      listeners.forEach((listener) => listener(next))
    },
    listeners: () => listeners.size,
  }
}
