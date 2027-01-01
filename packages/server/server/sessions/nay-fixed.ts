/**
 * nay-fixed.ts — the ONE Nay conversation that is always the same one (`/nay`).
 *
 * `nay-fixed.json` records it by session id, not by directory: several sessions share Nay's folder and
 * the `own-agent` responder runs in another. The id is read through `currentLeaderId`, so a reopened or
 * handed-off session is still the same conversation. Same file rules as `workstreams.json`.
 * It is also a seat: the one above the coordinators, that relays the person's requests to them.
 * See docs/nay.md.
 */
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { AGENTISTICS_DATA_DIR } from '../config'
import { durableWrite, renameSynced } from '../durable-file'
import { withFileLock } from './file-lock'
import { readRegistry } from './registry'
import { withResumeLock } from './resume-lock'
import { currentLeaderId, type TeamRow } from './team-links'
import { readPersonRequests } from './workstream-request-store'
import { readWorkstreams } from './workstream-store'

export const NAY_FIXED_FILE = 'nay-fixed.json'
const VERSION = 1

interface NayFixedDoc {
  version: number
  sessionId?: string
  /** Finds the conversation again once its registry row is gone. */
  conversationId?: string
}

/** `null` = the file is there and cannot be parsed. A missing file is an empty record. */
async function load(file: string): Promise<NayFixedDoc | null> {
  let text: string
  try {
    text = await readFile(file, 'utf-8')
  } catch (err) {
    // Any other I/O error says nothing about the bytes: throw, never move a file that may be good.
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return { version: VERSION }
    throw err
  }
  try {
    const d = JSON.parse(text) as Partial<NayFixedDoc> | null
    const str = (v: unknown) => v === undefined || (typeof v === 'string' && v !== '')
    return d && typeof d.version === 'number' && str(d.sessionId) && str(d.conversationId) ? d as NayFixedDoc : null
  } catch { return null }
}

export function resolveFixed<R extends TeamRow>(rows: readonly R[], sessionId: string, conversationId?: string): { id: string; conversationId?: string; row?: R } {
  const current = currentLeaderId(rows, sessionId)
  let row = rows.find(r => r.id === current)
  const conv = row?.conversationId ?? conversationId
  // A reopen that recorded no `supersedes` (from the store's closed row) is still the same conversation.
  if ((!row || row.endedAt) && conv) row = rows.find(r => !r.endedAt && r.conversationId === conv) ?? row
  return { id: row?.id ?? current, ...(conv ? { conversationId: conv } : {}), ...(row ? { row } : {}) }
}

/** The record, when this build can read it. Never writes. */
const seatDoc = async (dataDir: string): Promise<(NayFixedDoc & { sessionId: string }) | undefined> => {
  const doc = await load(join(dataDir, NAY_FIXED_FILE)).catch(() => null)
  return doc?.sessionId && doc.version <= VERSION ? { ...doc, sessionId: doc.sessionId } : undefined
}

/** The session holding the fixed conversation's seat now. Being in Nay's folder grants nothing. */
export async function fixedSeat(rows: readonly TeamRow[], dataDir = AGENTISTICS_DATA_DIR): Promise<string | undefined> {
  const doc = await seatDoc(dataDir)
  return doc && resolveFixed(rows, doc.sessionId, doc.conversationId).id
}

/** Does a session about to start take the seat over: a hand-off, reopen or account switch of its holder. */
export async function takesFixedSeat(
  rows: readonly TeamRow[],
  of: { predecessorId?: string | undefined; resumeId?: string | undefined },
  dataDir = AGENTISTICS_DATA_DIR,
): Promise<boolean> {
  const doc = await seatDoc(dataDir)
  if (!doc) return false
  if (of.resumeId && of.resumeId === doc.conversationId) return true
  return !!of.predecessorId && currentLeaderId(rows, of.predecessorId) === resolveFixed(rows, doc.sessionId, doc.conversationId).id
}

/** A request of the fixed conversation that is not closed yet, as `/nay` lists it. */
export interface NayRequest { id: string; workstream?: string; state: 'open' | 'returned'; at: string; text: string }

/** What is stored, as stored: a file that cannot be read is said, never shown as an empty list. */
async function fixedRequests(dataDir: string): Promise<Pick<NayFixedReply, 'requests' | 'requestsUnreadable'>> {
  const stored = await readPersonRequests(dataDir)
  if (stored.unreadable) return { requestsUnreadable: true }
  const mine = stored.doc.requests.filter(r => r.fromRole === 'general' && (r.state === 'open' || r.state === 'returned'))
  if (!mine.length) return {}
  const names = await readWorkstreams(dataDir).then(r => new Map(r.doc.workstreams.map(w => [w.id, w.name])), () => new Map<string, string>())
  return {
    requests: mine.map(r => {
      const workstream = r.workstreamId ? names.get(r.workstreamId) : undefined
      return { id: r.id, ...(workstream ? { workstream } : {}), state: r.state as NayRequest['state'], at: r.createdAt, text: r.text }
    }),
  }
}

export type NayFixedError = 'busy' | 'read_only' | 'unreadable'

export interface NayFixedReply {
  ok: boolean
  message?: string
  id?: string
  conversationId?: string
  error?: NayFixedError
  /** The spawn's own refusal code, passed through for the route's status. */
  code?: string
  harness?: string
  requests?: NayRequest[]
  requestsUnreadable?: true
}

const MESSAGES: Record<NayFixedError, { pt: string; en: string }> = {
  busy: { pt: 'A conversa fixa está sendo aberta em outro processo; tente de novo.', en: 'The fixed conversation is being opened by another process; try again.' },
  read_only: { pt: 'O arquivo da conversa fixa foi escrito por um agentistics mais novo; atualize este.', en: 'The fixed conversation file was written by a newer agentistics; update this one.' },
  unreadable: { pt: 'O arquivo da conversa fixa não pode ser lido.', en: 'The fixed conversation file cannot be read.' },
}

const fail = (error: NayFixedError, lang: 'pt' | 'en'): NayFixedReply => ({ ok: false, error, message: MESSAGES[error][lang] })

export interface NayFixedDeps {
  dataDir?: string
  rows: () => Promise<readonly TeamRow[]>
  /** `undefined` = the backend cannot list, which proves nothing dead. */
  live: () => Promise<ReadonlySet<string> | undefined>
  /** The fleet, freshly polled: what can be reopened. */
  fleet: () => Promise<readonly { id: string; conversationId?: string | undefined; resume?: unknown }[]>
  reopen: (rowId: string) => Promise<NayFixedReply>
  /** `startNaySession`, never queued: a start that did not happen records nothing. */
  start: () => Promise<NayFixedReply>
  end: (id: string) => Promise<NayFixedReply>
  /** Files an ended conversation under "Nay › Inativas": the fleet read only does that for Nay's own folder. */
  fileEnded: (key: string) => Promise<void>
}

/** Never writes: an unreadable file is set aside by the next open, under the lock. */
export async function readNayFixed(lang: 'pt' | 'en', deps: Pick<NayFixedDeps, 'dataDir' | 'rows'>): Promise<NayFixedReply> {
  const doc = await load(join(deps.dataDir ?? AGENTISTICS_DATA_DIR, NAY_FIXED_FILE))
  if (!doc) return fail('unreadable', lang)
  if (doc.version > VERSION) return fail('read_only', lang)
  if (!doc.sessionId) return { ok: true }
  const { id, conversationId } = resolveFixed(await deps.rows(), doc.sessionId, doc.conversationId)
  return { ok: true, id, ...(conversationId ? { conversationId } : {}), ...await fixedRequests(deps.dataDir ?? AGENTISTICS_DATA_DIR) }
}

/** An open in this process records its own result, and holds the lock `replaceFixedSession` would wait on. */
let opening = false

/**
 * Open the fixed conversation: the live session, else the ended one reopened, else a new one.
 * `fresh` ends the current one first; `current` is the session the person confirmed that about.
 */
export function openNayFixed(
  lang: 'pt' | 'en',
  req: { fresh?: boolean; current?: string },
  deps: NayFixedDeps,
): Promise<NayFixedReply> {
  const file = join(deps.dataDir ?? AGENTISTICS_DATA_DIR, NAY_FIXED_FILE)
  // The chain orders calls in this process (a file lock gives up after seconds, a start takes longer).
  return withResumeLock(`nay-fixed:${file}`, () => withFileLock<NayFixedReply>(file, async held => {
    if (held.contended) return fail('busy', lang)
    let doc = await load(file)
    if (!doc) {
      const aside = `${file}.corrupt-${Date.now()}`
      try { await renameSynced(file, aside) } catch (err) {
        console.error('[nay-fixed] unreadable file at', file, 'could not be moved aside, write refused:', String(err))
        return fail('unreadable', lang)
      }
      console.error('[nay-fixed] unreadable file moved aside, its bytes are at', aside)
      doc = { version: VERSION }
    }
    if (doc.version > VERSION) return fail('read_only', lang)
    opening = true
    try {
      const record = async (id: string): Promise<NayFixedReply> => {
        const conversationId = (await deps.rows()).find(r => r.id === id)?.conversationId
        const next: NayFixedDoc = { version: VERSION, sessionId: id, ...(conversationId ? { conversationId } : {}) }
        await durableWrite(file, `${JSON.stringify(next, null, 2)}\n`, 0o600)
        return { ok: true, id, ...(conversationId ? { conversationId } : {}) }
      }
      const found = doc.sessionId ? resolveFixed(await deps.rows(), doc.sessionId, doc.conversationId) : undefined
      const live = await deps.live()
      const isLive = !!found?.row && !found.row.endedAt && (!live || live.has(found.row.id))

      if (req.fresh) {
        // Somebody already started over: that one is the conversation now.
        if (found && req.current !== undefined && req.current !== found.id) return record(found.id)
        if (isLive) {
          const ended = await deps.end(found.id)
          if (!ended.ok) return ended
        }
        if (found?.row) {
          await deps.fileEnded(found.conversationId ?? found.id)
            .catch(err => console.warn('[nay-fixed] could not file the ended conversation:', String(err)))
        }
      } else if (found) {
        if (isLive) return record(found.id)
        const row = (await deps.fleet()).find(r => r.id === found.id || (!!found.conversationId && r.conversationId === found.conversationId))
        if (row?.resume) {
          const out = await deps.reopen(row.id)
          return out.ok ? record(out.id ?? row.id) : out
        }
      }
      const out = await deps.start()
      return out.ok && out.id ? { ...out, ...await record(out.id) } : out
    } finally {
      opening = false
    }
  }))
}

/**
 * A session moved to a new row (reopen, hand-off): the record follows it. Best effort; a missed write is
 * still found by `currentLeaderId` when the record is read.
 */
export async function replaceFixedSession(oldId: string, newId: string, deps: { dataDir?: string; rows?: NayFixedDeps['rows'] } = {}): Promise<void> {
  if (opening) return
  try {
    const file = join(deps.dataDir ?? AGENTISTICS_DATA_DIR, NAY_FIXED_FILE)
    const rows = await (deps.rows ?? readRegistry)()
    const names = (d: NayFixedDoc | null): d is NayFixedDoc =>
      !!d && d.version === VERSION && !!d.sessionId && d.sessionId !== newId
      && (d.sessionId === oldId || currentLeaderId(rows, d.sessionId) === newId)
    if (!names(await load(file))) return // not the fixed conversation: no lock, no write
    await withFileLock(file, async held => {
      const doc = held.contended ? null : await load(file)
      if (!names(doc)) return
      const conversationId = rows.find(r => r.id === newId)?.conversationId
      await durableWrite(file, `${JSON.stringify({ version: VERSION, sessionId: newId, ...(conversationId ? { conversationId } : {}) }, null, 2)}\n`, 0o600)
    })
  } catch (e) {
    console.error(`[nay-fixed] ${oldId} -> ${newId} not recorded: ${String(e)}`)
  }
}

/** The real doors. `start` is the route's, which holds the request's persona, caller and language. */
export async function defaultNayFixedDeps(
  lang: 'pt' | 'en',
  access: { localShell?: boolean; callerVerified?: boolean },
  start: NayFixedDeps['start'],
): Promise<NayFixedDeps> {
  const [{ liveIdsOf }, { resolveBackend }, fleet, { fileNayEnded }] = await Promise.all([
    import('./spawn-filing-io'), import('./index'), import('./fleet-web'), import('./nay-web'),
  ])
  return {
    rows: readRegistry,
    live: async () => liveIdsOf(await resolveBackend()),
    fleet: async () => {
      await (await fleet.fleetSessionHub()).refresh()
      const host = await fleet.hostForFleet(lang)
      return (await host.sessions?.())?.sessions ?? []
    },
    reopen: id => fleet.runFleetAction(lang, { id, action: 'resume', ...(access.callerVerified ? { callerVerified: true } : {}) }, 'final', { localShell: access.localShell }),
    end: id => fleet.runFleetAction(lang, { id, action: 'kill' }, 'final', { localShell: access.localShell }),
    start,
    fileEnded: fileNayEnded,
  }
}
