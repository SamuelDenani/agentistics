/**
 * specialists.ts: AIPE or Loopwright agents as a leader's ordinary workers (docs/workstreams.md). The leader
 * drives either tool itself and its agents arrive through `agentop session`: nothing here runs one or reads
 * its files.
 */

/** Loopwright (v0.6.0, `sessionArgs`) opens every worker with exactly this prompt. */
export function isLoopwrightWorkerPrompt(prompt: string | undefined): boolean {
  return /^Read \.loopwright\/run\/[^/\s]+\/prompt\.md and carry it out\.$/.test(prompt ?? '')
}

/** The specialist tool that filed a task, read off its title: `aipe session dispatch` files under `aipe/<journey>`. */
export function specialistSourceOfTask(title: string | undefined): 'aipe' | null {
  return title && /^aipe\/./.test(title) ? 'aipe' : null
}
