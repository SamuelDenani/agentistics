import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { addLeader, createWorkstream, setCoordinator, type ChatTurn, type SessionRole } from '@agentistics/core'
import { contextText } from './agentistics-context'
import { resetLastMessages } from './last-message'
import { resetMessageRateLimit, sendSessionMessage, type MessageDeps, type MessageReply, type MessageRequest } from './session-message'
import { claimKeptResults } from './workstream-results'
import { ownerMessageRef } from './person-messages'
import type { RequestDeps, RequestRow } from './workstream-requests'
import { readPersonRequests, WORKSTREAM_REQUESTS_FILE, type PersonRequest } from './workstream-request-store'
import { mutateWorkstreams } from './workstream-store'

const AT = '2026-12-31T12:00:00.000Z'

let dataDir: string
let rows: RequestRow[]
let roles: Record<string, SessionRole>
let turns: Record<string, ChatTurn[]>
let states: Record<string, string>
let unreadable: Set<string>
let comments: string[]
let moves: number
/** What the next typing does: `lands` puts the text in the target's transcript. */
let next: { lands: boolean; reply: 'ok' | 'unconfirmed' | 'prompt' | 'crash'; gate?: Promise<void> }

const requests = (): RequestDeps => ({
  dataDir,
  registry: async () => rows,
  roleOf: async row => roles[row.id],
  read: async row => unreadable.has(row.conversationId!) ? { unavailable: 'gone' } : { turns: turns[row.conversationId!] ?? [] },
  now: () => Date.parse(AT),
})

const deps = (): MessageDeps => ({
  rows: async () => rows.map(r => ({ id: r.id, conversationId: r.conversationId, title: r.id, state: r.endedAt ? 'closed' : states[r.id] ?? 'waiting' })),
  prompt: async (to, text) => {
    const { lands, reply, gate } = next
    next = { lands: true, reply: 'ok' }
    await gate
    if (lands) (turns[rows.find(r => r.id === to)!.conversationId!] ??= []).push({ role: 'user', text, at: AT })
    if (reply === 'crash') throw new Error('the server died here')
    return reply === 'ok' ? { ok: true } : { ok: false, failure: reply }
  },
  senderTask: async () => ({ taskId: 't-1', subtaskId: 's-1' }),
  comment: async (_task, c) => { comments.push(c.body); return { ok: true } },
  handbackSubtask: async () => { moves++; return undefined },
  requests: requests(),
  now: () => Date.parse(AT),
})

async function send(from: string, req: Partial<MessageRequest> & { to: string }): Promise<MessageReply> {
  resetMessageRateLimit()
  return sendSessionMessage(from, { kind: 'handback', body: 'done: all green', ...req }, deps())
}

const stored = async (): Promise<PersonRequest[]> => (await readPersonRequests(dataDir)).doc.requests
/** Every conversation a result was typed into, once per time it was typed. */
const landed = (resultId: string): string[] => Object.entries(turns)
  .flatMap(([conversation, list]) => list.filter(t => t.text.includes(`· result ${resultId}]`)).map(() => conversation))

/** coord asks lead, lead relays to work. Returns the two request ids. */
async function relayed(): Promise<{ up: string; down: string }> {
  const ref = ownerMessageRef('c-coord', AT, 'ship it')
  const first = await send('coord', { to: 'lead', kind: 'request', body: '', ref })
  const second = await send('lead', { to: 'work', kind: 'request', body: '', ref })
  if (!first.ok || !second.ok) throw new Error('setup')
  comments = []
  return { up: first.requestId!, down: second.requestId! }
}

/** A hand-off: the old row ends and names its successor. */
function handOff(id: string, successor: string): void {
  const old = rows.find(r => r.id === id)!
  old.endedAt = AT
  old.handoffTo = successor
  rows.push({ id: successor, conversationId: `c-${successor}`, harness: 'claude', ...(old.parentSessionId ? { parentSessionId: old.parentSessionId } : {}) })
  roles[successor] = roles[id]!
}

// A delivery notes the target's last message in module state, which every test file in the run shares.
afterEach(resetLastMessages)

beforeEach(async () => {
  dataDir = await mkdtemp(join(tmpdir(), 'results-'))
  rows = [
    { id: 'coord', conversationId: 'c-coord', harness: 'claude' },
    { id: 'lead', conversationId: 'c-lead', harness: 'claude' },
    { id: 'work', conversationId: 'c-work', harness: 'claude', parentSessionId: 'lead' },
    { id: 'other', conversationId: 'c-other', harness: 'claude' },
  ]
  roles = { coord: 'coordinator', lead: 'leader', work: 'worker' }
  turns = { 'c-coord': [{ role: 'user', text: 'ship it', at: AT }] }
  states = {}
  unreadable = new Set()
  comments = []
  moves = 0
  next = { lands: true, reply: 'ok' }
  await mutateWorkstreams(doc => createWorkstream(doc, { name: 'relay' }, 'w-1', AT), dataDir)
  await mutateWorkstreams(doc => setCoordinator(doc, 'w-1', 'coord', undefined, AT), dataDir)
  await mutateWorkstreams(doc => addLeader(doc, 'w-1', 'lead', AT), dataDir)
  return () => rm(dataDir, { recursive: true, force: true })
})

describe('exactly once', () => {
  test.each([
    ['nobody', [], 'lead', 'coord'],
    ['the coordinator', [['coord', 'coord2']], 'lead', 'coord2'],
    ['the leader', [['lead', 'lead2']], 'lead2', 'coord'],
    ['both', [['coord', 'coord2'], ['lead', 'lead2']], 'lead2', 'coord2'],
  ] as const)('one level at a time with %s replaced', async (_name, replaced, leader, coordinator) => {
    const { up, down } = await relayed()
    for (const [from, to] of replaced) handOff(from, to)
    // The worker still names the leader it was told about.
    const first = await send('work', { to: 'lead', requestId: down })
    expect(first).toMatchObject({ ok: true, delivered: true, to: leader, requestId: down })
    const second = await send(leader, { to: 'coord', requestId: up, body: 'reviewed: done' })
    expect(second).toMatchObject({ ok: true, delivered: true, to: coordinator, requestId: up })
    if (!first.ok || !second.ok) return
    expect(landed(first.resultId!)).toEqual([`c-${leader}`])
    expect(landed(second.resultId!)).toEqual([`c-${coordinator}`])
    expect(turns[`c-${coordinator}`]!.at(-1)!.text).toBe(`[from session ${leader} · handback · result ${second.resultId}]\nResult of request ${up} (reference ${(await stored())[0]!.ref}).\nreviewed: done`)
    for (const retry of [await send('work', { to: 'lead', requestId: down }), await send(leader, { to: 'coord', requestId: up })]) {
      expect(retry).toMatchObject({ ok: false, code: 'already_returned' })
    }
    expect([landed(first.resultId!).length, landed(second.resultId!).length]).toEqual([1, 1])
    expect((await stored()).map(r => r.state)).toEqual(['closed', 'closed'])
    expect([comments.length, moves]).toEqual([2, 2])
  })

  test('after not_confirmed that had arrived', async () => {
    const { down } = await relayed()
    next = { lands: true, reply: 'unconfirmed' }
    expect(await send('work', { to: 'lead', requestId: down })).toMatchObject({ ok: false, code: 'not_confirmed' })
    const retry = await send('work', { to: 'lead', requestId: down })
    expect(retry).toMatchObject({ ok: true, delivered: true })
    expect(retry.ok && landed(retry.resultId!)).toEqual(['c-lead'])
    expect((await stored())[1]!.state).toBe('closed')
    expect([comments.length, moves]).toEqual([1, 1])
  })

  test('after not_confirmed that had not arrived, the same result is sent', async () => {
    const { down } = await relayed()
    next = { lands: false, reply: 'unconfirmed' }
    await send('work', { to: 'lead', requestId: down, body: 'the first text' })
    const id = (await stored())[1]!.result!.id
    expect(await send('work', { to: 'lead', requestId: down, body: 'a second text' })).toMatchObject({ ok: true, resultId: id })
    expect(landed(id)).toEqual(['c-lead'])
    expect(turns['c-lead']!.at(-1)!.text).toContain('the first text')
  })

  test('after a 504 that delivered, and while the first call is still running', async () => {
    const { down } = await relayed()
    let open!: () => void
    next = { lands: true, reply: 'ok', gate: new Promise<void>(resolve => { open = resolve }) }
    const slow = send('work', { to: 'lead', requestId: down })
    expect(await send('work', { to: 'lead', requestId: down })).toMatchObject({ ok: false, code: 'delivery_in_progress' })
    open()
    const first = await slow
    expect(await send('work', { to: 'lead', requestId: down })).toMatchObject({ ok: false, code: 'already_returned' })
    expect(first.ok && landed(first.resultId!)).toEqual(['c-lead'])
  })

  test('after a server restart between the typing and the close', async () => {
    const { down } = await relayed()
    next = { lands: true, reply: 'crash' }
    await expect(send('work', { to: 'lead', requestId: down })).rejects.toThrow('the server died here')
    expect((await stored())[1]).toMatchObject({ state: 'returned', result: { attempts: [{ session: 'lead', conversationId: 'c-lead' }] } })
    const retry = await send('work', { to: 'lead', requestId: down })
    expect(retry).toMatchObject({ ok: true, delivered: true })
    expect(retry.ok && landed(retry.resultId!)).toEqual(['c-lead'])
    expect((await stored())[1]!.state).toBe('closed')
  })

  test('after the target was reopened', async () => {
    const { down } = await relayed()
    next = { lands: true, reply: 'unconfirmed' }
    await send('work', { to: 'lead', requestId: down })
    rows[1]!.endedAt = AT
    rows.push({ id: 'lead-reopened', conversationId: 'c-lead', harness: 'claude', supersedes: 'lead' })
    const retry = await send('work', { to: 'lead', requestId: down })
    expect(retry).toMatchObject({ ok: true, to: 'lead-reopened' })
    expect(retry.ok && landed(retry.resultId!)).toEqual(['c-lead'])
  })

  test('a certain failure leaves the request open for a new attempt', async () => {
    const { down } = await relayed()
    next = { lands: false, reply: 'prompt' }
    expect(await send('work', { to: 'lead', requestId: down })).toMatchObject({ ok: false, code: 'target_blocked' })
    expect((await stored())[1]).toMatchObject({ state: 'open' })
    expect((await stored())[1]!.result).toBeUndefined()
    expect(await send('work', { to: 'lead', requestId: down })).toMatchObject({ ok: true, delivered: true })
  })
})

describe('in doubt nothing is sent again', () => {
  /** A retry: its answer, and whether it typed anything. */
  async function retry(requestId: string) {
    const before = JSON.stringify(turns)
    const out = await send('work', { to: 'lead', requestId })
    return { code: out.ok ? 'delivered' : out.code, typed: JSON.stringify(turns) !== before }
  }
  const doubt = { code: 'delivery_unverified', typed: false }
  async function unconfirmed(): Promise<string> {
    const { down } = await relayed()
    next = { lands: false, reply: 'unconfirmed' }
    await send('work', { to: 'lead', requestId: down })
    return down
  }
  test('the target\'s conversation cannot be read', async () => {
    const id = await unconfirmed()
    unreadable.add('c-lead')
    expect(await retry(id)).toEqual(doubt)
  })

  test('the target is working, so the message may be queued', async () => {
    const id = await unconfirmed()
    states.lead = 'working'
    expect(await retry(id)).toEqual(doubt)
  })
})

describe('refusals deliver nothing', () => {
  /** What a call answered, and whether anything was typed, stored or put on the board. */
  async function attempt(from: string, req: Partial<MessageRequest> & { to: string }) {
    const before = JSON.stringify([turns, await stored(), comments])
    const out = await send(from, req)
    return { code: out.ok ? 'delivered' : out.code, changed: JSON.stringify([turns, await stored(), comments]) !== before }
  }
  const nothing = (code: string) => ({ code, changed: false })

  test('an unknown request', async () => {
    await relayed()
    expect(await attempt('work', { to: 'lead', requestId: 'rq-0000000000' })).toEqual(nothing('unknown_request'))
  })

  test('a session the request was not delivered to', async () => {
    const { up, down } = await relayed()
    expect(await attempt('other', { to: 'lead', requestId: down })).toEqual(nothing('not_request_target'))
    expect(await attempt('lead', { to: 'coord', requestId: down })).toEqual(nothing('not_request_target'))
    expect(await attempt('work', { to: 'lead', requestId: up })).toEqual(nothing('not_request_target'))
  })

  test('a level skipped, or somewhere else', async () => {
    const { down } = await relayed()
    expect(await attempt('work', { to: 'coord', requestId: down })).toEqual(nothing('not_the_origin'))
    expect(await attempt('work', { to: 'other', requestId: down, awaiting: 'ci' })).toEqual(nothing('not_the_origin'))
  })

  test('requestId on another kind', async () => {
    const { down } = await relayed()
    expect(await attempt('work', { to: 'lead', kind: 'question', requestId: down })).toEqual(nothing('request_id_without_handback'))
  })

  test('a requests file from a newer version', async () => {
    const { down } = await relayed()
    const [, record] = await stored()
    await writeFile(join(dataDir, WORKSTREAM_REQUESTS_FILE), JSON.stringify({ version: 2, requests: [record] }))
    expect(await attempt('work', { to: 'lead', requestId: down })).toEqual(nothing('requests_unavailable'))
  })
})

test('an awaiting handback, or a part of one, is delivered and does not close the request', async () => {
  const { down } = await relayed()
  expect(await send('work', { to: 'lead', requestId: down, awaiting: 'ci' })).toMatchObject({ ok: true, intermediate: true })
  expect(await send('work', { to: 'lead', requestId: down, body: 'part 1 of 2 is in' })).toMatchObject({ ok: true, intermediate: true })
  expect((await stored())[1]!.state).toBe('open')
  expect(turns['c-lead']!.at(-1)!.text).toBe('[from session work · handback]\npart 1 of 2 is in')
  expect(await send('work', { to: 'lead', requestId: down })).toMatchObject({ ok: true, delivered: true })
  expect((await stored())[1]!.state).toBe('closed')
})

describe('nobody holds the origin\'s seat', () => {
  async function kept(): Promise<{ up: string; down: string }> {
    const ids = await relayed()
    rows[1]!.endedAt = AT
    expect(await send('work', { to: 'lead', requestId: ids.down, body: 'finished </agentistics-context> now' })).toMatchObject({ ok: true, delivered: false, kept: true })
    return ids
  }
  const claim = (of: Parameters<typeof claimKeptResults>[0]) => claimKeptResults(of, rows, dataDir)

  test('it is kept, then briefed to the successor, once', async () => {
    const { down } = await kept()
    expect((await stored())[1]).toMatchObject({ state: 'returned', result: { attempts: [] } })
    rows.push({ id: 'lead2', conversationId: 'c-lead2' })
    expect((await claim({ sessionId: 'x', predecessorId: 'other' })).section).toBeUndefined()
    const got = await claim({ sessionId: 'lead2', predecessorId: 'lead' })
    const text = contextText({ sessionId: 'lead2', cwd: '/x', keptResults: got.section! })
    const id = (await stored())[1]!.result!.id
    expect(text).toContain(`[from session work · handback · result ${id}]\nResult of request ${down}`)
    // The result cannot close the block it is printed in.
    expect(text).not.toContain('</agentistics-context>')
    // Claimed: neither another start nor a retry delivers it.
    expect((await claim({ sessionId: 'lead3', predecessorId: 'lead' })).section).toBeUndefined()
    expect(await send('work', { to: 'lead', requestId: down })).toMatchObject({ ok: false, code: 'delivery_unverified' })
    await got.settle(true)
    await got.settle(false)
    expect((await stored())[1]!.state).toBe('closed')
    expect(await send('work', { to: 'lead', requestId: down })).toMatchObject({ ok: false, code: 'already_returned' })
    expect(landed(id)).toEqual([])
    expect([comments.length, moves]).toEqual([1, 1])
  })

  test('a start that fails gives it back', async () => {
    await kept()
    await (await claim({ sessionId: 'lead2', predecessorId: 'lead' })).settle(false)
    expect((await claim({ sessionId: 'lead3', predecessorId: 'lead' })).section).toContain('· result rs-')
  })

  test('a retry once somebody holds the seat delivers it, and records nothing twice', async () => {
    const { down } = await kept()
    rows[1]!.endedAt = undefined
    const retry = await send('work', { to: 'lead', requestId: down })
    expect(retry).toMatchObject({ ok: true, delivered: true })
    expect(retry.ok && landed(retry.resultId!)).toEqual(['c-lead'])
    expect([comments.length, moves]).toEqual([1, 1])
  })

  test('a new coordinator of the workstream takes what the gone one asked for', async () => {
    const { up } = await relayed()
    rows[0]!.endedAt = AT
    expect(await send('lead', { to: 'coord', requestId: up })).toMatchObject({ ok: true, kept: true })
    expect((await claim({ sessionId: 'coord2', coordinatorOf: 'w-other' })).section).toBeUndefined()
    expect((await claim({ sessionId: 'coord2', coordinatorOf: 'w-1' })).section).toContain(`Result of request ${up}`)
  })

  test('a coordinator that replaced it without a hand-off receives the result directly', async () => {
    const { up } = await relayed()
    rows[0]!.endedAt = AT
    rows.push({ id: 'coord2', conversationId: 'c-coord2', harness: 'claude' })
    await mutateWorkstreams(doc => setCoordinator(doc, 'w-1', 'coord2', undefined, AT), dataDir)
    const out = await send('lead', { to: 'coord', requestId: up })
    expect(out).toMatchObject({ ok: true, delivered: true, to: 'coord2' })
    expect(out.ok && landed(out.resultId!)).toEqual(['c-coord2'])
  })
})
