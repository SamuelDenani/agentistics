/**
 * workstream-request-store.ts — `workstream-requests.json`: the words of the person that one session
 * relayed to another, after the server checked them. The store rules (lock, durable write, unreadable
 * bytes set aside, a newer version read-only, unknown fields kept) are `workstream-store.ts`'s.
 */
import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { AGENTISTICS_DATA_DIR } from '../config'
import { mutateDocFile, readDocFile, type DocFile, type DocStoreError } from './workstream-store'

export const WORKSTREAM_REQUESTS_FILE = 'workstream-requests.json'
export const WORKSTREAM_REQUESTS_VERSION = 1

export interface PersonRequest {
  id: string
  /** `ownerMessageRef` of the words, and what the hash was made of. */
  ref: string
  text: string
  at: string
  conversationId: string
  note?: string
  /** Who sent it (managed id), the seat it sent it from, and its workstream. */
  from: string
  /** `general` is the fixed Nay conversation, above the coordinators. */
  fromRole: 'general' | 'coordinator' | 'leader'
  workstreamId?: string
  to: string
  createdAt: string
  updatedAt: string
  /** `open` → `returned` (a final result exists) → `closed` (it reached the origin's seat). */
  state: 'open' | 'returned' | 'closed'
  result?: RequestResult
}

export interface RequestResult {
  id: string
  text: string
  from: string
  at: string
  /** The board and the flows already have it: a later retry must not record it again. */
  recorded?: boolean
  /** Every session it may have reached, written BEFORE anything is typed. */
  attempts: Array<{ session: string; conversationId?: string; briefed?: true }>
}

export interface PersonRequestsDoc {
  version: number
  requests: PersonRequest[]
}

export const newRequestId = (): string => `rq-${randomUUID().replace(/-/g, '').slice(0, 10)}`

const isRequest = (v: unknown): v is PersonRequest => {
  if (!v || typeof v !== 'object') return false
  const r = v as Record<string, unknown>
  return ['id', 'ref', 'text', 'at', 'conversationId', 'from', 'to', 'createdAt', 'updatedAt', 'state'].every(k => typeof r[k] === 'string')
}

/** `null` = unreadable. At this version one malformed entry is unreadable: dropping it would erase it on the next write. */
export function parseRequestsDoc(text: string): PersonRequestsDoc | null {
  let raw: unknown
  try { raw = JSON.parse(text) } catch { return null }
  const doc = raw as { version?: unknown; requests?: unknown } | null
  if (!doc || typeof doc !== 'object' || typeof doc.version !== 'number') return null
  const list = Array.isArray(doc.requests) ? doc.requests : null
  if (doc.version > WORKSTREAM_REQUESTS_VERSION) return { ...doc, version: doc.version, requests: (list ?? []).filter(isRequest) }
  if (doc.version !== WORKSTREAM_REQUESTS_VERSION || !list || !list.every(isRequest)) return null
  return { ...doc, version: doc.version, requests: list }
}

const file = (dataDir: string): DocFile<PersonRequestsDoc> => ({
  file: join(dataDir, WORKSTREAM_REQUESTS_FILE),
  parse: parseRequestsDoc,
  empty: () => ({ version: WORKSTREAM_REQUESTS_VERSION, requests: [] }),
  version: WORKSTREAM_REQUESTS_VERSION,
})

export const readPersonRequests = (dataDir = AGENTISTICS_DATA_DIR): Promise<{ doc: PersonRequestsDoc; unreadable: boolean }> =>
  readDocFile(file(dataDir))

/** `change` returns the new list. `false` = nothing was written (busy, unreadable, newer version). */
export async function writePersonRequests(
  change: (requests: readonly PersonRequest[]) => PersonRequest[],
  dataDir = AGENTISTICS_DATA_DIR,
): Promise<boolean> {
  try {
    const out = await mutateDocFile<PersonRequestsDoc, { ok: true; doc: PersonRequestsDoc } | { ok: false; error: DocStoreError }>(
      file(dataDir), doc => ({ ok: true, doc: { ...doc, requests: change(doc.requests) } }))
    if (!out.ok) console.error(`[workstream-requests] not written: ${out.error}`)
    return out.ok
  } catch (e) {
    console.error(`[workstream-requests] not written: ${String(e)}`)
    return false
  }
}
