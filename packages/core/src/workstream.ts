/**
 * workstream.ts — a named subject that outlives any session. Pure: ids and clocks are passed in.
 * The stored file is `server/sessions/workstream-store.ts`.
 */

export interface Workstream {
  id: string
  name: string
  subject: string
  repos: string[]
  instructions: string
  coordinatorSessionId?: string
  /** Set while the process that claimed the coordinator has not finished starting it. */
  coordinatorStartingPid?: number
  leaderSessionIds: string[]
  /** Kept verbatim: nothing here reads it. */
  policy: Record<string, unknown>
  createdAt: string
  updatedAt: string
  archivedAt?: string
}

export const WORKSTREAMS_VERSION = 1

export interface WorkstreamsDoc {
  /** Higher than `WORKSTREAMS_VERSION` means a newer build wrote it: read it, never write it. */
  version: number
  workstreams: Workstream[]
}

export type WorkstreamInput = Pick<Workstream, 'name'>
  & Partial<Pick<Workstream, 'subject' | 'repos' | 'instructions' | 'policy'>>

export type WorkstreamError = 'unknown_workstream' | 'ambiguous_workstream' | 'invalid_name' | 'coordinator_exists'

export type WorkstreamResult =
  | { ok: true; doc: WorkstreamsDoc; workstream: Workstream }
  | { ok: false; error: WorkstreamError }

export type WorkstreamMatch =
  | { ok: true; workstream: Workstream }
  | { ok: false; error: 'unknown_workstream' | 'ambiguous_workstream' }

export function emptyWorkstreamsDoc(): WorkstreamsDoc {
  return { version: WORKSTREAMS_VERSION, workstreams: [] }
}

const isObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v)

const isStrings = (v: unknown): boolean => Array.isArray(v) && v.every(x => typeof x === 'string')

function isWorkstream(v: unknown): v is Workstream {
  return isObject(v)
    && ['id', 'name', 'subject', 'instructions', 'createdAt', 'updatedAt'].every(k => typeof v[k] === 'string')
    && ['coordinatorSessionId', 'archivedAt'].every(k => v[k] === undefined || typeof v[k] === 'string')
    && isStrings(v.repos) && isStrings(v.leaderSessionIds) && isObject(v.policy)
}

/**
 * The document in `text`, unknown fields included, or `null` when it is unreadable. At this version
 * one malformed entry makes the whole document unreadable: dropping it would erase it on the next
 * write. A newer version is never unreadable for its shape, since it is never written back.
 */
export function parseWorkstreamsDoc(text: string): WorkstreamsDoc | null {
  let raw: unknown
  try { raw = JSON.parse(text) } catch { return null }
  if (!isObject(raw) || typeof raw.version !== 'number') return null
  const list = Array.isArray(raw.workstreams) ? raw.workstreams : null
  if (raw.version > WORKSTREAMS_VERSION) {
    return { ...raw, version: raw.version, workstreams: (list ?? []).filter(isWorkstream) }
  }
  if (raw.version !== WORKSTREAMS_VERSION || !list || !list.every(isWorkstream)) return null
  return { ...raw, version: raw.version, workstreams: list }
}

/** `ref` is an id, an exact name or a unique id prefix. An exact id wins; two matches are never guessed between. */
export function resolveWorkstream(doc: WorkstreamsDoc, ref: string): WorkstreamMatch {
  const exact = doc.workstreams.find(w => w.id === ref)
  if (exact) return { ok: true, workstream: exact }
  const matches = ref ? doc.workstreams.filter(w => w.name === ref || w.id.startsWith(ref)) : []
  const [first] = matches
  if (!first) return { ok: false, error: 'unknown_workstream' }
  if (matches.length > 1) return { ok: false, error: 'ambiguous_workstream' }
  return { ok: true, workstream: first }
}

export function createWorkstream(doc: WorkstreamsDoc, input: WorkstreamInput, id: string, now: string): WorkstreamResult {
  const name = input.name.trim()
  if (!name) return { ok: false, error: 'invalid_name' }
  const workstream: Workstream = {
    id,
    name,
    subject: input.subject ?? '',
    repos: input.repos ?? [],
    instructions: input.instructions ?? '',
    leaderSessionIds: [],
    policy: input.policy ?? {},
    createdAt: now,
    updatedAt: now,
  }
  return { ok: true, doc: { ...doc, workstreams: [...doc.workstreams, workstream] }, workstream }
}

function replace(doc: WorkstreamsDoc, ref: string, change: (w: Workstream) => Workstream): WorkstreamResult {
  const found = resolveWorkstream(doc, ref)
  if (!found.ok) return found
  const workstream = change(found.workstream)
  return { ok: true, doc: { ...doc, workstreams: doc.workstreams.map(w => (w === found.workstream ? workstream : w)) }, workstream }
}

export function editWorkstream(doc: WorkstreamsDoc, ref: string, patch: Partial<WorkstreamInput>, now: string): WorkstreamResult {
  const name = patch.name?.trim()
  if (name === '') return { ok: false, error: 'invalid_name' }
  return replace(doc, ref, w => ({
    ...w,
    name: name ?? w.name,
    subject: patch.subject ?? w.subject,
    repos: patch.repos ?? w.repos,
    instructions: patch.instructions ?? w.instructions,
    policy: patch.policy ?? w.policy,
    updatedAt: now,
  }))
}

export function archiveWorkstream(doc: WorkstreamsDoc, ref: string, now: string): WorkstreamResult {
  return replace(doc, ref, w => (w.archivedAt ? w : { ...w, archivedAt: now, updatedAt: now }))
}

export function restoreWorkstream(doc: WorkstreamsDoc, ref: string, now: string): WorkstreamResult {
  return replace(doc, ref, w => {
    if (!w.archivedAt) return w
    const { archivedAt: _, ...rest } = w
    return { ...rest, updatedAt: now }
  })
}

/** `sessionId` undefined clears the coordinator. Whether the current one may be replaced is the caller's call. */
export function setCoordinator(doc: WorkstreamsDoc, ref: string, sessionId: string | undefined, startingPid: number | undefined, now: string): WorkstreamResult {
  return replace(doc, ref, w => {
    const { coordinatorSessionId: _s, coordinatorStartingPid: _p, ...rest } = w
    return {
      ...rest,
      ...(sessionId ? { coordinatorSessionId: sessionId } : {}),
      ...(sessionId && startingPid !== undefined ? { coordinatorStartingPid: startingPid } : {}),
      updatedAt: now,
    }
  })
}

export function addLeader(doc: WorkstreamsDoc, ref: string, sessionId: string, now: string): WorkstreamResult {
  return replace(doc, ref, w => (w.leaderSessionIds.includes(sessionId)
    ? w
    : { ...w, leaderSessionIds: [...w.leaderSessionIds, sessionId], updatedAt: now }))
}

/** Every stored session id `isOld` matches becomes `newId`, coordinator or leader. The same document when none does. */
export function swapSession(doc: WorkstreamsDoc, isOld: (id: string) => boolean, newId: string, now: string): WorkstreamsDoc {
  const stale = (id: string): boolean => id !== newId && isOld(id)
  let changed = false
  const workstreams = doc.workstreams.map(w => {
    const coordinator = !!w.coordinatorSessionId && stale(w.coordinatorSessionId)
    const leader = w.leaderSessionIds.some(stale)
    if (!coordinator && !leader) return w
    changed = true
    const { coordinatorStartingPid, ...rest } = w
    return {
      ...rest,
      ...(coordinator ? { coordinatorSessionId: newId } : coordinatorStartingPid !== undefined ? { coordinatorStartingPid } : {}),
      leaderSessionIds: leader ? [...new Set(w.leaderSessionIds.map(id => (stale(id) ? newId : id)))] : w.leaderSessionIds,
      updatedAt: now,
    }
  })
  return changed ? { ...doc, workstreams } : doc
}

/** A session a workstream points at, under its current row. `ended` = it is not running. */
export interface WorkstreamMember { id: string; conversationId?: string; title?: string; ended: boolean }

/** A workstream as `/api/workstreams`, `agentop workstream` and the MCP answer it. */
export type WorkstreamView =
  & Omit<Workstream, 'coordinatorSessionId' | 'coordinatorStartingPid' | 'leaderSessionIds'>
  & { coordinator?: WorkstreamMember; leaders: WorkstreamMember[] }

export interface WorkstreamLiveSession { as: 'coordinator' | 'leader'; id: string; title?: string }

export type WorkstreamReply =
  | { ok: true; workstreams: WorkstreamView[] }
  | { ok: true; workstream: WorkstreamView }
  | { ok: false; code: string; message: string; sessions?: WorkstreamLiveSession[] }
