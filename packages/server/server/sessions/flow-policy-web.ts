/**
 * flow-policy-web.ts — the one operation on a flow policy (read it, patch it), global or of one
 * workstream, behind `/api/flow-policy` and `agentop flow-policy`. Only the person writes: a session
 * that proves itself is refused. See docs/workstreams.md.
 *
 * `sender` is the PROVEN calling session, or `null` for the person.
 *
 * It imports no store: the composition roots (`server/index.ts`, `bin/cli.ts`) hand them in, so this module
 * can write nothing it was not given (`delivery/doors.lint.test.ts`).
 */
import {
  editWorkstream, patchFlowPolicy, resolveFlowPolicy, resolveWorkstream, type ResolvedFlowPolicy,
} from '@agentistics/core'

type PreferencesStore = Pick<typeof import('../preferences'), 'readPreferences' | 'updatePreferences'>
type WorkstreamStore = Pick<typeof import('./workstream-store'), 'readWorkstreams' | 'mutateWorkstreams'>
export type RoleSenderFromBody = typeof import('./session-roles').roleSenderFromBody
export type RoleSender = (body: { session?: unknown }) => ReturnType<RoleSenderFromBody>

export interface FlowPolicyRequest {
  /** Absent = the global policy. */
  workstream?: string
  /** `patchFlowPolicy`'s shape. Absent = read. */
  patch?: unknown
}

export type FlowPolicyReply =
  | {
    ok: true
    /** The stored layers, as written. */
    global: unknown
    workstream?: { id: string; name: string; policy: Record<string, unknown> }
    resolved: ResolvedFlowPolicy
  }
  | { ok: false; code: string; message: string }

export interface FlowPolicyDeps extends WorkstreamStore {
  dataDir?: string
  readGlobal: () => Promise<unknown>
  /** `change` runs inside the preferences' write lock; `undefined` writes nothing. */
  writeGlobal: (change: (current: unknown) => Record<string, unknown> | undefined) => Promise<void>
}

export function flowPolicyDeps(prefs: PreferencesStore, workstreams: WorkstreamStore, dataDir?: string): FlowPolicyDeps {
  return {
    ...(dataDir ? { dataDir } : {}),
    readWorkstreams: workstreams.readWorkstreams,
    mutateWorkstreams: workstreams.mutateWorkstreams,
    readGlobal: async () => (await prefs.readPreferences()).flowPolicy,
    writeGlobal: async change => {
      await prefs.updatePreferences(current => {
        const next = change(current.flowPolicy)
        return next && { flowPolicy: Object.keys(next).length > 0 ? next : undefined }
      })
    },
  }
}

const MESSAGES: Record<string, string> = {
  person_only: 'Only the person changes a flow policy.',
  invalid_value: 'Not a valid flow policy value; nothing was changed.',
  unknown_workstream: 'No workstream matches that reference.',
  ambiguous_workstream: 'More than one workstream matches that reference; use its id.',
  bad_request: 'The request is not valid.',
  method_not_allowed: 'Method not allowed.',
  busy: 'The workstreams file is busy; try again.',
  read_only: 'The workstreams file was written by a newer agentistics; update this one.',
  unreadable: 'The workstreams file cannot be read.',
}

const fail = (code: string, fields?: string[]): FlowPolicyReply =>
  ({ ok: false, code, message: `${MESSAGES[code] ?? code}${fields ? ` Refused: ${fields.join(', ')}.` : ''}` })

export async function flowPolicyOp(sender: string | null, req: FlowPolicyRequest, deps: FlowPolicyDeps): Promise<FlowPolicyReply> {
  if (req.patch !== undefined) {
    if (sender) return fail('person_only')
    let invalid: string[] | undefined
    const apply = (current: unknown): Record<string, unknown> | undefined => {
      const out = patchFlowPolicy(current, req.patch)
      if (out.ok) return out.next
      invalid = out.invalid
      return undefined
    }
    if (req.workstream) {
      const ref = req.workstream
      const done = await deps.mutateWorkstreams(doc => {
        const found = resolveWorkstream(doc, ref)
        if (!found.ok) return found
        const policy = apply(found.workstream.policy)
        if (!policy) return { ok: true, doc, workstream: found.workstream }
        return editWorkstream(doc, found.workstream.id, { policy }, new Date().toISOString())
      }, deps.dataDir)
      if (!done.ok) return fail(done.error)
    } else {
      await deps.writeGlobal(apply)
    }
    if (invalid) return fail('invalid_value', invalid)
  }
  const global = await deps.readGlobal() ?? {}
  if (!req.workstream) return { ok: true, global, resolved: resolveFlowPolicy(global) }
  const { doc, unreadable } = await deps.readWorkstreams(deps.dataDir)
  if (unreadable) return fail('unreadable')
  const found = resolveWorkstream(doc, req.workstream)
  if (!found.ok) return fail(found.error)
  const { id, name, policy } = found.workstream
  return { ok: true, global, workstream: { id, name, policy }, resolved: resolveFlowPolicy(global, policy) }
}

const STATUS: Record<string, number> = {
  person_only: 403, unverified_sender: 403, unknown_workstream: 404, method_not_allowed: 405,
  ambiguous_workstream: 409, read_only: 409, busy: 409, unreadable: 503,
}

export function flowPolicyStatus(out: FlowPolicyReply): number {
  return out.ok ? 200 : STATUS[out.code] ?? 400
}

/** `GET /api/flow-policy[?workstream=ref]` and `POST /api/flow-policy` `{ patch, workstream?, session? }`. */
export async function flowPolicyRoute(
  method: string,
  url: URL,
  body: unknown,
  sender: RoleSender,
  deps: FlowPolicyDeps,
): Promise<{ status: number; body: FlowPolicyReply }> {
  const reply = (out: FlowPolicyReply) => ({ status: flowPolicyStatus(out), body: out })
  if (method === 'GET') {
    const workstream = url.searchParams.get('workstream')
    return reply(await flowPolicyOp(null, workstream ? { workstream } : {}, deps))
  }
  if (method !== 'POST') return reply(fail('method_not_allowed'))
  // A body that is not an object must never be read as the person asking for anything.
  if (typeof body !== 'object' || body === null || Array.isArray(body)) return reply(fail('bad_request'))
  const { patch, workstream } = body as { patch?: unknown; workstream?: unknown }
  const who = await sender(body as { session?: unknown })
  if (!who.ok) return reply(who)
  if (patch === undefined || (workstream !== undefined && typeof workstream !== 'string')) return reply(fail('bad_request'))
  return reply(await flowPolicyOp(who.sender, { patch, ...(workstream ? { workstream } : {}) }, deps))
}
