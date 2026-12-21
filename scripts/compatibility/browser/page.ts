/**
 * The page of the browser part: it opens a database with the client build its URL names, so a release and this build take turns on the same file. `run.mjs` drives it through `window.kz`.
 */

import type { IClientApp, IClientModule, IClientResult, TRow } from '../device'

interface IWebModule {
  createWebWorkerDriver(name: string): unknown
}

const USER = '6f1f6f0e-0000-4000-8000-000000000001'
const BODY_SPREAD = 300

const query = new URLSearchParams(location.search)
const label = query.get('label') ?? ''
const core = (await import(/* @vite-ignore */ query.get('core') ?? '')) as IClientModule
const web = (await import(/* @vite-ignore */ query.get('web') ?? '')) as IWebModule

const refuse = async (): Promise<never> => {
  throw Object.assign(new Error('offline'), { retryable: true })
}

const config = core.defineConfig({ tables: { notes: { sync: 'read-write', bucket: core.byColumn('user_id') } } })
let app: IClientApp

const createId = (n: number): string => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`

function unwrap({ data, error }: IClientResult): unknown {
  if (error) {
    throw new Error(`${error.code}: ${error.message}`)
  }
  return data
}

async function open(name: string): Promise<void> {
  const driver = web.createWebWorkerDriver(name)

  app = core.createKizunaSync(driver, { pull: refuse, push: refuse }, config, { shouldSyncAutomatically: () => false })
  app.setBucket({ user_id: USER })
  await app.getOutboxDepth()
}

async function write(from: number, count: number): Promise<void> {
  for (let n = from; n < from + count; n += 1) {
    unwrap(await app.from('notes').insert({ id: createId(n), user_id: USER, body: `row ${n} 絆 ${'x'.repeat(n % BODY_SPREAD)}`, qty: n }))
  }
  unwrap(await app.from('notes').update({ body: `edited by ${label}` }).eq('id', createId(from)))
  unwrap(await app.from('notes').delete().eq('id', createId(from + 1)))
}

async function read(): Promise<{ depth: number; rows: string[] }> {
  const rows = unwrap(await app.from('notes').select('*')) as TRow[]

  return { depth: await app.getOutboxDepth(), rows: rows.map((row) => JSON.stringify(row)).sort() }
}

Object.assign(window, { kz: { open, write, read, close: () => app.dispose() } })
document.title = 'ready'
