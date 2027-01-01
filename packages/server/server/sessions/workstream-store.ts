/**
 * workstream-store.ts — `workstreams.json`. The rules are `@agentistics/core`'s `workstream.ts`;
 * this is the lock, the durable write, what happens to bytes that cannot be read, and the sessions a
 * workstream points at, as the spawn doors read and write them. Every stored session id is read through
 * `currentLeaderId`, so a session that was reopened or handed off is found under its current row even
 * when nothing rewrote the record. See docs/workstreams.md.
 */
import { access, readFile } from 'node:fs/promises'
import { randomUUID } from 'node:crypto'
import { dirname, join, resolve } from 'node:path'
import {
  WORKSTREAMS_VERSION, addLeader, emptyWorkstreamsDoc, parseWorkstreamsDoc, resolveFlowPolicy, resolveWorkstream, setCoordinator, swapSession,
  type FlowSpecialists, type SessionRole, type Workstream, type WorkstreamError, type WorkstreamMember, type WorkstreamResult, type WorkstreamsDoc,
} from '@agentistics/core'
import { AGENTISTICS_DATA_DIR } from '../config'
import { hostWhich } from '../host-which'
import type { ContextInput } from './agentistics-context'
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
async function load<D>(spec: DocFile<D>): Promise<D | null> {
  let text: string
  try {
    text = await readFile(spec.file, 'utf-8')
  } catch (err) {
    // Any other I/O error says nothing about the bytes: throw, never move a file that may be good.
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return spec.empty()
    throw err
  }
  return spec.parse(text)
}

/** One versioned JSON document under these store rules (this file's, and `workstream-request-store.ts`'s). */
export interface DocFile<D> {
  file: string
  parse: (text: string) => D | null
  empty: () => D
  /** A stored version above this was written by a newer build: read it, never write it. */
  version: number
}

export type DocStoreError = 'busy' | 'read_only' | 'unreadable'

export async function readDocFile<D>(spec: DocFile<D>): Promise<{ doc: D; unreadable: boolean }> {
  const doc = await load(spec)
  return { doc: doc ?? spec.empty(), unreadable: doc === null }
}

/** Re-reads the file inside the lock, applies `change` and writes the document it answers with. */
export async function mutateDocFile<D extends { version: number }, R extends { ok: boolean; doc?: D }>(
  spec: DocFile<D>,
  change: (doc: D) => R | Promise<R>,
): Promise<(R | { ok: false; error: DocStoreError }) & { quarantined?: string }> {
  return withFileLock<(R | { ok: false; error: DocStoreError }) & { quarantined?: string }>(spec.file, async held => {
    if (held.contended) return { ok: false, error: 'busy' }
    let doc = await load(spec)
    let quarantined: string | undefined
    if (!doc) {
      quarantined = `${spec.file}.corrupt-${Date.now()}`
      try {
        await renameSynced(spec.file, quarantined)
      } catch (err) {
        console.error('[store] unreadable file at', spec.file, 'could not be moved aside, write refused:', String(err))
        return { ok: false, error: 'unreadable' }
      }
      console.error('[store] unreadable file moved aside, its bytes are at', quarantined)
      doc = spec.empty()
    }
    if (doc.version > spec.version) return { ok: false, error: 'read_only' }
    const result = await change(doc)
    if (result.ok && result.doc && result.doc !== doc) await durableWrite(spec.file, `${JSON.stringify(result.doc, null, 2)}\n`, 0o600)
    return { ...result, quarantined }
  })
}

const workstreamsFile = (dataDir: string): DocFile<WorkstreamsDoc> =>
  ({ file: join(dataDir, WORKSTREAMS_FILE), parse: parseWorkstreamsDoc, empty: emptyWorkstreamsDoc, version: WORKSTREAMS_VERSION })

/** Never writes: an unreadable file is reported here and set aside by the next mutation, under the lock. */
export async function readWorkstreams(dataDir = AGENTISTICS_DATA_DIR): Promise<{ doc: WorkstreamsDoc; unreadable: boolean }> {
  return readDocFile(workstreamsFile(dataDir))
}

export type WorkstreamMutation =
  & (WorkstreamResult | { ok: false; error: DocStoreError })
  /** Where an unreadable file was moved to by this call. */
  & { quarantined?: string }

type Change = WorkstreamResult | { ok: false; error: WorkstreamError }

export async function mutateWorkstreams(
  change: (doc: WorkstreamsDoc) => Change | Promise<Change>,
  dataDir = AGENTISTICS_DATA_DIR,
): Promise<WorkstreamMutation> {
  return mutateDocFile<WorkstreamsDoc, Change>(workstreamsFile(dataDir), change) as Promise<WorkstreamMutation>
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
  unknown_workstream: 'The workstream is gone or archived.',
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
    // Re-checked here: the gate read it before the lock, and an archive may have landed since.
    if (found.workstream.archivedAt) return { ok: false, error: 'unknown_workstream' }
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

/**
 * A session moved to a new row: the record follows it. Best effort and logged, never a reason to fail the
 * replacement; a missed write is still found by `currentLeaderId` when the record is read.
 */
export async function replaceSession(oldId: string, newId: string, dataDir?: string): Promise<void> {
  try {
    const rows = await readRegistry()
    // `oldId`, and any older id of the same chain whose own swap was missed.
    const isOld = (id: string): boolean => id === oldId || currentLeaderId(rows, id) === newId
    const swap = (doc: WorkstreamsDoc) => swapSession(doc, isOld, newId, new Date().toISOString())
    const { doc } = await readWorkstreams(dataDir)
    if (swap(doc) === doc) return // no workstream names it: no lock, no write
    const r = await mutateWorkstreams(latest => ({ ok: true, doc: swap(latest), workstream: latest.workstreams[0]! }), dataDir)
    if (!r.ok) console.error(`[workstreams] ${oldId} -> ${newId} not recorded: ${r.error}`)
  } catch (e) {
    console.error(`[workstreams] ${oldId} -> ${newId} not recorded: ${String(e)}`)
  }
}

/** PURE. The workstream `sessionId` is a leader of. */
export function ledBy(doc: WorkstreamsDoc, rows: readonly TeamRow[], sessionId: string): Workstream | undefined {
  const current = currentLeaderId(rows, sessionId)
  return doc.workstreams.find(w => w.leaderSessionIds.some(id => currentLeaderId(rows, id) === current))
}

/** Is `successorId` the recorded coordinator that `predecessorId` was replaced by? */
export async function replacesCoordinator(predecessorId: string, successorId: string, dataDir?: string): Promise<boolean> {
  const rows = await readRegistry()
  const { doc } = await readWorkstreams(dataDir)
  const mine = coordinatedBy(doc, rows, successorId)
  return !!mine && coordinatedBy(doc, rows, predecessorId)?.id === mine.id
}

/** PURE. The leaders of `w` under their current rows; one that ended stays listed, marked. */
export function workstreamLeaders(
  w: Pick<Workstream, 'leaderSessionIds'>,
  rows: readonly (TeamRow & { label?: string | undefined; task?: string | undefined })[],
  live: ReadonlySet<string> | undefined,
): WorkstreamMember[] {
  const out = new Map<string, WorkstreamMember>()
  for (const stored of w.leaderSessionIds) {
    const id = currentLeaderId(rows, stored)
    const row = rows.find(r => r.id === id)
    const title = row?.label || row?.task
    out.set(id, {
      id,
      ...(row?.conversationId ? { conversationId: row.conversationId } : {}),
      ...(title ? { title } : {}),
      ended: !row || !!row.endedAt || (!!live && !live.has(id)),
    })
  }
  return [...out.values()]
}

/**
 * Which specialists this workstream's leaders were asked for: the resolved flow policy, so the workstream's own
 * `specialists`, else the person's global one. Preferences that cannot be read leave its own.
 */
export async function askedSpecialists(w: Pick<Workstream, 'policy'>): Promise<FlowSpecialists> {
  const global = await import('../preferences').then(p => p.readPreferences()).then(p => p.flowPolicy, () => undefined)
  return resolveFlowPolicy(global, w.policy).policy.specialists
}

export const LOOPWRIGHT_WORKER_FILE = '.loopwright/loop/commands/worker.mjs'

/** Whether the checkout holding `cwd` (a linked worktree has its own) has Loopwright's worker mode. Only looks. */
export async function hasLoopwrightWorkers(cwd: string): Promise<boolean> {
  const there = (path: string) => access(path).then(() => true, () => false)
  for (let dir = resolve(cwd); ; dir = dirname(dir)) {
    if (await there(join(dir, '.git'))) return there(join(dir, LOOPWRIGHT_WORKER_FILE))
    if (dirname(dir) === dir) return false
  }
}

/**
 * What a starting coordinator or leader is told about its workstream: the one it is born into, else the
 * one the session it replaces was in. A record that cannot be read costs the lines, never the start.
 */
export async function workstreamBriefing(
  role: SessionRole | undefined,
  of: { workstream?: Workstream | undefined; predecessorId?: string | undefined; cwd: string },
  backend: Backend,
  dataDir?: string,
): Promise<Pick<ContextInput, 'workstream' | 'coordinator' | 'specialists'>> {
  if (role !== 'coordinator' && role !== 'leader') return {}
  try {
    const rows = await readRegistry()
    const { doc } = await readWorkstreams(dataDir)
    const find = role === 'coordinator' ? coordinatedBy : ledBy
    const w = of.workstream ?? (of.predecessorId ? find(doc, rows, of.predecessorId) : undefined)
    if (!w) return {}
    const wanted = role === 'leader' ? await askedSpecialists(w) : 'none'
    // `aipe` is looked for on this process's PATH, the one its panes get.
    const missing = wanted === 'aipe' && !hostWhich('aipe', { negativeTtlMs: 30_000 }) ? '`aipe` is not on PATH'
      : wanted === 'loopwright' && !await hasLoopwrightWorkers(of.cwd) ? `the repository of ${of.cwd} has no ${LOOPWRIGHT_WORKER_FILE}`
      : undefined
    if (missing) console.error(`specialists: unavailable (${missing})`)
    const specialists = wanted !== 'none' && !missing ? { specialists: wanted } : {}
    const live = await liveIdsOf(backend)
    if (role === 'coordinator') {
      const leaders = workstreamLeaders(w, rows, live).filter(l => !l.ended)
        .map(l => ({ id: l.conversationId ?? l.id, ...(l.title ? { title: l.title } : {}) }))
      return { workstream: { name: w.name, subject: w.subject, instructions: w.instructions, leaders } }
    }
    const current = w.coordinatorSessionId ? currentLeaderId(rows, w.coordinatorSessionId) : undefined
    const row = rows.find(r => r.id === current)
    if (!row || row.endedAt || (live && !live.has(row.id))) return specialists
    return { coordinator: { id: row.conversationId ?? row.id, workstream: w.name }, ...specialists }
  } catch (e) {
    console.error(`[workstreams] the briefing goes without its workstream: ${String(e)}`)
    return {}
  }
}
