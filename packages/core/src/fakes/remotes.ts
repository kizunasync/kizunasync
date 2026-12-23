import type { IProtocolRemote } from '../ports/protocol-remote'
import { EVerdictKind, type TPullRequest, type TPullResponse, type TPushRequest, type TPushResponse } from '../wire/types'

export const EMPTY_PULL: TPullResponse = {
  cursor: '0',
  has_more: false,
  rows: [],
  signal: null,
  tombstones: [],
}

export function createIdleRemote(message = 'the idle remote never syncs'): IProtocolRemote {
  return {
    pull: () => Promise.reject(new Error(message)),
    push: () => Promise.reject(new Error(message)),
  }
}

export function applyEveryMutation(request: TPushRequest): TPushResponse {
  return {
    verdicts: request.batch.mutations.map((mutation) => ({
      mutation_id: mutation.mutation_id,
      verdict: EVerdictKind.applied,
    })),
  }
}

export function createRecordingRemote(push: IProtocolRemote['push'] = async (request) => applyEveryMutation(request), pull: IProtocolRemote['pull'] = async () => EMPTY_PULL): IProtocolRemote & { pulls: TPullRequest[]; pushes: TPushRequest[] } {
  const pulls: TPullRequest[] = []
  const pushes: TPushRequest[] = []

  return {
    pulls,
    pushes,
    pull: async (request) => {
      pulls.push(request)

      return pull(request)
    },
    push: async (request) => {
      pushes.push(request)

      return push(request)
    },
  }
}

/** Unpadded base64url JSON, the encoding a JWT's header and claims take. */
const encodeBase64Url = (value: object): string => Buffer.from(JSON.stringify(value)).toString('base64url')

/** The access token Supabase Auth issues to `sub`. The engine reads the claim and never checks the signature. */
export function accessTokenOf(sub: string): string {
  return `${encodeBase64Url({ alg: 'HS256', typ: 'JWT' })}.${encodeBase64Url({ sub, role: 'authenticated' })}.c2lnbmF0dXJl`
}
