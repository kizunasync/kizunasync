/**
 * What the worker suites share: the page side of a fake Worker, the browser
 * globals Bun lacks, and the stubs a transport is driven with.
 */

import type { TWorkerRequest } from './worker-protocol'

// MARK: - Worker

/** The page side of a Worker: records posts and delivers events. Subclasses decide what answers. */
export class FakeWorker {
  readonly posted: TWorkerRequest[] = []
  terminated = false
  private readonly listeners: Record<string, Array<(event: { data: unknown }) => void>> = {
    message: [],
    error: [],
  }

  addEventListener(type: string, callback: (event: { data: unknown }) => void): void {
    ;(this.listeners[type] ??= []).push(callback)
  }

  postMessage(message: TWorkerRequest): void {
    this.posted.push(message)
  }

  terminate(): void {
    this.terminated = true
  }

  emit(type: string, data: unknown): void {
    for (const callback of this.listeners[type] ?? []) {
      callback({ data })
    }
  }

  /**
   * An `error` event carries its text on `message`, not on `data`; the driver
   * reads that field, so the fake has to deliver the real shape.
   */
  crash(message: string): void {
    for (const callback of this.listeners.error ?? []) {
      ;(callback as unknown as (event: { message: string }) => void)({ message })
    }
  }
}

// MARK: - Browser globals

/** Web Locks for a lone tab: every request is granted in the caller's own tick. */
export const grantAtOnce = {
  request: (_name: string, _options: unknown, callback: () => unknown): Promise<unknown> =>
    Promise.resolve(callback()),
}

/**
 * Installs the fakes for the body and puts the previous globals back after it.
 * `locks` is what `navigator.locks` holds; `null` leaves the browser without Web Locks.
 */
export async function withBrowserGlobals<T>(globals: { Worker: unknown; BroadcastChannel?: unknown; locks: unknown }, body: () => Promise<T>): Promise<T> {
  const scope = globalThis as { BroadcastChannel?: unknown; Worker?: unknown }
  const previousChannel = scope.BroadcastChannel
  const previousWorker = scope.Worker

  scope.Worker = globals.Worker

  if (globals.BroadcastChannel !== undefined) {
    scope.BroadcastChannel = globals.BroadcastChannel
  }
  if (globals.locks !== null) {
    Object.defineProperty(navigator, 'locks', { value: globals.locks, configurable: true })
  }
  try {
    return await body()
  } finally {
    scope.BroadcastChannel = previousChannel
    scope.Worker = previousWorker
    delete (navigator as { locks?: unknown }).locks
  }
}

// MARK: - Transport

/**
 * A macrotask turn drains every microtask a promise chain queues, including the
 * ones queued while draining.
 */
export const flush = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0))

export const noRemote = async (): Promise<string> => '{"ok":true,"data":{}}'
