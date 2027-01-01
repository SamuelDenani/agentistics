/**
 * specialists.ts: AIPE agents as a leader's ordinary workers (docs/workstreams.md). The leader drives the
 * `aipe` CLI itself and its agents arrive through `agentop session batch`: nothing here runs AIPE or reads
 * its files.
 */

import { resolveFlowPolicy } from '@agentistics/core'

/** The resolved flow policy answers: the workstream's own `specialists`, else the person's global one. */
export function asksForAipe(global: unknown, workstream: unknown): boolean {
  return resolveFlowPolicy(global, workstream).policy.specialists === 'aipe'
}

/** The specialist tool that filed a task, read off its title: `aipe session dispatch` files under `aipe/<journey>`. */
export function specialistSourceOfTask(title: string | undefined): 'aipe' | null {
  return title && /^aipe\/./.test(title) ? 'aipe' : null
}
