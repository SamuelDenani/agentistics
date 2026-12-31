/**
 * workstream-web.ts — the one operation on a workstream (list, show, create, edit, archive, restore)
 * behind `/api/workstreams`, `agentop workstream` and the MCP tools. The doors only translate; who may
 * do what is decided here. See docs/workstreams.md.
 *
 * `sender` is the PROVEN calling session, or `null` for the person.
 */
import {
  archiveWorkstream, createWorkstream, editWorkstream, resolveWorkstream, restoreWorkstream,
  type Workstream, type WorkstreamInput, type WorkstreamLiveSession, type WorkstreamMember,
  type WorkstreamReply, type WorkstreamResult, type WorkstreamView, type WorkstreamsDoc,
} from '@agentistics/core'
import { roleSenderFromBody } from './session-roles'
import { currentLeaderId, type TeamRow } from './team-links'
import { coordinatorHeld, mutateWorkstreams, newWorkstreamId, readWorkstreams, workstreamLeaders } from './workstream-store'

export type WorkstreamOpName = 'list' | 'show' | 'create' | 'edit' | 'archive' | 'restore'

export interface WorkstreamRequest extends Partial<WorkstreamInput> {
  op: WorkstreamOpName
  ref?: string
  /** `list`: archived ones too. */
  all?: boolean
}

export type WorkstreamRow = TeamRow & { label?: string | undefined; task?: string | undefined }

export interface WorkstreamDeps {
  dataDir?: string
  rows: () => Promise<readonly WorkstreamRow[]>
  /** `undefined` = the backend cannot list, which proves nothing dead. */
  live: () => Promise<ReadonlySet<string> | undefined>
  newId?: () => string
}

export async function defaultWorkstreamDeps(): Promise<WorkstreamDeps> {
  const [{ readRegistry }, { liveIdsOf }, { resolveBackend }] = await Promise.all([
    import('./registry'), import('./spawn-filing-io'), import('./index'),
  ])
  return { rows: readRegistry, live: async () => liveIdsOf(await resolveBackend()) }
}

const MESSAGES: Record<string, string> = {
  unknown_workstream: 'No workstream matches that reference.',
  ambiguous_workstream: 'More than one workstream matches that reference; use its id.',
  invalid_name: 'A workstream needs a non-blank name.',
  missing_argument: 'A required argument is missing.',
  bad_request: 'The request is not valid.',
  method_not_allowed: 'Method not allowed.',
  person_only: 'Only the person creates, renames, archives or restores a workstream, or changes its repositories or policy.',
  not_coordinator: 'Only this workstream\'s own coordinator may edit its subject and instructions.',
  live_sessions: 'This workstream has live sessions: end them first. Nothing was archived.',
  busy: 'The workstreams file is busy; try again.',
  read_only: 'The workstreams file was written by a newer agentistics; update this one.',
  unreadable: 'The workstreams file cannot be read.',
}

const fail = (code: string, sessions?: WorkstreamLiveSession[]): WorkstreamReply => {
  const named = sessions?.map(s => `${s.as} ${s.title ? `"${s.title}" ` : ''}(${s.id})`).join(', ')
  return { ok: false, code, message: `${MESSAGES[code] ?? code}${named ? ` Live: ${named}.` : ''}`, ...(sessions ? { sessions } : {}) }
}

function coordinatorOf(w: Workstream, rows: readonly WorkstreamRow[], live: ReadonlySet<string> | undefined): WorkstreamMember | undefined {
  if (!w.coordinatorSessionId) return undefined
  const id = currentLeaderId(rows, w.coordinatorSessionId)
  const row = rows.find(r => r.id === id)
  const title = row?.label || row?.task
  return {
    id,
    ...(row?.conversationId ? { conversationId: row.conversationId } : {}),
    ...(title ? { title } : {}),
    ended: !coordinatorHeld(w, rows, live),
  }
}

function viewOf(w: Workstream, rows: readonly WorkstreamRow[], live: ReadonlySet<string> | undefined): WorkstreamView {
  const coordinator = coordinatorOf(w, rows, live)
  return {
    id: w.id, name: w.name, subject: w.subject, repos: w.repos, instructions: w.instructions, policy: w.policy,
    createdAt: w.createdAt, updatedAt: w.updatedAt,
    ...(w.archivedAt ? { archivedAt: w.archivedAt } : {}),
    ...(coordinator ? { coordinator } : {}),
    leaders: workstreamLeaders(w, rows, live),
  }
}

/** The sessions of `w` that are still running: what refuses an archive. */
function liveSessionsOf(w: Workstream, rows: readonly WorkstreamRow[], live: ReadonlySet<string> | undefined): WorkstreamLiveSession[] {
  const coordinator = coordinatorOf(w, rows, live)
  const named = (as: WorkstreamLiveSession['as']) => (m: WorkstreamMember): WorkstreamLiveSession =>
    ({ as, id: m.id, ...(m.title ? { title: m.title } : {}) })
  return [
    ...(coordinator && !coordinator.ended ? [named('coordinator')(coordinator)] : []),
    ...workstreamLeaders(w, rows, live).filter(l => !l.ended && l.id !== coordinator?.id).map(named('leader')),
  ]
}

export async function workstreamOp(sender: string | null, req: WorkstreamRequest, deps: WorkstreamDeps): Promise<WorkstreamReply> {
  if (sender && (req.op === 'create' || req.op === 'archive' || req.op === 'restore')) return fail('person_only')
  // What a session may change is an allow-list: a field added to a workstream later starts as the person's.
  if (sender && req.op === 'edit' && (req.name !== undefined || req.repos !== undefined || req.policy !== undefined)) return fail('person_only')
  const fields: Partial<WorkstreamInput> = {
    ...(req.name !== undefined ? { name: req.name } : {}),
    ...(req.subject !== undefined ? { subject: req.subject } : {}),
    ...(req.instructions !== undefined ? { instructions: req.instructions } : {}),
    ...(req.repos !== undefined ? { repos: req.repos } : {}),
    ...(req.policy !== undefined ? { policy: req.policy } : {}),
  }
  if (req.op !== 'list' && req.op !== 'create' && !req.ref) return fail('missing_argument')
  if (req.op === 'edit' && Object.keys(fields).length === 0) return fail('missing_argument')
  const ref = req.ref ?? ''
  const rows = await deps.rows()

  if (req.op === 'list' || req.op === 'show') {
    const { doc, unreadable } = await readWorkstreams(deps.dataDir)
    // Never an empty list for a file that cannot be read: that would claim there are none.
    if (unreadable) return fail('unreadable')
    const live = await deps.live()
    if (req.op === 'list') {
      return { ok: true, workstreams: doc.workstreams.filter(w => req.all || !w.archivedAt).map(w => viewOf(w, rows, live)) }
    }
    const found = resolveWorkstream(doc, ref)
    return found.ok ? { ok: true, workstream: viewOf(found.workstream, rows, live) } : fail(found.error)
  }

  const now = new Date().toISOString()
  let refused: WorkstreamReply | undefined
  // Every check that reads the record runs inside the store's lock, so a coordinator cannot be claimed
  // between the check and the write.
  const done = await mutateWorkstreams(async (doc: WorkstreamsDoc): Promise<WorkstreamResult> => {
    if (req.op === 'create') return createWorkstream(doc, { ...fields, name: req.name ?? '' }, (deps.newId ?? newWorkstreamId)(), now)
    const found = resolveWorkstream(doc, ref)
    if (!found.ok) return found
    const w = found.workstream
    const refuse = (reply: WorkstreamReply): WorkstreamResult => { refused = reply; return { ok: true, doc, workstream: w } }
    if (req.op === 'restore') return restoreWorkstream(doc, w.id, now)
    if (req.op === 'archive') {
      const running = w.archivedAt ? [] : liveSessionsOf(w, rows, await deps.live())
      return running.length ? refuse(fail('live_sessions', running)) : archiveWorkstream(doc, w.id, now)
    }
    if (sender && (!w.coordinatorSessionId || currentLeaderId(rows, w.coordinatorSessionId) !== currentLeaderId(rows, sender))) {
      return refuse(fail('not_coordinator'))
    }
    return editWorkstream(doc, w.id, fields, now)
  }, deps.dataDir)
  if (refused) return refused
  if (!done.ok) return fail(done.error)
  return { ok: true, workstream: viewOf(done.workstream, rows, await deps.live()) }
}

const isStrings = (v: unknown): v is string[] => Array.isArray(v) && v.every(x => typeof x === 'string')
const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v)

/** A wire body -> a request, or `null` when a field has the wrong type: it is refused, never dropped. */
export function workstreamRequest(body: Record<string, unknown>, op: WorkstreamOpName, ref?: string): WorkstreamRequest | null {
  const { name, subject, instructions, repos, policy, all } = body
  if ([name, subject, instructions].some(v => v !== undefined && typeof v !== 'string')) return null
  if (repos !== undefined && !isStrings(repos)) return null
  if (policy !== undefined && !isObject(policy)) return null
  return {
    op,
    ...(ref ? { ref } : {}),
    ...(all === true ? { all: true } : {}),
    ...(typeof name === 'string' ? { name } : {}),
    ...(typeof subject === 'string' ? { subject } : {}),
    ...(typeof instructions === 'string' ? { instructions } : {}),
    ...(isStrings(repos) ? { repos } : {}),
    ...(isObject(policy) ? { policy } : {}),
  }
}

export function workstreamStatus(out: WorkstreamReply): number {
  if (out.ok) return 200
  switch (out.code) {
    case 'unverified_sender': case 'person_only': case 'not_coordinator': return 403
    case 'unknown_workstream': return 404
    case 'ambiguous_workstream': case 'live_sessions': case 'read_only': case 'busy': return 409
    case 'unreadable': return 503
    case 'method_not_allowed': return 405
    default: return 400
  }
}

/**
 * `GET /api/workstreams` (the list, `?all=1` with the archived), `POST /api/workstreams` (create, or
 * `op: list`) and `POST /api/workstreams/:ref` (edit, or `op: show | archive | restore`).
 */
export async function workstreamRoute(
  method: string,
  url: URL,
  body: unknown,
  verify: (id: unknown, token: unknown) => Promise<string | null>,
  deps: WorkstreamDeps,
): Promise<{ status: number; body: WorkstreamReply }> {
  const reply = (out: WorkstreamReply) => ({ status: workstreamStatus(out), body: out })
  const segment = url.pathname.slice('/api/workstreams'.length).replace(/^\//, '')
  if (method === 'GET' && !segment) return reply(await workstreamOp(null, { op: 'list', ...(url.searchParams.get('all') === '1' ? { all: true } : {}) }, deps))
  if (method !== 'POST') return reply(fail('method_not_allowed'))
  // A body that is not an object must never be read as the person asking for the default operation.
  if (!isObject(body)) return reply(fail('bad_request'))
  const who = await roleSenderFromBody(body, verify, body.lang === 'pt' ? 'pt' : 'en')
  if (!who.ok) return reply(who)
  let ref = ''
  try { ref = decodeURIComponent(segment) } catch { return reply(fail('bad_request')) }
  const allowed: readonly WorkstreamOpName[] = ref ? ['edit', 'show', 'archive', 'restore'] : ['create', 'list']
  const op = body.op === undefined ? allowed[0]! : allowed.find(o => o === body.op)
  const request = op && workstreamRequest(body, op, ref)
  return reply(request ? await workstreamOp(who.sender, request, deps) : fail('bad_request'))
}
