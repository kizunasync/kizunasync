/**
 * How the install test starts a program: with an environment that keeps every
 * cache and setting inside one temporary folder, and with the whole output of a
 * failed command kept for the report.
 */

import { mkdirSync } from 'node:fs'
import { join } from 'node:path'

const COMMAND_TIMEOUT_MS = 600_000

/** Settings of this machine that would change what a package manager or Node reads. */
const INHERITED_SETTINGS = /^(npm_config_|pnpm_config_|yarn_|bun_|deno_|pnpm_home$|node_options$|node_env$|node_path$)/i

/** What `cmd.exe` would split or expand, so a batch file receives each argument as written. */
function quoteForCmd(argument: string): string {
  return `"${argument.replaceAll('"', '""')}"`
}

export type TEnv = Record<string, string | undefined>

export interface ICommand {
  args: string[]
  cwd: string
  env: TEnv
}

export class CommandFailure extends Error {
  constructor(command: ICommand, outcome: string, output: string) {
    super(`command: ${command.args.join(' ')}\nin: ${command.cwd}\n${outcome}\n${output}`)
  }
}

function spawn({ args, cwd, env }: ICommand) {
  const [name = '', ...rest] = args
  const file = Bun.which(name, { PATH: env.PATH ?? env.Path ?? '', cwd }) ?? name
  const isBatchFile = process.platform === 'win32' && /\.(cmd|bat)$/i.test(file)
  const argv = isBatchFile ? ['cmd.exe', '/d', '/s', '/c', `"${[file, ...rest].map(quoteForCmd).join(' ')}"`] : [file, ...rest]

  return Bun.spawn(argv, { cwd, env, stdin: 'ignore', stdout: 'pipe', stderr: 'pipe', timeout: COMMAND_TIMEOUT_MS, windowsVerbatimArguments: isBatchFile })
}

/** Runs `command` to its end and returns its exit code, its stdout, and everything it printed. */
export async function capture(command: ICommand): Promise<{ code: number; stdout: string; output: string }> {
  const child = spawn(command)
  const [stdout, stderr, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited])

  return { code, stdout, output: `${stdout}${stderr}` }
}

/** Runs `command` to its end and returns what it printed on stdout; a non-zero exit throws with everything it printed. */
export async function run(command: ICommand): Promise<string> {
  const { code, stdout, output } = await capture(command)

  if (code !== 0) {
    throw new CommandFailure(command, `exit code: ${code}`, output)
  }
  return stdout
}

/** Runs `command` and throws, with its output, unless `accepts` takes what it printed. */
export async function expectOutput(command: ICommand, expectation: string, accepts: (stdout: string) => boolean): Promise<string> {
  const { code, stdout, output } = await capture(command)

  if (code !== 0) {
    throw new CommandFailure(command, `exit code: ${code}`, output)
  }
  if (!accepts(stdout)) {
    throw new CommandFailure(command, `exit code: 0, but ${expectation}`, output)
  }
  return stdout
}

function listIsolatedFolders(work: string): Record<string, string> {
  return {
    HOME: join(work, 'home'),
    USERPROFILE: join(work, 'home'),
    APPDATA: join(work, 'home', 'appdata'),
    LOCALAPPDATA: join(work, 'home', 'localappdata'),
    XDG_CACHE_HOME: join(work, 'xdg', 'cache'),
    XDG_CONFIG_HOME: join(work, 'xdg', 'config'),
    XDG_DATA_HOME: join(work, 'xdg', 'data'),
    XDG_STATE_HOME: join(work, 'xdg', 'state'),
    TMPDIR: join(work, 'tmp'),
    TEMP: join(work, 'tmp'),
    TMP: join(work, 'tmp'),
    npm_config_cache: join(work, 'cache', 'npm'),
    pnpm_config_store_dir: join(work, 'cache', 'pnpm-store'),
    pnpm_config_cache_dir: join(work, 'cache', 'pnpm'),
    PNPM_HOME: join(work, 'cache', 'pnpm-home'),
    YARN_GLOBAL_FOLDER: join(work, 'cache', 'yarn'),
    BUN_INSTALL: join(work, 'cache', 'bun-install'),
    BUN_INSTALL_CACHE_DIR: join(work, 'cache', 'bun'),
    DENO_DIR: join(work, 'cache', 'deno'),
  }
}

/** Where each manager reads the registry to install from. */
function buildRegistrySettings(registry: string): Record<string, string> {
  return {
    npm_config_registry: registry,
    NPM_CONFIG_REGISTRY: registry,
    pnpm_config_registry: registry,
    BUN_CONFIG_REGISTRY: registry,
    YARN_NPM_REGISTRY_SERVER: registry,
    YARN_UNSAFE_HTTP_WHITELIST: new URL(registry).hostname,
  }
}

/**
 * The environment of every command: this machine's, without its package manager
 * settings, with each cache and home folder under `work`. With no `registry` the
 * managers install from npm, and their minimum release age is off.
 */
export function createIsolatedEnv(work: string, registry: string | undefined): TEnv {
  const folders = listIsolatedFolders(work)

  for (const folder of Object.values(folders)) {
    mkdirSync(folder, { recursive: true })
  }
  return {
    ...Object.fromEntries(Object.entries(process.env).filter(([name]) => !INHERITED_SETTINGS.test(name))),
    ...folders,
    ...(registry === undefined ? { pnpm_config_minimum_release_age: '0', YARN_NPM_MINIMAL_AGE_GATE: '0' } : buildRegistrySettings(registry)),
    CI: '1',
    DO_NOT_TRACK: '1',
    EXPO_NO_TELEMETRY: '1',
    YARN_ENABLE_TELEMETRY: '0',
    YARN_ENABLE_IMMUTABLE_INSTALLS: 'false',
    npm_config_audit: 'false',
    npm_config_fund: 'false',
    npm_config_update_notifier: 'false',
  }
}
