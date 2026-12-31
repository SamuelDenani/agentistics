/** workstream-parse.ts — PURE. `agentop workstream …` argv -> a typed command (`cli-workstream.ts` runs it). */
// The request types live here: a pure module must not import the door, which reaches the store.
import type { WorkstreamInput } from '@agentistics/core'

export type WorkstreamOpName = 'list' | 'show' | 'create' | 'edit' | 'archive' | 'restore'

export interface WorkstreamRequest extends Partial<WorkstreamInput> {
  op: WorkstreamOpName
  ref?: string
  /** `list`: archived ones too. */
  all?: boolean
}

export type WorkstreamCommand =
  | { kind: 'run'; request: WorkstreamRequest; json: boolean }
  | { kind: 'help' }
  | { kind: 'error'; message: string }

export const WORKSTREAM_USAGE = `Usage:
  agentop workstream [ls] [--all] [--json]                     list the workstreams (--all: archived too)
  agentop workstream show <ref> [--json]                       one workstream and its sessions
  agentop workstream new "<name>" [--subject T] [--instructions T] [--repo R]… [--json]
  agentop workstream edit <ref> [--name N] [--subject T] [--instructions T] [--repo R]… [--json]
  agentop workstream archive <ref> [--json]                    refused while one of its sessions runs
  agentop workstream restore <ref> [--json]
<ref> is an id, an exact name or a unique id prefix. --repo repeats and replaces the list (--repo '' clears it).`

const VERBS = { ls: 'list', list: 'list', show: 'show', new: 'create', edit: 'edit', archive: 'archive', restore: 'restore' } as const
const FIELD_FLAGS = { '--name': 'name', '--subject': 'subject', '--instructions': 'instructions' } as const

export function parseWorkstreamArgs(argv: readonly string[]): WorkstreamCommand {
  const bad = (message: string): WorkstreamCommand => ({ kind: 'error', message: `${message}\n${WORKSTREAM_USAGE}` })
  const words: string[] = []
  const fields: Partial<WorkstreamRequest> = {}
  let repos: string[] | undefined
  let json = false
  let all = false
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!
    if (a === '--json') json = true
    else if (a === '--all') all = true
    else if (a === '--help' || a === '-h') return { kind: 'help' }
    else if (a === '--repo' || a in FIELD_FLAGS) {
      const value = argv[++i]
      if (value === undefined) return bad(`${a} needs a value.`)
      if (a === '--repo') repos = [...(repos ?? []), ...(value ? [value] : [])]
      else fields[FIELD_FLAGS[a as keyof typeof FIELD_FLAGS]] = value
    } else if (a.startsWith('-')) return bad(`Unknown option "${a}".`)
    else words.push(a)
  }
  const head = words.shift() ?? 'ls'
  if (head === 'help') return { kind: 'help' }
  if (!Object.hasOwn(VERBS, head)) return bad(`Unknown subcommand "${head}".`)
  const op = VERBS[head as keyof typeof VERBS]
  // Joined, like `agentop task`: a name with spaces is the common case.
  const text = words.join(' ').trim()
  const editing = Object.keys(fields).length > 0 || repos !== undefined
  if (editing && op !== 'create' && op !== 'edit') return bad(`\`${head}\` takes no field options.`)
  if (all && op !== 'list') return bad('--all goes with `ls`.')
  if (op === 'list' && text) return bad('`ls` takes no reference.')
  if (op !== 'list' && !text) return bad(`\`${head}\` needs a ${op === 'create' ? 'name' : 'reference'}.`)
  if (op === 'create' && fields.name !== undefined) return bad('`new` takes the name as its argument, not --name.')
  return {
    kind: 'run', json,
    request: {
      op, ...fields,
      ...(repos ? { repos } : {}),
      ...(all ? { all: true } : {}),
      ...(op === 'create' ? { name: text } : text ? { ref: text } : {}),
    },
  }
}
