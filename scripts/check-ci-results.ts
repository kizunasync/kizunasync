/// <reference types="bun" />
import { listMatrixLegs, parseWorkflow, type IWorkflowJob } from './lib/workflows'

interface ISelection {
  full: boolean
  changes: Record<string, string>
  release: boolean
  recovery: boolean
}

export interface IJobResult {
  name: string
  status: string
  conclusion: string | null
}

const jobs = parseWorkflow('ci.yml').jobs

/** Only the predicates in ci.yml are supported. A new selector must be accounted for before it can skip a job. */
function selected(condition: string | undefined, selection: ISelection): boolean {
  if (condition === undefined || selection.full) {
    return true
  }

  if (condition === 'inputs.full == true') {
    return false
  }

  const flags = condition.split(' || ').map((part) => {
    const key = /^needs\.changes\.outputs\.(\w+) == 'true'$/.exec(part)?.[1]
    const flag = key === undefined ? undefined : selection.changes[key]

    if (flag !== 'true' && flag !== 'false') {
      throw new Error(`Missing selector or unsupported condition: ${part}`)
    }

    return flag === 'true'
  })

  return flags.includes(true)
}

function checkNames(name: string, job: IWorkflowJob, full: boolean): string[] {
  const legs = name === 'db' ? (full ? [17, 15] : [17]).map((postgres) => ({ postgres })) : listMatrixLegs(job)

  return legs.map((leg) => {
    const values = Object.values(leg)

    return values.length === 0 ? name : `${name} (${values.join(', ')})`
  })
}

function validateSelectors(selection: ISelection): void {
  for (const name of Object.keys(jobs.changes?.outputs ?? {})) {
    const flag = selection.changes[name]

    if (flag !== 'true' && (selection.full || flag !== 'false')) {
      throw new Error(`Invalid CI selector: ${name}`)
    }
  }

  if (selection.changes.pack === 'true' && selection.changes.db !== 'true') {
    throw new Error('The pack requires the database job')
  }
}

export function requiredChecks(selection: ISelection): string[] {
  if (!selection.recovery) {
    validateSelectors(selection)
  }

  const prefix = selection.release ? 'ci / ' : ''

  return Object.entries(jobs).flatMap(([name, job]) => {
    if (name === 'ok') {
      return selection.recovery ? [prefix + name] : []
    }

    return selected(job.if, selection) ? checkNames(name, job, selection.full).map((label) => prefix + label) : []
  })
}

/** A hosted runner can disappear before a job starts. Its cancellation can be absent from needs.*.result. */
export function incompleteChecks(required: string[], results: IJobResult[]): string[] {
  return required.flatMap((name) => {
    const matches = results.filter((job) => job.name === name)
    const result = matches[0]

    if (result === undefined || matches.length !== 1) {
      return [`${name} has ${matches.length} results`]
    }

    return result.status === 'completed' && result.conclusion === 'success'
      ? []
      : [`${name} ended with ${result.conclusion ?? result.status}`]
  })
}

if (import.meta.main) {
  const recovery = process.argv[2] === '--recovery'
  const release = recovery || process.env.GITHUB_WORKFLOW === 'release'
  const full = release || process.env.FULL_CI === 'true'
  const changes = recovery ? {} : JSON.parse(process.env.CHANGE_FLAGS ?? '{}') as Record<string, string>
  const required = requiredChecks({ full, changes, release, recovery })
  const pages = JSON.parse(await Bun.stdin.text()) as Array<{ jobs: IJobResult[] }>
  const failures = incompleteChecks(required, pages.flatMap((page) => page.jobs))

  if (failures.length > 0 || required.length === 0) {
    throw new Error(`Incomplete CI run\n${failures.join('\n')}`)
  }

  console.log(`Verified ${required.length} successful jobs`)
}
