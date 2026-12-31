/**
 * person-messages.ts — which turns of a conversation the PERSON wrote, and the reference that names one.
 *
 * A session never states the person's words: it states `ownerMessageRef`, and the server reads the
 * words from the transcript itself. Every rule here fails closed (a real message refused costs a retype;
 * a machine's text accepted would reach another session as the person's). The one thing no transcript
 * can tell apart is a process typing into a terminal — see docs/security.md.
 */
import { createHash } from 'node:crypto'
import { promptOriginMatches, splitQueuedNotices, unwrapAllPasted, type ChatTurn, type PromptOrigin } from '@agentistics/core'
import { isOwnerTurn } from './handoff-relay'
import { transcriptReaderFor } from './harness-transcript'

export const PERSON_MESSAGES_LIMIT = 20
/** How far back a conversation is read. An older message cannot be referenced. */
const READ_TURNS = 5000

const CONTEXT_BLOCK = /^\s*<agentistics-context>[\s\S]*?<\/agentistics-context>\s*/
/** Left after the block is stripped: text inside it closed it early, and the rest is not what the person typed. */
const CONTEXT_TAG = /<\/?agentistics-context>/
/** A header anywhere, not only first: a half-typed draft can end up in front of another session's message. */
const HEADER_ANYWHERE = /\[from (?:session [^\s\]·<>]+|agentistics|flow [\p{L}\p{N}-]+) · [^\]\r\n]+\]/u
/** Machine text that reaches the `user` role and that the hand-off classifier does not name. */
const MACHINE = /^\s*(?:\[Agentask · |<teammate-message|<cross-session-message|\[Request interrupted by user)/

export interface PersonMessage { ref: string; at: string; text: string }

export function ownerMessageRef(conversationId: string, at: string, text: string): string {
  return `om-${createHash('sha256').update(JSON.stringify([conversationId, at, text])).digest('hex').slice(0, 24)}`
}

/** The words of a user turn without what agentistics or the harness put around them; otherwise byte for byte. */
export function turnWords(text: string): string {
  const queued = splitQueuedNotices(text)
  return unwrapAllPasted(queued ? queued.rest : text).replace(CONTEXT_BLOCK, '')
}

function byPerson(turn: ChatTurn, words: string, origins: readonly PromptOrigin[]): boolean {
  if (turn.system || turn.pending || turn.shell) return false
  if (!isOwnerTurn({ role: 'user', text: words })) return false
  if (HEADER_ANYWHERE.test(words) || MACHINE.test(words) || CONTEXT_TAG.test(words)) return false
  // The briefing that opened this session was written by the session that started it.
  return !origins.some(origin => promptOriginMatches(origin, words))
}

/**
 * Every referenceable user turn, oldest first, and whether the person wrote it. A turn with no `at`
 * has no reference.
 */
export function referenceableTurns(conversationId: string, turns: readonly ChatTurn[], origins: readonly PromptOrigin[]): Array<PersonMessage & { person: boolean }> {
  return turns.flatMap(turn => {
    if (turn.role !== 'user' || !turn.at) return []
    const text = turnWords(turn.text)
    if (!text.trim()) return []
    return [{ ref: ownerMessageRef(conversationId, turn.at, text), at: turn.at, text, person: byPerson(turn, text, origins) }]
  })
}

export type ConversationRead = { turns: ChatTurn[]; older?: boolean } | { unavailable: string }

export async function readConversation(row: { harness?: string | undefined; conversationId?: string | undefined; cwd?: string | undefined }): Promise<ConversationRead> {
  const reader = transcriptReaderFor(row.harness)
  if (!reader) return { unavailable: `harness "${row.harness ?? 'unknown'}" has no conversation reader` }
  if (!row.conversationId) return { unavailable: 'the session has no linked conversation' }
  try {
    const path = await reader.resolve({ conversationId: row.conversationId, ...(row.cwd ? { cwd: row.cwd } : {}) })
    if (!path) return { unavailable: 'the conversation file was not found' }
    return await reader.read(path, READ_TURNS)
  } catch (e) {
    return { unavailable: `the conversation could not be read (${e instanceof Error ? e.message : String(e)})` }
  }
}
