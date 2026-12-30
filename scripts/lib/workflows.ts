/**
 * The jobs of every file in .github/workflows, parsed as YAML so that comments and job names are never read as commands.
 */
import { readdirSync, readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'

const WORKFLOWS = resolve(import.meta.dir, '../../.github/workflows')

export interface IWorkflowStep {
  uses?: string
  run?: string
  if?: string
  'working-directory'?: string
  with?: Record<string, unknown>
  env?: Record<string, string>
}

export interface IWorkflowJob {
  'runs-on'?: string
  needs?: string | string[]
  if?: string
  env?: Record<string, string>
  environment?: unknown
  outputs?: Record<string, string>
  'timeout-minutes'?: number
  strategy?: { matrix?: Record<string, unknown> }
  steps?: IWorkflowStep[]
}

export interface IWorkflow {
  env?: Record<string, string>
  jobs: Record<string, IWorkflowJob>
}

export interface IWorkflowEntry {
  file: string
  name: string
  job: IWorkflowJob

  /** Every job of the same file, by name. */
  siblings: Record<string, IWorkflowJob>
}

export function parseWorkflow(file: string): IWorkflow {
  return Bun.YAML.parse(readFileSync(join(WORKFLOWS, file), 'utf8')) as IWorkflow
}

export function listWorkflowJobs(): IWorkflowEntry[] {
  return readdirSync(WORKFLOWS).flatMap((file) => {
    const { jobs } = parseWorkflow(file)

    return Object.entries(jobs).map(([name, job]) => ({ file, name, job, siblings: jobs }))
  })
}

/** One record per matrix leg; a list written as an expression has no leg to read. */
export function listMatrixLegs(job: IWorkflowJob): Array<Record<string, unknown>> {
  const { include, ...axes } = job.strategy?.matrix ?? {}
  let legs: Array<Record<string, unknown>> = [{}]

  for (const [axis, values] of Object.entries(axes)) {
    if (Array.isArray(values)) {
      legs = legs.flatMap((leg) => values.map((value: unknown) => ({ ...leg, [axis]: value })))
    }
  }
  const added = Array.isArray(include) ? (include as Array<Record<string, unknown>>) : []

  return Object.keys(axes).length === 0 && added.length > 0 ? added : [...legs, ...added]
}
