/**
 * Minimal ambient type for `expo/fetch` (Expo's WHATWG-compliant native fetch).
 * The full `expo` package is not a build dependency here: the consuming app
 * provides the runtime (declared as a peer). A refusal can carry a Storage
 * status in its JSON body even when the HTTP status is 400.
 */
declare module 'expo/fetch' {
  export function fetch(
    input: string,
    init?: unknown,
  ): Promise<{ ok: boolean; status: number; text(): Promise<string>; arrayBuffer(): Promise<ArrayBuffer> }>
}
