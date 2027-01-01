/**
 * cli-flow-policy.ts — `agentop flow-policy`. A thin door over `flowPolicyOp`: it works on the stores
 * directly (no server needed), handed in by `bin/cli.ts`. `--json` prints the body `/api/flow-policy`
 * answers for the same request.
 */
import { FLOW_LEVELS, type ModelChoice } from '@agentistics/core'
import { flowPolicyOp, type FlowPolicyDeps, type FlowPolicyReply, type FlowPolicyRequest, type RoleSenderFromBody } from './flow-policy-web'

export const FLOW_POLICY_USAGE = `Usage:
  agentop flow-policy [show] [--workstream W] [--json]
  agentop flow-policy set <level> [--harness H] [--model M] [--effort E]     replaces that level's choice
  agentop flow-policy set specialists <aipe|loopwright|none>
  agentop flow-policy set report <every-milestone|result|only-blocked>
  agentop flow-policy set max-sessions <n>
  agentop flow-policy unset <level|specialists|report|max-sessions>          the layer below answers again
<level> is ${FLOW_LEVELS.join(', ')}. Without --workstream it is the global policy. max-sessions and
report are stored and nothing enforces them yet.`

const FIELDS = { specialists: 'specialists', report: 'report', 'max-sessions': 'maxSessions' } as const
const CHOICE_FLAGS = { '--harness': 'harness', '--model': 'model', '--effort': 'effort' } as const

export type FlowPolicyCommand =
  | { kind: 'run'; request: FlowPolicyRequest; json: boolean }
  | { kind: 'help' }
  | { kind: 'error'; message: string }

export function parseFlowPolicyArgs(argv: readonly string[]): FlowPolicyCommand {
  const bad = (message: string): FlowPolicyCommand => ({ kind: 'error', message: `${message}\n${FLOW_POLICY_USAGE}` })
  const words: string[] = []
  const choice: ModelChoice = {}
  let workstream: string | undefined
  let json = false
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!
    if (a === '--json') json = true
    else if (a === '--help' || a === '-h') return { kind: 'help' }
    else if (a === '--workstream' || Object.hasOwn(CHOICE_FLAGS, a)) {
      const value = argv[++i]
      if (!value) return bad(`${a} needs a value.`)
      if (a === '--workstream') workstream = value
      else choice[CHOICE_FLAGS[a as keyof typeof CHOICE_FLAGS]] = value
    } else if (a.startsWith('-')) return bad(`Unknown option "${a}".`)
    else words.push(a)
  }
  const [verb = 'show', name, value, ...extra] = words
  const flagged = Object.keys(choice).length > 0
  const run = (patch?: Record<string, unknown>): FlowPolicyCommand =>
    ({ kind: 'run', json, request: { ...(workstream ? { workstream } : {}), ...(patch ? { patch } : {}) } })
  if (verb === 'help') return { kind: 'help' }
  if (verb === 'show') return name || flagged ? bad('`show` takes only --workstream and --json.') : run()
  if (verb !== 'set' && verb !== 'unset') return bad(`Unknown subcommand "${verb}".`)
  const level = (FLOW_LEVELS as readonly string[]).includes(name ?? '') ? name! : undefined
  const field = name && Object.hasOwn(FIELDS, name) ? FIELDS[name as keyof typeof FIELDS] : undefined
  if (!level && !field) return bad(`\`${verb}\` needs a level or one of ${Object.keys(FIELDS).join(', ')}.`)
  if (extra.length > 0 || (value !== undefined && (verb === 'unset' || level))) return bad('Too many arguments.')
  if (flagged && (verb === 'unset' || field)) return bad('--harness, --model and --effort go with `set <level>`.')
  if (verb === 'unset') return run(level ? { models: { [level]: null } } : { [field!]: null })
  if (level) return flagged ? run({ models: { [level]: choice } }) : bad('`set <level>` needs --harness, --model or --effort.')
  if (value === undefined) return bad(`\`set ${name}\` needs a value.`)
  // A non-number stays a string, and the write refuses it by name.
  return run({ [field!]: field === 'maxSessions' && /^\d+$/.test(value) ? Number(value) : value })
}

function describe(reply: Extract<FlowPolicyReply, { ok: true }>): string {
  const { policy, from, invalid } = reply.resolved
  const layer = (l: string | undefined): string => (l === 'workstream' ? 'this workstream' : l ?? 'default')
  const row = (name: string, value: string, l: string | undefined): string => `${name.padEnd(13)} ${value.padEnd(40)} [${layer(l)}]`
  return [
    reply.workstream ? `Flow policy of ${reply.workstream.name} (${reply.workstream.id})` : 'Global flow policy',
    ...FLOW_LEVELS.map(level => {
      const c = policy.models[level]
      const text = c ? [c.harness, c.model, c.effort && `effort ${c.effort}`].filter(Boolean).join(' ') : 'CLI default'
      return row(level, text, from.models[level])
    }),
    row('specialists', policy.specialists, from.specialists),
    row('max sessions', policy.maxSessions === null ? 'no ceiling' : String(policy.maxSessions), from.maxSessions),
    row('report', policy.report, from.report),
    ...invalid.map(i => `ignored, not a valid value: ${i.field} [${layer(i.layer)}]`),
  ].join('\n')
}

export interface FlowPolicyCliIo {
  out: (line: string) => void
  err: (line: string) => void
  caller: () => Promise<{ id?: string; proven: boolean }>
  sender: RoleSenderFromBody
  deps: FlowPolicyDeps
}

export async function runFlowPolicy(argv: readonly string[], io: FlowPolicyCliIo): Promise<number> {
  const cmd = parseFlowPolicyArgs(argv)
  if (cmd.kind === 'help') { io.out(FLOW_POLICY_USAGE); return 0 }
  if (cmd.kind === 'error') { io.err(cmd.message); return 2 }
  const caller = await io.caller()
  const who = await io.sender(
    caller.id ? { session: { id: caller.id, token: '' } } : {},
    async () => (caller.proven ? caller.id! : null),
  )
  const reply: FlowPolicyReply = who.ok ? await flowPolicyOp(who.sender, cmd.request, io.deps) : who
  if (cmd.json) io.out(JSON.stringify(reply, null, 2))
  else if (!reply.ok) io.err(reply.message)
  else io.out(describe(reply))
  return reply.ok ? 0 : 1
}
