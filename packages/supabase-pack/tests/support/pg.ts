import { SQL } from 'bun'

type TSuiteConnection =
  | { readonly db: SQL; readonly reachable: true }
  | { readonly db: null; readonly reachable: false }

export const DB_URL =
  process.env.SUPABASE_DB_URL ?? 'postgresql://postgres:postgres@127.0.0.1:55322/postgres'

/** A failed connection warns once and omits the URL and the driver error, which can carry credentials. */
export async function connectOrSkip(suite: string): Promise<TSuiteConnection> {
  try {
    const probe = new SQL(DB_URL)

    await probe`select 1`

    return { db: probe, reachable: true } as const
  } catch {
    console.warn(
      `[${suite}] SKIPPED: no Postgres. Run \`bun run db:start\` or set SUPABASE_DB_URL.`,
    )

    return { db: null, reachable: false } as const
  }
}
