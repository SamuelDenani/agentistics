/**
 * workstream-requests.ts — who may relay the person's words to whom, where those words are read from,
 * and what is typed into the target. A sender states only a reference: the words come from the
 * sender's own transcript, or from a request already checked and delivered to it. See docs/workstreams.md.
 */
import type { PromptOrigin, SessionRole, WorkstreamsDoc } from '@agentistics/core'
import { AGENTISTICS_DATA_DIR } from '../config'
import { fixedSeat } from './nay-fixed'
import {
  PERSON_MESSAGES_LIMIT, readConversation, referenceableTurns, type ConversationRead, type PersonMessage,
} from './person-messages'
import { currentLeaderId, namesParent, type TeamRow } from './team-links'
import { newRequestId, readPersonRequests, writePersonRequests, type PersonRequest } from './workstream-request-store'
import { coordinatedBy, ledBy, readWorkstreams } from './workstream-store'

export interface RequestRow extends TeamRow {
  harness?: string | undefined
  cwd?: string | undefined
  leader?: boolean | undefined
  promptOrigin?: PromptOrigin | undefined
}

export interface RequestDeps {
  dataDir?: string
  /** The session registry: the team links, the conversations and who wrote each first prompt. */
  registry: () => Promise<readonly RequestRow[]>
  roleOf: (row: RequestRow) => Promise<SessionRole | undefined>
  read: (row: RequestRow) => Promise<ConversationRead>
  /** The persona the fixed Nay conversation runs has the agentistics MCP server turned off. */
  nayWithoutMcp?: () => Promise<boolean>
  now: () => number
}

export async function defaultRequestDeps(): Promise<RequestDeps> {
  return {
    registry: async () => (await import('./registry')).readRegistry(),
    roleOf: async row => (await import('./session-roles')).storedRoleFor([row.conversationId, row.id]),
    read: readConversation,
    nayWithoutMcp: async () => (await import('./nay-persona')).nayRunsWithoutMcp(await (await import('../preferences')).readPreferences()),
    now: () => Date.now(),
  }
}

export type RequestRefusal =
  | 'ref_required' | 'wrong_direction' | 'ref_not_found' | 'not_from_person'
  | 'conversation_unreadable' | 'requests_unavailable' | 'nay_without_mcp'

export const REQUEST_MESSAGES: Record<RequestRefusal, string> = {
  ref_required: 'kind=request needs `ref`, the reference of a message the person wrote (agentistics_person_messages).',
  wrong_direction: 'A request goes from the fixed Nay conversation to a coordinator, from a coordinator to its own leaders, or from a leader to its own workers. Nothing was delivered.',
  ref_not_found: 'No message the person wrote to your seat, and no request delivered to you, has that reference. Nothing was delivered.',
  not_from_person: 'That reference names a message the person did not write (a briefing, or another session or agentistics). Nothing was delivered.',
  conversation_unreadable: 'Your conversation cannot be read, so the reference cannot be checked. Nothing was delivered.',
  requests_unavailable: 'The requests file cannot be read or written. Nothing was delivered.',
  nay_without_mcp: 'The fixed Nay conversation is set to run without the agentistics MCP server (Settings → Chat), so it cannot prove which session it is and cannot hand off. Nothing was delivered.',
}

/** `id` under its current row, its conversation included: a reopen or a hand-off is the same seat. */
function seatOf(rows: readonly RequestRow[], id: string): { id: string; row?: RequestRow } {
  const current = currentLeaderId(rows, id)
  const row = rows.find(r => r.id === current)
  return { id: current, ...(row ? { row } : {}) }
}

export function sameSeat(rows: readonly RequestRow[], a: string, b: string): boolean {
  return currentLeaderId(rows, a) === currentLeaderId(rows, b)
}

/**
 * The seat `senderId` sends from, when `targetId` is directly under it. `null` = not this direction.
 * `general` is the session holding the fixed Nay conversation, when there is one.
 */
export async function requestDirection(
  senderId: string, targetId: string, rows: readonly RequestRow[], doc: WorkstreamsDoc, roleOf: RequestDeps['roleOf'],
  general?: string,
): Promise<{ fromRole: PersonRequest['fromRole']; workstreamId?: string } | null> {
  if (sameSeat(rows, senderId, targetId)) return null
  // It talks to coordinators only, whatever else that session is.
  if (general && sameSeat(rows, general, senderId)) {
    const under = coordinatedBy(doc, rows, targetId)
    return under && !under.archivedAt ? { fromRole: 'general', workstreamId: under.id } : null
  }
  const coordinated = coordinatedBy(doc, rows, senderId)
  if (coordinated) {
    return !coordinated.archivedAt && coordinated.leaderSessionIds.some(id => sameSeat(rows, id, targetId))
      ? { fromRole: 'coordinator', workstreamId: coordinated.id }
      : null
  }
  const sender = seatOf(rows, senderId).row
  const target = seatOf(rows, targetId).row
  if (!sender || !target) return null
  const led = ledBy(doc, rows, sender.id)
  if (!led && !sender.leader && await roleOf(sender) !== 'leader') return null
  const under = namesParent(target, sender) || (!!target.parentSessionId && sameSeat(rows, target.parentSessionId, sender.id))
  if (!under || target.leader || ledBy(doc, rows, target.id) || coordinatedBy(doc, rows, target.id)) return null
  const role = await roleOf(target)
  if (role === 'leader' || role === 'coordinator') return null
  return { fromRole: 'leader', ...(led ? { workstreamId: led.id } : {}) }
}

/** Everything written by someone else into this conversation's first turn, across the rows that hold it. */
function originsOf(rows: readonly RequestRow[], row: RequestRow): PromptOrigin[] {
  return rows
    .filter(r => r.id === row.id || (!!row.conversationId && r.conversationId === row.conversationId))
    .flatMap(r => (r.promptOrigin ? [r.promptOrigin] : []))
}

/**
 * The turns of the conversations this seat has held: the sender's own, and those of the predecessors
 * `currentLeaderId` resolves to it. A retired session resolves to its successor, so it gets only its own.
 */
async function seatTurns(senderId: string, deps: RequestDeps, rows: readonly RequestRow[]) {
  const seat = rows.filter(r => r.id === senderId || currentLeaderId(rows, r.id) === senderId)
  // A conversation nobody can name is one where a reference cannot be checked.
  let unreadable = !seat.length || seat.some(r => !r.conversationId)
  let readAny = false
  const turns: Array<PersonMessage & { person: boolean; conversationId: string }> = []
  for (const [conversationId, row] of new Map(seat.flatMap(r => (r.conversationId ? [[r.conversationId, r] as const] : [])))) {
    const read = await deps.read(row)
    if ('unavailable' in read) { unreadable = true; continue }
    readAny = true
    turns.push(...referenceableTurns(conversationId, read.turns, originsOf(rows, row)).map(t => ({ ...t, conversationId })))
  }
  return { turns: turns.sort((a, b) => a.at.localeCompare(b.at)), unreadable, readAny }
}

/** The person's latest messages to the caller's seat. There is no way to name a conversation. */
export async function listPersonMessages(
  senderId: string, deps: RequestDeps,
): Promise<{ ok: true; messages: PersonMessage[] } | { ok: false; code: RequestRefusal; message: string }> {
  const seat = await seatTurns(senderId, deps, await deps.registry())
  if (!seat.readAny) return { ok: false, code: 'conversation_unreadable', message: REQUEST_MESSAGES.conversation_unreadable }
  return { ok: true, messages: seat.turns.filter(t => t.person).slice(-PERSON_MESSAGES_LIMIT).map(({ ref, at, text }) => ({ ref, at, text })) }
}

type Words = Pick<PersonRequest, 'ref' | 'text' | 'at' | 'conversationId'>

/** Checks a request and builds its record. Writes and delivers nothing. */
export async function prepareRequest(
  senderId: string, targetId: string, ref: string, note: string, deps: RequestDeps,
): Promise<{ ok: true; request: PersonRequest } | { ok: false; code: RequestRefusal }> {
  const rows = await deps.registry()
  const dataDir = deps.dataDir ?? AGENTISTICS_DATA_DIR
  const workstreams = await readWorkstreams(dataDir)
  const direction = await requestDirection(senderId, targetId, rows, workstreams.doc, deps.roleOf, await fixedSeat(rows, dataDir))
  if (!direction) return { ok: false, code: 'wrong_direction' }
  if (direction.fromRole === 'general' && await deps.nayWithoutMcp?.()) return { ok: false, code: 'nay_without_mcp' }

  const stored = await readPersonRequests(dataDir)
  if (stored.unreadable) return { ok: false, code: 'requests_unavailable' }
  // First what was delivered to this seat (a successor's included): it needs no transcript to be read.
  let words: Words | undefined = stored.doc.requests.find(r => r.ref === ref && sameSeat(rows, r.to, senderId))
  if (!words) {
    const seat = await seatTurns(senderId, deps, rows)
    const hits = seat.turns.filter(t => t.ref === ref)
    const hit = hits.find(t => t.person)
    if (!hit) return { ok: false, code: hits.length ? 'not_from_person' : seat.unreadable ? 'conversation_unreadable' : 'ref_not_found' }
    words = { ref, text: hit.text, at: hit.at, conversationId: hit.conversationId }
  }
  const now = new Date(deps.now()).toISOString()
  return {
    ok: true,
    request: {
      id: newRequestId(),
      ref: words.ref, text: words.text, at: words.at, conversationId: words.conversationId,
      ...(note ? { note } : {}),
      from: senderId,
      ...direction,
      to: targetId,
      createdAt: now, updatedAt: now,
      state: 'open',
    },
  }
}

export const saveRequest = (request: PersonRequest, dataDir?: string): Promise<boolean> =>
  writePersonRequests(list => [...list, request], dataDir)

/** Only for a request that certainly never reached its target. */
export const dropRequest = (id: string, dataDir?: string): Promise<boolean> =>
  writePersonRequests(list => list.filter(r => r.id !== id), dataDir)

const quote = (text: string): string => text.split('\n').map(line => `> ${line}`).join('\n')

/**
 * What goes under the `[from session <id> · request]` header. The words are quoted line by line and
 * closed by a line of ours, so nothing inside them (or inside the note) can pass for the other block,
 * and a send that trims the message never touches them.
 */
export function requestBody(r: PersonRequest): string {
  return [
    `Request ${r.id}, reference ${r.ref}. When the work is finished, send your final handback to session ${r.from} with requestId "${r.id}". Any other message about it (question, block, notice) goes without requestId.`,
    `The person's words, checked by agentistics against the conversation they were written in (${r.at}):`,
    quote(r.text),
    `End of the person's words.`,
    ...(r.note ? [`Note from session ${r.from}, not the person's words:`, quote(r.note)] : []),
  ].join('\n')
}
