/**
 * workstream-store.ts — `workstreams.json`. The rules are `@agentistics/core`'s `workstream.ts`;
 * this is the lock, the durable write, what happens to bytes that cannot be read, and the sessions a
 * workstream points at, as the spawn doors read and write them. Every stored session id is read through
 * `currentLeaderId`, so a session that was reopened or handed off is found under its current row even
 * when nothing rewrote the record. See docs/workstreams.md.
 */
import { readFile } from 'node:fs/promises'
import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import {
  WORKSTREAMS_VERSION, addLeader, emptyWorkstreamsDoc, parseWorkstreamsDoc, resolveWorkstream, setCoordinator,
  type Workstream, type WorkstreamError, type WorkstreamResult, type WorkstreamsDoc,
} from '@agentistics/core'
import { AGENTISTICS_DATA_DIR } from '../config'
import { durableWrite, renameSynced } from '../durable-file'
import { pidAlive, withFileLock } from './file-lock'
import { readRegistry } from './registry'
import { liveIdsOf } from './spawn-filing-io'
import { currentLeaderId, type TeamRow } from './team-links'

export const WORKSTREAMS_FILE = 'workstreams.json'

export function newWorkstreamId(): string {
  return `w-${randomUUID().replace(/-/g, '').slice(0, 10)}` // the shape of `newTaskId()`
}

/** `null` = the file is there and cannot be parsed. A missing file is an empty document. */
async function load(file: string): Promise<WorkstreamsDoc | null> {
  let text: string
  try {
    text = await readFile(file, 'utf-8')
  } catch (err) {
    // Any other I/O error says nothing about the bytes: throw, never move a file that may be good.
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return emptyWorkstreamsDoc()
    throw err
  }
  return parseWorkstreamsDoc(text)
}

/** Never writes: an unreadable file is reported here and set aside by the next mutation, under the lock. */
export async function readWorkstreams(dataDir = AGENTISTICS_DATA_DIR): Promise<{ doc: WorkstreamsDoc; unreadable: boolean }> {
  const doc = await load(join(dataDir, WORKSTREAMS_FILE))
  return { doc: doc ?? emptyWorkstreamsDoc(), unreadable: doc === null }
}

export type WorkstreamMutation =
  & (WorkstreamResult | { ok: false; error: 'busy' | 'read_only' | 'unreadable' })
  /** Where an unreadable file was moved to by this call. */
  & { quarantined?: string }

type Change = WorkstreamResult | { ok: false; error: WorkstreamError }

/** Re-reads the file inside the lock, applies `change` and writes the document it answers with. */
export async function mutateWorkstreams(
  change: (doc: WorkstreamsDoc) => Change | Promise<Change>,
  dataDir = AGENTISTICS_DATA_DIR,
): Promise<WorkstreamMutation> {
  const file = join(dataDir, WORKSTREAMS_FILE)
  return withFileLock<WorkstreamMutation>(file, async held => {
    if (held.contended) return { ok: false, error: 'busy' }
    let doc = await load(file)
    let quarantined: string | undefined
    if (!doc) {
      quarantined = `${file}.corrupt-${Date.now()}`
      try {
        await renameSynced(file, quarantined)
      } catch (err) {
        console.error('[workstreams] unreadable file at', file, 'could not be moved aside, write refused:', String(err))
        return { ok: false, error: 'unreadable' }
      }
      console.error('[workstreams] unreadable file moved aside, its bytes are at', quarantined)
      doc = emptyWorkstreamsDoc()
    }
    if (doc.version > WORKSTREAMS_VERSION) return { ok: false, error: 'read_only' }
    const result = await change(doc)
    if (result.ok && result.doc !== doc) await durableWrite(file, `${JSON.stringify(result.doc, null, 2)}\n`, 0o600)
    return { ...result, quarantined }
  })
}

type Backend = Parameters<typeof liveIdsOf>[0]

/**
 * PURE. Has the workstream a coordinator? A claim whose process is still starting it counts; one whose
 * process died without a session does not, so a crashed start never blocks the workstream.
 * shortcut: a crashed start whose pid was recycled holds until that process ends; add a claim time if it ever bites.
 */
export function coordinatorHeld(
  w: Pick<Workstream, 'coordinatorSessionId' | 'coordinatorStartingPid'>,
  rows: readonly TeamRow[],
  live: ReadonlySet<string> | undefined,
  alive: (pid: number) => boolean = pidAlive,
): boolean {
  if (!w.coordinatorSessionId) return false
  if (w.coordinatorStartingPid !== undefined && alive(w.coordinatorStartingPid)) return true
  const current = currentLeaderId(rows, w.coordinatorSessionId)
  const row = rows.find(r => r.id === current)
  if (!row || row.endedAt) return false
  // A backend that cannot list proves nothing dead.
  return live ? live.has(current) : true
}

export async function workstreamHasCoordinator(w: Workstream, backend: Backend): Promise<boolean> {
  return coordinatorHeld(w, await readRegistry(), await liveIdsOf(backend))
}

/** PURE. The workstream `sessionId` coordinates. */
export function coordinatedBy(doc: WorkstreamsDoc, rows: readonly TeamRow[], sessionId: string): Workstream | undefined {
  const current = currentLeaderId(rows, sessionId)
  return doc.workstreams.find(w => w.coordinatorSessionId && currentLeaderId(rows, w.coordinatorSessionId) === current)
}

/** The workstream of a spawn: the one `--workstream` names, else the one of the coordinator that asks. */
export async function spawnWorkstream(
  ref: string | undefined,
  coordinatorId: string | undefined,
  dataDir?: string,
): Promise<{ ok: true; workstream?: Workstream } | { ok: false; reason: string }> {
  if (!ref && !coordinatorId) return { ok: true }
  const read = await readWorkstreams(dataDir).catch(() => undefined)
  if (ref) {
    if (!read || read.unreadable) return { ok: false, reason: 'The workstreams file cannot be read. Nothing was started.' }
    const found = resolveWorkstream(read.doc, ref)
    if (found.ok) return { ok: true, workstream: found.workstream }
    const what = found.error === 'ambiguous_workstream' ? 'More than one workstream matches' : 'No workstream matches'
    return { ok: false, reason: `${what} "${ref}". Nothing was started.` }
  }
  const workstream = read && coordinatedBy(read.doc, await readRegistry().catch(() => []), coordinatorId!)
  return { ok: true, ...(workstream ? { workstream } : {}) }
}

export type CoordinatorClaim =
  | { ok: true; release: () => Promise<void>; settle: () => Promise<void> }
  | { ok: false; reason: string }

const CLAIM_REFUSALS: Record<string, string> = {
  coordinator_exists: 'This workstream already has a live coordinator: end it first, or name another workstream.',
  busy: 'The workstreams file is busy; try again.',
  read_only: 'The workstreams file was written by a newer agentistics; update this one.',
  unreadable: 'The workstreams file cannot be read.',
  unknown_workstream: 'The workstream is gone.',
}

/**
 * Records `sessionId` as the workstream's coordinator, checked and written inside the store's lock.
 * `release` gives the previous value back (the session never came up); `settle` says it is running.
 */
export async function claimCoordinator(
  workstreamId: string,
  sessionId: string,
  backend: Backend,
  dataDir?: string,
): Promise<CoordinatorClaim> {
  let previous: string | undefined
  const claimed = await mutateWorkstreams(async doc => {
    const found = resolveWorkstream(doc, workstreamId)
    if (!found.ok) return found
    if (coordinatorHeld(found.workstream, await readRegistry(), await liveIdsOf(backend))) return { ok: false, error: 'coordinator_exists' }
    previous = found.workstream.coordinatorSessionId
    return setCoordinator(doc, workstreamId, sessionId, process.pid, new Date().toISOString())
  }, dataDir)
  if (!claimed.ok) return { ok: false, reason: `${CLAIM_REFUSALS[claimed.error] ?? claimed.error} Nothing was started.` }

  const write = async (id: string | undefined): Promise<void> => {
    const r = await mutateWorkstreams(doc => {
      const found = resolveWorkstream(doc, workstreamId)
      // Somebody else's claim by now: not ours to touch.
      if (!found.ok || found.workstream.coordinatorSessionId !== sessionId) return found.ok ? { ok: true, doc, workstream: found.workstream } : found
      return setCoordinator(doc, workstreamId, id, undefined, new Date().toISOString())
    }, dataDir).catch((e: unknown) => ({ ok: false as const, error: String(e) }))
    if (!r.ok) console.error(`[workstreams] could not update the coordinator of ${workstreamId}: ${r.error}`)
  }
  return { ok: true, release: () => write(previous), settle: () => write(sessionId) }
}

/** Lists a leader in its workstream. Best effort: the session already runs. */
export async function recordLeader(workstreamId: string, sessionId: string, dataDir?: string): Promise<void> {
  const r = await mutateWorkstreams(doc => addLeader(doc, workstreamId, sessionId, new Date().toISOString()), dataDir)
    .catch((e: unknown) => ({ ok: false as const, error: String(e) }))
  if (!r.ok) console.error(`[workstreams] leader ${sessionId} could not be listed in ${workstreamId}: ${r.error}`)
}
