/**
 * specialists.ts: AIPE agents as a leader's ordinary workers (docs/workstreams.md). The leader drives the
 * `aipe` CLI itself and its agents arrive through `agentop session batch`: nothing here runs AIPE or reads
 * its files.
 */

/** shortcut: only the workstream's own policy is read; take the resolved flow policy once core has one. */
export function asksForAipe(policy: Record<string, unknown>): boolean {
  return policy.specialists === 'aipe'
}

/** The specialist tool that filed a task, read off its title: `aipe session dispatch` files under `aipe/<journey>`. */
export function specialistSourceOfTask(title: string | undefined): 'aipe' | null {
  return title && /^aipe\/./.test(title) ? 'aipe' : null
}
