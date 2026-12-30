/** Provisions a database from the npm project, so the packed SQL goes through the published layout into a real server. */

import { writeProjectFiles } from './project'
import { expectOutput, run, type TEnv } from './shell'

interface IStatusReport {
  pack: { state: string }
  tables: Array<{ table: string; state: string }>
}

export interface IDatabaseRun {
  /** The project `npm install` set up. */
  project: string

  env: TEnv
  url: string
}

/** False also for a report that does not parse, so the failure names the command and shows its output. */
function isProvisioned(stdout: string): boolean {
  try {
    const { pack, tables } = JSON.parse(stdout) as IStatusReport

    return pack.state === 'up to date' && tables.some((row) => row.table === 'todos' && row.state === 'synced')
  } catch {
    return false
  }
}

export async function testDatabase({ project, env, url }: IDatabaseRun): Promise<void> {
  const command = (args: string[]) => ({ args: ['npx', '--no', '--', 'kizunasync', ...args], cwd: project, env })

  writeProjectFiles(project, { 'supabase/config.toml': 'project_id = "installed"\n' })
  await run(command(['init', '--db-url', url, '--yes', '--sync', 'read-write', '--bucket-column', 'user_id', '--allow-no-cron']))
  await expectOutput(command(['status', '--db-url', url, '--json']), 'the report does not show the pack up to date and todos synced', isProvisioned)
}
