import { createIdleRemote } from './remotes'
import { createRustEngine } from '../query/rust-engine'
import type { IAppClientEngine } from '../query/select-engine'
import type { INapiAddon, INapiEngine } from '../query/napi-loader'
import type { IProtocolRemote } from '../ports/protocol-remote'
import { noopLogger, type ILogger } from '../util/logger'
import type { TEngineConfig, TEngineDeps } from '../wire/types'

export const TODOS_ENGINE_CONFIG: TEngineConfig = {
  tables: { todos: { bucketColumn: 'owner_id', bucketParams: { owner_id: 'user-a' } } },
  schemaVersion: 1,
}

const NOW = '2024-01-01T00:00:00.000Z'

export function openScriptedEngine(options: { answer: (method: string, paramsJson: string) => string | Promise<string>; close?: () => void | Promise<void>; deps?: Partial<TEngineDeps>; logger?: ILogger; remote?: IProtocolRemote }): { engine: IAppClientEngine; emit: (eventJson: string) => void; pull: (requestJson: string) => Promise<string> } {
  let onEvent: (eventJson: string) => void = () => undefined
  let capturedPull: ((requestJson: string) => Promise<string>) | null = null
  const close = options.close ?? ((): void => undefined)
  const KizunaSyncEngine = function KizunaSyncEngine(this: INapiEngine, ...ports: unknown[]): void {
    const pull = ports[2]
    const handler = ports[4]

    if (typeof pull !== 'function' || typeof handler !== 'function') {
      throw new Error('the scripted engine was opened without its ports')
    }
    capturedPull = pull as (requestJson: string) => Promise<string>
    onEvent = handler as (eventJson: string) => void
    this.call = (method: string, paramsJson: string) => options.answer(method, paramsJson)
    this.close = close
  } as unknown as INapiAddon['KizunaSyncEngine']
  const engine = createRustEngine({
    addon: { ping: () => 'pong', KizunaSyncEngine },
    databasePath: null,
    remote: options.remote ?? createIdleRemote(),
    config: TODOS_ENGINE_CONFIG,
    clientId: '00000000-0000-4000-8000-000000000001',
    now: () => NOW,
    uuid: () => '00000000-0000-4000-8000-000000000002',
    logger: options.logger ?? noopLogger,
    deps: { pollIntervalMs: 0, ...options.deps },
  })

  return {
    engine,
    emit: (eventJson) => onEvent(eventJson),
    pull: (requestJson) => {
      if (capturedPull === null) {
        throw new Error('the engine was never constructed')
      }

      return capturedPull(requestJson)
    },
  }
}
