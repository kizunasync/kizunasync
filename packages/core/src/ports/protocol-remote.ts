// MARK: - ProtocolRemote port

/**
 * The client-side twin of packages/protocol/executor/server-contract.ts
 * IProtocolServer.pull/push: the engine talks RPCs, not domain-coupled Supabase
 * query chains. `createRpcRemote` in @kizunasync/supabase satisfies this structurally
 * by calling supabase.rpc('kizunasync.pull' | 'kizunasync.push', body). The
 * conformance harness's TranscriptRemote implements it by replaying golden
 * response bytes.
 */

import type { TPullRequest, TPullResponse, TPushRequest, TPushResponse } from '../wire/types'

/** What travels beside one request and never in its wire body. */
export interface IRemoteContext {
  /**
   * The `sub` of the user the local store belongs to, read when the engine
   * checked the session for this request; `null` for a store with no owner. A
   * remote that reads the session itself refuses one of another user.
   */
  owner: string | null

  /** The token that was compared with `owner`, to send the request under. */
  accessToken?: string
}

export interface IProtocolRemote {
  pull(request: TPullRequest, context?: IRemoteContext): Promise<TPullResponse>
  push(request: TPushRequest, context?: IRemoteContext): Promise<TPushResponse>
}
