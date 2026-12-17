/// <reference types="bun" />
/** The GitHub workflows of the repository, parsed for the tests that check what CI and the deploy run. */
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { listRepositoryFiles, REPO_ROOT } from './doc-code-blocks'

export interface IWorkflowStep {
  run?: string
  env?: Record<string, unknown>
}

export interface IWorkflowJob {
  steps?: IWorkflowStep[]
  env?: Record<string, unknown>
}

export interface IWorkflow {
  file: string
  env?: Record<string, unknown>
  jobs: Record<string, IWorkflowJob>
}

export function readWorkflows(): IWorkflow[] {
  return listRepositoryFiles(['.github/workflows/*.yml']).map((file) => ({
    ...(Bun.YAML.parse(readFileSync(join(REPO_ROOT, file), 'utf8')) as Omit<IWorkflow, 'file'>),
    file,
  }))
}
