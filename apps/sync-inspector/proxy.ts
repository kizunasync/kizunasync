/**
 * Refuses every request that does not name this machine. The server binds to
 * 127.0.0.1, but a web page can point its own domain there and read the
 * service-role snapshot from the developer's browser.
 */

import { NextResponse, type NextRequest } from 'next/server'

/** The port is the `-p 3001` of the dev and start scripts. */
const LOCAL_HOSTS: ReadonlySet<string> = new Set(['127.0.0.1:3001', 'localhost:3001'])

export function proxy(request: NextRequest): NextResponse {
  if (!LOCAL_HOSTS.has(request.headers.get('host') ?? '')) {
    return new NextResponse('Forbidden', { status: 403 })
  }

  return NextResponse.next()
}
