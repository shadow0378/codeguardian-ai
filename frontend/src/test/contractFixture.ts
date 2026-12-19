// Explicitly synthetic, offline contract fixture shared by integration and browser tests.
import { example, history } from '../demo'
import { ApiError, type RunSource } from '../api/client'
import type { RunResponse } from '../api/model'

export const current = history[0]
export const older = history[1]
export function fixtureSource(): RunSource {
  const read = (id: string) => example(id)
  const summary = ({
    workflowRunId,
    repository,
    branch,
    mode,
    status,
    stage,
    startedAt,
    endedAt,
    totals,
  }: RunResponse) => ({
    workflowRunId,
    repository,
    branch,
    mode,
    status,
    stage,
    startedAt,
    endedAt,
    totals,
  })
  return {
    async health() {
      return { status: 'ok', checkedAt: current.startedAt }
    },
    async latest() {
      return current
    },
    async runs() {
      return { items: history.map(summary), nextCursor: null }
    },
    async run(id) {
      return history.find((r) => r.workflowRunId === id)!
    },
    async tasks(id) {
      return { workflowRunId: id, tasks: read(id).tasks! }
    },
    async agents(id) {
      return { workflowRunId: id, agents: read(id).agents! }
    },
    async events(id) {
      return { workflowRunId: id, items: read(id).events!, nextCursor: null }
    },
    async recovery(id) {
      return read(id).recovery!
    },
    async report(id) {
      const report = read(id).report
      if (!report) throw new ApiError('REPORT_NOT_READY')
      return report
    },
    async emailStatus(id) {
      return read(id).email!
    },
  }
}
