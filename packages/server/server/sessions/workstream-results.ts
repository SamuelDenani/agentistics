/**
 * workstream-results.ts — the final handback that answers a relayed request goes back to the request's
 * origin: one level, to whoever holds that seat now, and once. Every attempt is written down before
 * anything is typed, and before a retry the result id is looked for where it may already be. In doubt
 * nothing is sent again. See docs/workstreams.md.
 */
import { randomUUID } from 'node:crypto'
import { isLiveState, type SessionRole } from '@agentistics/core'
import { AGENTISTICS_DATA_DIR } from '../config'
import { CONTEXT_CLOSE } from './agentistics-context'
import { fixedSeat } from './nay-fixed'
import { readRegistry } from './registry'
import type { FleetRowForGroups } from './session-groups-web'
import { liveIdsOf } from './spawn-filing-io'
import { currentLeaderId } from './team-links'
import { sameSeat, type RequestDeps, type RequestRow } from './workstream-requests'
import { readPersonRequests, writePersonRequests, type PersonRequest, type RequestResult } from './workstream-request-store'
import { readWorkstreams } from './workstream-store'

export type ReturnRefusal =
  | 'unknown_request' | 'not_request_target' | 'not_the_origin' | 'already_returned'
  | 'delivery_in_progress' | 'delivery_unverified' | 'requests_unavailable'

export const RETURN_MESSAGES: Record<ReturnRefusal, string> = {
  unknown_request: 'No request has that requestId.',
  not_request_target: 'Only the session the request was delivered to, or its successor, returns its result.',
  not_the_origin: 'A result goes back one level, to the session that sent the request (or its successor). Nothing was delivered.',
  already_returned: 'The result of this request was already delivered. Nothing was sent again.',
  delivery_in_progress: 'This result is being delivered right now. Nothing was sent again.',
  delivery_unverified: 'An earlier attempt may have reached the target and that cannot be checked right now, so it was NOT sent again. Look at the target, or try again once it is idle.',
  requests_unavailable: 'The requests file cannot be read or written. Nothing was delivered.',
}

export const resultKind = (resultId: string): string => `handback · result ${resultId}`

export interface ReturnPlan {
  requestId: string
  resultId: string
  text: string
  /** The origin's seat now. */
  destination: string
  /** `type` it, it was `found` there already, or `keep` it for the next session in that seat. */
  send: 'type' | 'found' | 'keep'
  recorded: boolean
}

type Fleet = readonly FleetRowForGroups[]

const rowOf = (fleet: Fleet, rows: readonly RequestRow[], id: string): FleetRowForGroups | undefined => {
  const current = currentLeaderId(rows, id)
  return fleet.find(r => r.id === current)
}

const isUp = (fleet: Fleet, rows: readonly RequestRow[], id: string): boolean => {
  const row = rowOf(fleet, rows, id)
  return !!row && isLiveState(row.state) && !rows.find(r => r.id === row.id)?.endedAt
}

/** Is the result in a conversation it may have been typed into? Anything unreadable is `unknown`. */
async function lookFor(result: RequestResult, rows: readonly RequestRow[], fleet: Fleet, deps: RequestDeps): Promise<'found' | 'absent' | 'unknown'> {
  let doubt = false
  let busy = false
  for (const attempt of result.attempts) {
    const row = rows.find(r => r.id === attempt.session)
    const conversationId = attempt.conversationId ?? row?.conversationId
    // A briefing is system context, not a turn: a transcript can neither confirm nor deny it.
    if (attempt.briefed || !row || !conversationId) { doubt = true; continue }
    const read = await deps.read({ ...row, conversationId })
    if ('unavailable' in read) { doubt = true; continue }
    if (read.turns.some(t => t.role === 'user' && t.text.includes(`· result ${result.id}]`))) return 'found'
    // The window may have been cut after the message.
    const oldest = read.turns.find(t => t.at)?.at
    if (read.older && (!oldest || oldest > result.at)) doubt = true
    // A working session holds a queued message outside its transcript.
    const live = rowOf(fleet, rows, attempt.session)
    if (live && isLiveState(live.state) && live.state !== 'waiting' && live.state !== 'idle') busy = true
  }
  return doubt || busy ? 'unknown' : 'absent'
}

/**
 * Who may answer `requestId`, to whom, and whether it still has to be typed. `intermediate` checks the
 * same rights and moves nothing. Writes the attempt before answering `type`.
 */
export async function prepareReturn(
  a: { senderId: string; requestId: string; to: string; body: string; intermediate: boolean },
  fleet: Fleet, deps: RequestDeps,
): Promise<{ ok: true; plan?: ReturnPlan } | { ok: false; code: ReturnRefusal }> {
  const no = (code: ReturnRefusal) => ({ ok: false as const, code })
  const dataDir = deps.dataDir ?? AGENTISTICS_DATA_DIR
  const stored = await readPersonRequests(dataDir)
  if (stored.unreadable) return no('requests_unavailable')
  const request = stored.doc.requests.find(r => r.id === a.requestId)
  if (!request) return no('unknown_request')
  const rows = await deps.registry()
  if (!sameSeat(rows, request.to, a.senderId)) return no('not_request_target')

  const coordinator = request.fromRole === 'coordinator' && request.workstreamId
    ? (await readWorkstreams(dataDir)).doc.workstreams.find(w => w.id === request.workstreamId)?.coordinatorSessionId
    : undefined
  // The fixed Nay conversation is a seat too: starting it over changes the session without a hand-off.
  const general = request.fromRole === 'general' ? await fixedSeat(rows, dataDir) : undefined
  const origins = [request.from, ...[coordinator, general].flatMap(id => id ? [id] : [])].map(id => currentLeaderId(rows, id))
  // `to` must name the origin's seat: any of its ids, or what the fleet resolves to one of them.
  const asked = fleet.find(r => r.id === a.to || r.conversationId === a.to || r.title === a.to)?.id
    ?? rows.find(r => r.conversationId === a.to)?.id ?? a.to
  if (!origins.includes(currentLeaderId(rows, asked))) return no('not_the_origin')
  if (a.intermediate) return { ok: true }
  if (request.state === 'closed') return no('already_returned')
  // Without the fleet nothing says who is up: keeping or sending would both be a guess.
  if (!fleet.length) return no('delivery_unverified')

  const at = new Date(deps.now()).toISOString()
  const before = request.result
  const result: RequestResult = before ?? { id: `rs-${randomUUID().replace(/-/g, '').slice(0, 10)}`, text: a.body, from: a.senderId, at, attempts: [] }
  // A general result goes to whoever holds the seat, never to a session that no longer does.
  const holders = request.fromRole !== 'general' ? origins : general ? [general] : []
  const destination = holders.find(id => isUp(fleet, rows, id))
  const found = result.attempts.length ? await lookFor(result, rows, fleet, deps) : 'absent'
  if (found === 'unknown') return no('delivery_unverified')

  const send = found === 'found' ? 'found' : destination ? 'type' : 'keep'
  const conversationId = destination ? rows.find(r => r.id === destination)?.conversationId : undefined
  // Verified absent everywhere and nowhere to type: the next session in the seat may be briefed.
  const attempts = send === 'type' ? [...result.attempts, { session: destination!, ...(conversationId ? { conversationId } : {}) }]
    : send === 'keep' ? [] : result.attempts

  let claimed = false
  const written = await writePersonRequests(list => list.map((r) => {
    // Compare and set: another process may have moved it since it was read.
    if (r.id !== request.id || r.state !== request.state || (r.result?.attempts.length ?? 0) !== (before?.attempts.length ?? 0)) return r
    claimed = true
    return { ...r, state: 'returned', updatedAt: at, result: { ...result, attempts } }
  }), dataDir)
  if (!written) return no('requests_unavailable')
  if (!claimed) return no('delivery_in_progress')
  return {
    ok: true,
    plan: {
      requestId: request.id, resultId: result.id,
      text: `Result of request ${request.id} (reference ${request.ref}).\n${result.text}`,
      destination: destination ?? general ?? currentLeaderId(rows, request.from),
      send, recorded: !!result.recorded,
    },
  }
}

const patchRequest = (id: string, patch: (r: PersonRequest) => PersonRequest, dataDir?: string): Promise<boolean> =>
  writePersonRequests(list => list.map(r => r.id === id ? patch(r) : r), dataDir)

/** What became of the typing. `failed` = certainly never arrived, so the request is as it was before. */
export const settleReturn = (requestId: string, outcome: 'delivered' | 'failed', dataDir?: string): Promise<boolean> =>
  patchRequest(requestId, r => {
    if (outcome === 'delivered') return { ...r, state: 'closed' }
    const attempts = r.result?.attempts.slice(0, -1) ?? []
    if (r.result && (attempts.length || r.result.recorded)) return { ...r, result: { ...r.result, attempts } }
    const { result: _dropped, ...rest } = r
    return { ...rest, state: 'open' }
  }, dataDir)

export const markResultRecorded = (requestId: string, dataDir?: string): Promise<boolean> =>
  patchRequest(requestId, r => r.result ? { ...r, result: { ...r.result, recorded: true } } : r, dataDir)

/** A briefing goes through the launch command line, which is not unlimited. */
const BRIEFED_RESULTS = 3
const BRIEFED_CHARS = 4000

export interface KeptResults {
  section?: string
  /** After the launch: `true` = the context went with it. The first call wins. */
  settle: (delivered: boolean) => Promise<void>
}

/**
 * The results no session received that belong to the seat a new session takes: its predecessor's, the
 * coordinator seat of its workstream when the coordinator that asked is gone, or the fixed Nay
 * conversation (`general`). Claimed under the store's lock, so nothing else delivers them meanwhile.
 */
export async function claimKeptResults(
  of: { sessionId: string; predecessorId?: string | undefined; coordinatorOf?: string | undefined; general?: boolean | undefined; live?: ReadonlySet<string> | undefined },
  rows: readonly RequestRow[], dataDir = AGENTISTICS_DATA_DIR,
): Promise<KeptResults> {
  const none: KeptResults = { settle: async () => {} }
  if (!of.predecessorId && !of.coordinatorOf && !of.general) return none
  const gone = (id: string): boolean => {
    const current = currentLeaderId(rows, id)
    const row = rows.find(r => r.id === current)
    return current !== of.sessionId && (!row || !!row.endedAt || (!!of.live && !of.live.has(current)))
  }
  const mine = (r: PersonRequest): boolean =>
    r.state === 'returned' && !!r.result && r.result.attempts.length === 0
    && (r.fromRole === 'general' ? !!of.general
      : (!!of.predecessorId && sameSeat(rows, of.predecessorId, r.from))
        || (r.fromRole === 'coordinator' && !!of.coordinatorOf && r.workstreamId === of.coordinatorOf && gone(r.from)))
  try {
    if (!(await readPersonRequests(dataDir)).doc.requests.some(mine)) return none
    let claimed: PersonRequest[] = []
    const written = await writePersonRequests(list => {
      claimed = list.filter(mine).slice(0, BRIEFED_RESULTS)
      return list.map(r => claimed.includes(r) ? { ...r, result: { ...r.result!, attempts: [{ session: of.sessionId, briefed: true as const }] } } : r)
    }, dataDir)
    if (!written || !claimed.length) return none
    const ids = new Set(claimed.map(r => r.id))
    let settled = false
    return {
      section: ['Results that came back while no session held this seat. You receive each one once, here:', ...claimed.map(briefedResult)].join('\n'),
      settle: async (delivered) => {
        if (settled) return
        settled = true
        await writePersonRequests(list => list.map(r => {
          if (!ids.has(r.id) || !r.result) return r
          return delivered ? { ...r, state: 'closed' } : { ...r, result: { ...r.result, attempts: [] } }
        }), dataDir)
      },
    }
  } catch (e) {
    console.error(`[workstream-results] the briefing goes without kept results: ${String(e)}`)
    return none
  }
}

/** `claimKeptResults` over the real registry and backend, for the two places that start a session. */
export async function keptResultsFor(
  of: { sessionId: string; predecessorId?: string | undefined; coordinatorOf?: string | undefined; general?: boolean | undefined },
  backend: Parameters<typeof liveIdsOf>[0],
): Promise<KeptResults> {
  if (!of.predecessorId && !of.coordinatorOf && !of.general) return { settle: async () => {} }
  const [rows, live] = await Promise.all([readRegistry().catch(() => []), liveIdsOf(backend).catch(() => undefined)])
  return claimKeptResults({ ...of, live }, rows)
}

function briefedResult(r: PersonRequest): string {
  const { id, from, text } = r.result!
  // Another session's text must not be able to close the context block it is printed in.
  const safe = text.split(CONTEXT_CLOSE).join(CONTEXT_CLOSE.replace('/', '\\/'))
  const cut = safe.length > BRIEFED_CHARS
    ? `${safe.slice(0, BRIEFED_CHARS)}\n(cut at ${BRIEFED_CHARS} characters; the whole text is request ${r.id} in workstream-requests.json)`
    : safe
  return `[from session ${from} · ${resultKind(id)}]\nResult of request ${r.id} (reference ${r.ref}).\n${cut}`
}
