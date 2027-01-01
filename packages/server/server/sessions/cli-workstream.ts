/**
 * cli-workstream.ts — `agentop workstream`. A thin door over `workstreamOp`: it reads the store itself
 * (no server needed). `--json` prints the body `/api/workstreams` answers for the same request.
 */
import type { WorkstreamMember, WorkstreamReply, WorkstreamView } from '@agentistics/core'
import { parseWorkstreamArgs, WORKSTREAM_USAGE } from './workstream-parse'
import { roleSenderFromBody } from './session-roles'
import { defaultWorkstreamDeps, workstreamOp, type WorkstreamDeps } from './workstream-web'

export interface WorkstreamCliIo {
  out: (line: string) => void
  err: (line: string) => void
  deps: () => Promise<WorkstreamDeps>
  /**
   * The session this command runs inside, if any, and whether that can be proven. A session is held to
   * a session's rules here too: an agent's shell must not be the person.
   */
  caller: () => Promise<{ id?: string; proven: boolean }>
}

export async function defaultCaller(): Promise<{ id?: string; proven: boolean }> {
  const [{ recoverCallerFromTree }, { resolveBackend }, { callerProof }] = await Promise.all([
    import('./cli-session'), import('./index'), import('./session-identity'),
  ])
  const backend = await resolveBackend()
  const id = await recoverCallerFromTree(backend)
  if (!id) return { proven: false }
  const panes = async () => (backend as { listPanePids?: () => Promise<Map<string, number>> }).listPanePids?.()
  return { id, proven: (await callerProof(id, panes)) === 'proven' }
}

const defaultIo: WorkstreamCliIo = {
  out: line => console.log(line),
  err: line => console.error(line),
  deps: defaultWorkstreamDeps,
  caller: defaultCaller,
}

const member = (m: WorkstreamMember): string => `${m.title ? `${m.title} ` : ''}(${m.id})${m.ended ? ' ended' : ''}`

function summary(w: WorkstreamView): string {
  const coordinator = !w.coordinator || w.coordinator.ended ? 'no coordinator' : 'coordinator running'
  const leaders = w.leaders.filter(l => !l.ended).length
  return `${w.id}  ${w.name}  [${w.archivedAt ? 'archived, ' : ''}${coordinator}, ${leaders} live leader${leaders === 1 ? '' : 's'}]${w.subject ? `  ${w.subject}` : ''}`
}

function detail(w: WorkstreamView): string {
  return [
    summary(w),
    `repositories: ${w.repos.join(', ') || '—'}`,
    `coordinator:  ${w.coordinator ? member(w.coordinator) : '—'}`,
    `leaders:      ${w.leaders.map(member).join(', ') || '—'}`,
    'instructions:',
    w.instructions || '—',
  ].join('\n')
}

export async function runWorkstream(argv: readonly string[], io: WorkstreamCliIo = defaultIo): Promise<number> {
  const cmd = parseWorkstreamArgs(argv)
  if (cmd.kind === 'help') { io.out(WORKSTREAM_USAGE); return 0 }
  if (cmd.kind === 'error') { io.err(cmd.message); return 2 }
  const caller = await io.caller()
  const who = await roleSenderFromBody(
    caller.id ? { session: { id: caller.id, token: '' } } : {},
    async () => (caller.proven ? caller.id! : null),
  )
  const reply: WorkstreamReply = who.ok ? await workstreamOp(who.sender, cmd.request, await io.deps()) : who
  if (cmd.json) io.out(JSON.stringify(reply, null, 2))
  else if (!reply.ok) io.err(reply.message)
  else if ('workstreams' in reply) io.out(reply.workstreams.map(summary).join('\n') || 'No workstreams yet. Create one: agentop workstream new "<name>"')
  else io.out(detail(reply.workstream))
  return reply.ok ? 0 : 1
}
