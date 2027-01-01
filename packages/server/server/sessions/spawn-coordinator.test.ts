import { afterAll, afterEach, beforeAll, describe, expect, setDefaultTimeout, test } from 'bun:test'
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createWorkstream, resolveWorkstream, type SessionRole, type Workstream } from '@agentistics/core'
import { batch, start } from './cli-session'
import { parseSessionArgs } from './cli-parse'
import { NAY_FIXED_BRIEFING } from './agentistics-context'
import { addSession, patchSession, readRegistry } from './registry'
import { __setHarnessAgentsReaderForTest } from './harness-agents-io'
import { __setSessionBackendForTest } from './index'
import { resetHarnessAvailability } from './harness-available'
import { ensureSpawnRole, storedRoleFor } from './session-roles'
import { decideSessionRole, sessaoComPapelHostOp, type SpawnDoor, type SpawnFacts } from './spawn-gate'
import { readPersonRequests, writePersonRequests } from './workstream-request-store'
import { coordinatorHeld, mutateWorkstreams, newWorkstreamId, readWorkstreams } from './workstream-store'
import { addSubtask, createTask, listTasks } from './task-web'
import { createControlHost } from '../cli-start'
import { AGENTISTICS_DATA_DIR } from '../config'
import { isolateAgentEnv } from './agent-env.testing'
import type { ManagedSession, SessionBackend } from './types'

// ── the gate, table ─────────────────────────────────────────────────────────────────────────────

const DOORS: SpawnDoor[] = ['cli-start', 'cli-batch', 'fleet-spawn', 'reopen', 'handoff', 'engine', 'flow']
const WHO = ['owner', 'coordinator', 'leader', 'worker'] as const
const free = { archived: false, hasCoordinator: false }

const facts = (door: SpawnDoor, who: (typeof WHO)[number], f: Partial<SpawnFacts>): SpawnFacts => ({
  door, harness: 'claude',
  ...(who === 'owner' ? { requestedBy: { kind: 'owner' } } : { requestedBy: { kind: 'session', id: 's' }, requesterRole: who }),
  ...f,
})
const said = (f: SpawnFacts): string => {
  const a = decideSessionRole(f)
  return a.ok ? (a.role ?? 'none') : a.code
}

describe('decideSessionRole — every door against owner, coordinator, leader and worker', () => {
  // [what is asked, expected for owner / coordinator / leader / worker]; hand-off has its own rows.
  const table: Array<[string, Partial<SpawnFacts>, [string, string, string, string]]> = [
    ['a new coordinator', { role: 'coordinator', workstream: free }, ['coordinator', 'coordinator_by_person', 'coordinator_by_person', 'coordinator_by_person']],
    ['a child with no role', { parentId: 'p' }, ['worker', 'leader', 'worker', 'worker']],
    ['a worker', { role: 'worker', parentId: 'p' }, ['worker', 'coordinator_opens_leaders', 'worker', 'worker']],
    ['a leader', { role: 'leader' }, ['leader', 'leader', 'leader', 'leader']],
  ]
  for (const [name, asked, expected] of table) {
    test(name, () => {
      // A reopen keeps what the row had, so a role-less child has its own test below.
      for (const door of DOORS.filter(d => d !== 'handoff' && !(d === 'reopen' && name === 'a child with no role'))) {
        expect({ door, got: WHO.map(w => said(facts(door, w, asked))) }).toEqual({ door, got: expected })
      }
    })
  }

  test('a reopen is never turned into a leader by who asks', () => {
    expect(WHO.map(w => said(facts('reopen', w, { parentId: 'p' })))).toEqual(['worker', 'coordinator_opens_leaders', 'worker', 'worker'])
  })

  test('hand-off: the successor takes the predecessor role, whoever asks', () => {
    for (const w of WHO) {
      expect(said(facts('handoff', w, { inheritedRole: 'coordinator' }))).toBe('coordinator')
      expect(said(facts('handoff', w, { inheritedRole: 'worker' }))).toBe('worker')
      expect(said(facts('handoff', w, {}))).toBe('leader')
    }
  })

  test('a new coordinator needs a workstream that is free and not archived, on every door', () => {
    for (const door of DOORS.filter(d => d !== 'handoff')) {
      const ask = (workstream?: SpawnFacts['workstream']) => said(facts(door, 'owner', { role: 'coordinator', ...(workstream ? { workstream } : {}) }))
      expect(ask()).toBe('coordinator_needs_workstream')
      expect(ask({ archived: true, hasCoordinator: false })).toBe('coordinator_needs_workstream')
      expect(ask({ archived: false, hasCoordinator: true })).toBe('coordinator_exists')
    }
  })

  test('a coordinator is not filed on a subtask; a reopened one keeps its role with no workstream', () => {
    expect(said(facts('cli-start', 'owner', { role: 'coordinator', workstream: free, subtaskId: 's-1' }))).toBe('leader_on_subtask')
    expect(said(facts('reopen', 'owner', { inheritedRole: 'coordinator' }))).toBe('coordinator')
    expect(said(facts('fleet-spawn', 'owner', { inheritedRole: 'coordinator' }))).toBe('coordinator')
  })

  test('the fixed Nay conversation, as a proven session, may start one; the flag means nothing else', () => {
    const ask = { role: 'coordinator' as const, workstream: free, requesterFixed: true }
    expect(said({ door: 'cli-start', harness: 'claude', requestedBy: { kind: 'session', id: 's' }, ...ask })).toBe('coordinator')
    expect(said({ door: 'engine', harness: 'claude', requestedBy: { kind: 'engine' }, ...ask })).toBe('coordinator_by_person')
  })

  test('the host op answers the same refusal', async () => {
    expect(await sessaoComPapelHostOp()(facts('cli-batch', 'leader', { role: 'coordinator' }))).toMatchObject({ refused: true, missing: ['coordinator_by_person'] })
  })
})

test('coordinatorHeld: a starting or running coordinator holds; a crashed start and an ended row do not', () => {
  const rows = [{ id: 'c' }]
  const w = (pid?: number) => ({ coordinatorSessionId: 'c', ...(pid ? { coordinatorStartingPid: pid } : {}) })
  expect(coordinatorHeld(w(1), [], new Set(), () => true)).toBe(true)
  expect(coordinatorHeld(w(1), rows, new Set(), () => false)).toBe(false) // the starter died, no process
  expect(coordinatorHeld(w(), rows, new Set(['c']))).toBe(true)
  expect(coordinatorHeld(w(), [{ id: 'c', endedAt: 'x' }], new Set(['c']))).toBe(false)
  // Reopened: the record still names the old id.
  expect(coordinatorHeld(w(), [{ id: 'c', endedAt: 'x' }, { id: 'c2', supersedes: 'c' }], new Set(['c2']))).toBe(true)
})

// ── the real doors ──────────────────────────────────────────────────────────────────────────────

isolateAgentEnv()
// A door start waits for the pane to settle and reads the machine; bun's 5s is not enough on a busy one.
setDefaultTimeout(60_000)
const stubBin = mkdtempSync(join(tmpdir(), 'coord-bin-'))
const pathBefore = process.env.PATH
beforeAll(() => {
  __setHarnessAgentsReaderForTest(async () => [])
  writeFileSync(join(stubBin, 'claude'), '#!/bin/sh\nexit 0\n')
  chmodSync(join(stubBin, 'claude'), 0o755)
  process.env.PATH = `${stubBin}:${pathBefore ?? ''}`
  resetHarnessAvailability()
})
afterAll(() => {
  __setHarnessAgentsReaderForTest(null); __setSessionBackendForTest(null)
  if (pathBefore === undefined) delete process.env.PATH; else process.env.PATH = pathBefore
  resetHarnessAvailability()
  rmSync(stubBin, { recursive: true, force: true })
})
afterEach(() => { __setSessionBackendForTest(null) })

const hosted = new Set<string>()
const backend = (spawn: (id: string) => void = () => {}) => ({
  id: 'tmux', unavailable: async () => undefined,
  list: async () => [...hosted].map(id => ({ id, alive: true, attached: false, createdMs: 0, lastActivityMs: 0 })),
  spawn: async (r: { id: string }) => { spawn(r.id); hosted.add(r.id) },
  capture: async () => [], kill: async (id: string) => hosted.delete(id),
}) as unknown as SessionBackend

async function quiet<T>(fn: () => Promise<T>): Promise<{ result: T; errors: string }> {
  const log = console.log, err = console.error, errors: string[] = []
  console.log = () => {}; console.error = (...a: unknown[]) => { errors.push(a.join(' ')) }
  try { return { result: await fn(), errors: errors.join('\n') } } finally { console.log = log; console.error = err }
}

async function workstream(name: string): Promise<string> {
  const id = newWorkstreamId()
  const r = await mutateWorkstreams(doc => createWorkstream(doc, { name: `${name} ${id}` }, id, new Date().toISOString()))
  if (!r.ok) throw new Error(r.error)
  return id
}
const read = async (id: string): Promise<Workstream> => {
  const m = resolveWorkstream((await readWorkstreams(AGENTISTICS_DATA_DIR)).doc, id)
  if (!m.ok) throw new Error(m.error)
  return m.workstream
}

/** A running session of `role`, to start others from. */
async function session(id: string, role: SessionRole): Promise<string> {
  await addSession({ id, harness: 'claude', cwd: process.cwd(), createdAt: new Date().toISOString(), conversationId: `conv-${id}` } as ManagedSession)
  await ensureSpawnRole([`conv-${id}`, id], role)
  hosted.add(id)
  return id
}

async function run(argv: string[], from?: string, b = backend()): Promise<{ result: number; errors: string }> {
  if (from) process.env.AGENTOP_MANAGED_ID = from; else delete process.env.AGENTOP_MANAGED_ID
  __setSessionBackendForTest(b)
  const cmd = parseSessionArgs(argv)
  if (cmd.kind === 'batch') return quiet(() => batch(cmd, b, { provesCaller: async () => true }))
  if (cmd.kind !== 'start') throw new Error(JSON.stringify(cmd))
  return quiet(() => start(cmd, b, { settleMs: 30, provesCaller: async () => true }))
}
const one = (...extra: string[]) => ['claude', '--bg', '--force', '--cwd', process.cwd(), '-p', 'x', ...extra]

const state = async () => JSON.stringify({
  rows: (await readRegistry()).map(r => r.id),
  ws: (await readWorkstreams(AGENTISTICS_DATA_DIR)).doc,
  tasks: (await listTasks()),
  roles: await Bun.file(join(AGENTISTICS_DATA_DIR, 'session-roles.json')).text().catch(() => ''),
})

/** The refusal is said, and nothing was written or spawned. */
async function refused(argv: string[], sentence: RegExp, from?: string): Promise<void> {
  const before = await state()
  const spawned: string[] = []
  const r = await run(argv, from, backend(id => spawned.push(id)))
  expect(r.errors).toMatch(sentence)
  expect(r.result).toBe(1)
  expect(spawned).toEqual([])
  expect(await state()).toBe(before)
}

describe('agentop session: the coordinator', () => {
  test('parsing: coordinator and --workstream on start only', () => {
    expect(parseSessionArgs(['claude', '--role', 'coordinator', '--workstream', 'w'])).toMatchObject({ role: 'coordinator', workstream: 'w' })
    expect(parseSessionArgs(['batch', '--task', 't', '--role', 'coordinator', '--session', 'claude: a'])).toMatchObject({ kind: 'error' })
    expect(parseSessionArgs(['batch', '--task', 't', '--workstream', 'w', '--session', 'claude: a'])).toMatchObject({ kind: 'error' })
    expect(parseSessionArgs(['claude', '--handoff', '--workstream', 'w'])).toMatchObject({ kind: 'error' })
  })

  test('a hand-off successor is briefed with a result nobody was there to receive, and it closes', async () => {
    const leader = await session('kept-lead', 'leader')
    const at = new Date().toISOString()
    await writePersonRequests(list => [...list, {
      id: 'rq-kept', ref: 'om-kept', text: 'ship it', at, conversationId: 'conv-kept-lead', from: leader, fromRole: 'leader',
      to: 'kept-work', createdAt: at, updatedAt: at, state: 'returned',
      result: { id: 'rs-kept', text: 'all of it is done', from: 'kept-work', at, attempts: [] },
    }])
    let argv: string[] = []
    const r = await run(one('--handoff'), leader, { ...backend(), spawn: async (s: { id: string; argv: string[] }) => { argv = s.argv; hosted.add(s.id) } } as unknown as SessionBackend)
    expect(r.result).toBe(0)
    expect(argv.join('\n')).toContain('[from session kept-work · handback · result rs-kept]\nResult of request rq-kept (reference om-kept).\nall of it is done')
    expect((await readPersonRequests(AGENTISTICS_DATA_DIR)).doc.requests.find(q => q.id === 'rq-kept')!.state).toBe('closed')
  })

  test('the fixed Nay conversation starts a coordinator, and its hand-off is briefed as it; another Nay session is neither', async () => {
    const ws = await workstream('from nay')
    for (const id of ['nay-seat', 'nay-plain']) {
      await addSession({ id, harness: 'claude', cwd: process.cwd(), createdAt: new Date().toISOString(), conversationId: `conv-${id}` } as ManagedSession)
      hosted.add(id)
    }
    const record = join(AGENTISTICS_DATA_DIR, 'nay-fixed.json')
    writeFileSync(record, JSON.stringify({ version: 1, sessionId: 'nay-seat' }))
    try {
      await refused(one('--role', 'coordinator', '--workstream', ws), /Only the person/, 'nay-plain')
      expect((await run(one('--role', 'coordinator', '--workstream', ws), 'nay-seat')).result).toBe(0)
      let argv: string[] = []
      const capture = { ...backend(), spawn: async (s: { id: string; argv: string[] }) => { argv = s.argv; hosted.add(s.id) } } as unknown as SessionBackend
      expect((await run(one('--handoff'), 'nay-plain', capture)).result).toBe(0)
      expect(argv.join('\n')).not.toContain(NAY_FIXED_BRIEFING)
      expect((await run(one('--handoff'), 'nay-seat', capture)).result).toBe(0)
      expect(argv.join('\n')).toContain(NAY_FIXED_BRIEFING)
    } finally {
      rmSync(record, { force: true })
    }
  })

  test('refusals start nothing: no registry row, role or board task', async () => {
    const free = await workstream('refusals')
    const gone = await workstream('archived')
    await mutateWorkstreams(doc => ({ ok: true, doc: { ...doc, workstreams: doc.workstreams.map(w => (w.id === gone ? { ...w, archivedAt: 'x' } : w)) }, workstream: doc.workstreams[0]! }))
    const leader = await session('ref-lead', 'leader')
    const coordinator = await session('ref-coord', 'coordinator')
    const task = (await createTask({ title: 'coord batch' }))!
    const subtask = (await addSubtask(task.id, 'piece'))!
    const untouched = await state()
    await refused(one('--role', 'coordinator'), /runs one workstream/)
    await refused(one('--role', 'coordinator', '--workstream', gone), /runs one workstream/)
    await refused(one('--role', 'coordinator', '--workstream', 'nowhere'), /No workstream matches/)
    await refused(one('--role', 'coordinator', '--workstream', free), /Only the person/, leader)
    await refused(one('--role', 'worker', '--shared-cwd', '--workstream', free), /--workstream goes with/)
    await refused(one('--role', 'worker', '--shared-cwd'), /opens leaders only/, coordinator)
    await refused(['batch', '--task', task.id, '--subtask', subtask, '--shared-cwd', '--role', 'worker', '--session', 'claude: a'], /opens leaders only/, coordinator)
    expect(await state()).toBe(untouched)
  })

  test('the coordinator is recorded; a second is refused until it ends', async () => {
    const ws = await workstream('single')
    expect((await run(one('--role', 'coordinator', '--workstream', ws))).result).toBe(0)
    const first = (await read(ws)).coordinatorSessionId!
    expect((await read(ws)).coordinatorStartingPid).toBeUndefined()
    const row = (await readRegistry()).find(r => r.id === first)!
    expect(row.parentSessionId).toBeUndefined()
    expect(await storedRoleFor([row.conversationId, row.id])).toBe('coordinator')
    await refused(one('--role', 'coordinator', '--workstream', ws), /already has a live coordinator/)
    await patchSession(first, { endedAt: new Date().toISOString() })
    expect((await run(one('--role', 'coordinator', '--workstream', ws))).result).toBe(0)
    expect((await read(ws)).coordinatorSessionId).not.toBe(first)
  })

  test('two started at once: one starts, the other gets coordinator_exists', async () => {
    const ws = await workstream('race')
    delete process.env.AGENTOP_MANAGED_ID
    const spawned: string[] = []
    const b = backend(id => spawned.push(id))
    __setSessionBackendForTest(b)
    const cmd = parseSessionArgs(one('--role', 'coordinator', '--workstream', ws))
    if (cmd.kind !== 'start') throw new Error('not a start')
    const { result, errors } = await quiet(() => Promise.all([start(cmd, b, { settleMs: 30 }), start(cmd, b, { settleMs: 30 })]))
    expect([...result].sort()).toEqual([0, 1])
    expect(errors).toMatch(/already has a live coordinator/)
    expect(spawned).toEqual([(await read(ws)).coordinatorSessionId!])
  })

  test('a start that fails or crashes does not leave the workstream blocked', async () => {
    const ws = await workstream('crash')
    const failing = backend(() => { throw new Error('no pane') })
    expect((await run(one('--role', 'coordinator', '--workstream', ws), undefined, failing)).result).toBe(1)
    expect((await read(ws)).coordinatorSessionId).toBeUndefined()
    // A killed process leaves its claim behind, with a pid that is gone.
    await mutateWorkstreams(doc => ({ ok: true, doc: { ...doc, workstreams: doc.workstreams.map(w => (w.id === ws ? { ...w, coordinatorSessionId: 'dead', coordinatorStartingPid: 2 ** 22 + 1 } : w)) }, workstream: doc.workstreams[0]! }))
    expect((await run(one('--role', 'coordinator', '--workstream', ws))).result).toBe(0)
  })

  test('its children are leaders in its workstream, by start and by batch', async () => {
    const ws = await workstream('children')
    expect((await run(one('--role', 'coordinator', '--workstream', ws))).result).toBe(0)
    const coordinator = (await read(ws)).coordinatorSessionId!
    const before = new Set((await readRegistry()).map(r => r.id))
    expect((await run(one(), coordinator)).result).toBe(0)
    expect((await run(['batch', '--task', 'coord children', '--force', '--cwd', process.cwd(), '--session', 'claude: a'], coordinator)).result).toBe(0)
    const born = (await readRegistry()).filter(r => !before.has(r.id))
    expect(born).toHaveLength(2)
    for (const r of born) expect(await storedRoleFor([r.conversationId, r.id])).toBe('leader')
    expect((await read(ws)).leaderSessionIds.sort()).toEqual(born.map(r => r.id).sort())
  })

  test('--workstream with --role leader lists the leader', async () => {
    const ws = await workstream('lead flag')
    expect((await run(one('--role', 'leader', '--workstream', ws))).result).toBe(0)
    expect((await read(ws)).leaderSessionIds).toHaveLength(1)
  })

  test('a coordinator started from the web door receives what came back to a gone coordinator', async () => {
    const ws = await workstream('kept-web')
    const at = new Date().toISOString()
    await writePersonRequests(list => [...list, {
      id: 'rq-web', ref: 'om-web', text: 'ship it', at, conversationId: 'conv-gone-coord', from: 'gone-coord', fromRole: 'coordinator', workstreamId: ws,
      to: 'web-lead', createdAt: at, updatedAt: at, state: 'returned',
      result: { id: 'rs-web', text: 'done', from: 'web-lead', at, attempts: [] },
    }])
    __setSessionBackendForTest(backend())
    const host = createControlHost('en', { suspend: async (f: () => unknown) => f() } as never)
    const r = (await quiet(() => host.spawnSession!({
      harness: 'claude', cwd: process.cwd(), attach: false, origin: 'web', prompt: 'x', force: true, role: 'coordinator', workstream: ws,
    } as never))).result
    expect(r).toMatchObject({ ok: true })
    expect((await readPersonRequests(AGENTISTICS_DATA_DIR)).doc.requests.find(q => q.id === 'rq-web')!.state).toBe('closed')
  })

  // The board-filing refusal needs a write that fails mid-spawn, so this is read off the source.
  test('every refusal of the web door after the claim gives the kept results back', async () => {
    const source = await Bun.file(join(import.meta.dir, '..', 'cli-start.ts')).text()
    const claimed = source.slice(source.indexOf('.keptResultsFor('), source.indexOf('await kept.settle((!!planned'))
    const beforeEachRefusal = claimed.split(/return \{\s*ok: false/).slice(0, -1)
    expect(beforeEachRefusal.length).toBeGreaterThan(5)
    expect(beforeEachRefusal.filter(code => !/kept\.settle\(false\)|abandon\(\)/.test(code))).toEqual([])
  })

  test('the web/VS Code door: no coordinator, and a coordinator opens a leader in its workstream', async () => {
    const ws = await workstream('web')
    expect((await run(one('--role', 'coordinator', '--workstream', ws))).result).toBe(0)
    const coordinator = (await read(ws)).coordinatorSessionId!
    __setSessionBackendForTest(backend())
    const host = createControlHost('en', { suspend: async (f: () => unknown) => f() } as never)
    const spawn = (extra: object) => quiet(() => host.spawnSession!({
      harness: 'claude', cwd: process.cwd(), attach: false, origin: 'background', prompt: 'x', force: true, ...extra,
    } as never))
    expect((await spawn({ role: 'coordinator' })).result).toMatchObject({ ok: false, message: expect.stringMatching(/runs one workstream/) })
    const r = (await spawn({ parentSessionId: coordinator, parentVerified: true })).result
    expect(r).toMatchObject({ ok: true })
    expect((await read(ws)).leaderSessionIds).toEqual([r.id!])
  })

  test('an account switch of a coordinator is not a new coordinator', async () => {
    delete process.env.AGENTOP_MANAGED_ID
    const old = await session('switch-coord', 'coordinator')
    __setSessionBackendForTest(backend())
    const host = createControlHost('en', { suspend: async (f: () => unknown) => f() } as never)
    const r = (await quiet(() => host.spawnSession!({
      harness: 'claude', cwd: process.cwd(), attach: false, origin: 'web', prompt: 'x', force: true,
      switchFrom: old, role: 'coordinator', accountDecided: true,
    } as never))).result
    expect(r).toMatchObject({ ok: true })
  })
})
