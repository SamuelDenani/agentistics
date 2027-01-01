import { afterAll, afterEach, beforeAll, describe, expect, setDefaultTimeout, test } from 'bun:test'
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createWorkstream, resolveWorkstream, swapSession, type SessionRole, type Workstream, type WorkstreamsDoc } from '@agentistics/core'
import { start } from './cli-session'
import { createControlHost } from '../cli-start'
import { parseSessionArgs } from './cli-parse'
import { addSession, patchSession, readRegistry } from './registry'
import { __setHarnessAgentsReaderForTest } from './harness-agents-io'
import { __setSessionBackendForTest } from './index'
import { resetHarnessAvailability } from './harness-available'
import { ensureSpawnRole, roleOp, storedRoleFor, type RoleDeps } from './session-roles'
import { switchSessionAccountImpl, type SwitchHostDeps } from './account-switch-host'
import { completeLeaderHandoff, completeReopenReparent } from './team-links-io'
import {
  coordinatedBy, ledBy, mutateWorkstreams, newWorkstreamId, readWorkstreams, recordLeader, replacesCoordinator,
  workstreamBriefing, workstreamLeaders,
} from './workstream-store'
import { contextText } from './agentistics-context'
import { isolateAgentEnv } from './agent-env.testing'
import type { ManagedSession, SessionBackend } from './types'

isolateAgentEnv()
setDefaultTimeout(60_000)
const stubBin = mkdtempSync(join(tmpdir(), 'ws-link-bin-'))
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
const backend = {
  id: 'tmux', unavailable: async () => undefined,
  list: async () => [...hosted].map(id => ({ id, alive: true, attached: false, createdMs: 0, lastActivityMs: 0 })),
  spawn: async (r: { id: string }) => { hosted.add(r.id) },
  capture: async () => [], kill: async (id: string) => hosted.delete(id),
} as unknown as SessionBackend

async function quiet<T>(fn: () => Promise<T>): Promise<T> {
  const log = console.log, err = console.error
  console.log = () => {}; console.error = () => {}
  try { return await fn() } finally { console.log = log; console.error = err }
}

async function session(id: string, role: SessionRole): Promise<string> {
  await addSession({ id, harness: 'claude', cwd: process.cwd(), createdAt: new Date().toISOString(), conversationId: `conv-${id}`, label: `L ${id}` } as ManagedSession)
  await ensureSpawnRole([`conv-${id}`, id], role)
  hosted.add(id)
  return id
}

/** A workstream of `coordinator` with `leaders`, written as the spawn doors leave it. */
async function workstream(coordinator: string | undefined, leaders: string[] = []): Promise<string> {
  const id = newWorkstreamId()
  const r = await mutateWorkstreams(doc => {
    const made = createWorkstream(doc, { name: `ws ${id}`, subject: 'the subject', instructions: 'the instructions' }, id, new Date().toISOString())
    if (!made.ok) return made
    const workstream = { ...made.workstream, leaderSessionIds: leaders, ...(coordinator ? { coordinatorSessionId: coordinator } : {}) }
    return { ok: true, doc: { ...made.doc, workstreams: made.doc.workstreams.map(w => (w.id === id ? workstream : w)) }, workstream }
  })
  if (!r.ok) throw new Error(r.error)
  return id
}
const read = async (id: string): Promise<Workstream> => {
  const m = resolveWorkstream((await readWorkstreams()).doc, id)
  if (!m.ok) throw new Error(m.error)
  return m.workstream
}
const newRow = async (before: Set<string>): Promise<ManagedSession> => (await readRegistry()).find(r => !before.has(r.id))!
const rowIds = async () => new Set((await readRegistry()).map(r => r.id))

async function handoff(from: string): Promise<ManagedSession> {
  process.env.AGENTOP_MANAGED_ID = from
  __setSessionBackendForTest(backend)
  const cmd = parseSessionArgs(['claude', '--bg', '--force', '--handoff', '--cwd', process.cwd(), '-p', 'x'])
  if (cmd.kind !== 'start') throw new Error('not a start')
  const before = await rowIds()
  expect(await quiet(() => start(cmd, backend, { settleMs: 30, provesCaller: async () => true, handoffGate: async () => ({ ok: true }) }))).toBe(0)
  return newRow(before)
}

/** A replacement row as a reopen or an account switch leaves it, before the links are written. */
async function successor(of: string, id: string, extra: Partial<ManagedSession> = {}): Promise<string> {
  const old = (await readRegistry()).find(r => r.id === of)!
  await addSession({ ...old, id, ...extra })
  await patchSession(of, { endedAt: new Date().toISOString() })
  hosted.delete(of); hosted.add(id)
  return id
}

test('swapSession: coordinator and leader move, duplicates collapse, anything else is the same document', () => {
  const doc = { version: 1, workstreams: [{ coordinatorSessionId: 'a', coordinatorStartingPid: 1, leaderSessionIds: ['b', 'c'] }] } as unknown as WorkstreamsDoc
  expect(swapSession(doc, id => id === 'x', 'y', 'n')).toBe(doc)
  expect(swapSession(doc, id => id === 'a', 'z', 'n').workstreams[0]).toEqual({ coordinatorSessionId: 'z', leaderSessionIds: ['b', 'c'], updatedAt: 'n' } as never)
  expect(swapSession(doc, id => id === 'b', 'c', 'n').workstreams[0]!.leaderSessionIds).toEqual(['c'])
})

describe('a workstream stays linked', () => {
  test('through three coordinator hand-offs, keeping its leaders (an ended one stays listed)', async () => {
    const lead = await session('h3-lead', 'leader')
    const done = await session('h3-done', 'leader')
    await patchSession(done, { endedAt: new Date().toISOString() })
    let current = await session('h3-coord', 'coordinator')
    const ws = await workstream(current, [lead, done])
    for (let i = 0; i < 3; i++) {
      const next = await handoff(current)
      expect(await storedRoleFor([next.conversationId, next.id])).toBe('coordinator')
      expect(next.parentSessionId).toBeUndefined()
      // The predecessor is only asked to retire; the runner would end it.
      await patchSession(current, { endedAt: new Date().toISOString() })
      hosted.delete(current)
      current = next.id
    }
    const w = await read(ws)
    expect(w.coordinatorSessionId).toBe(current)
    expect(w.leaderSessionIds).toEqual([lead, done])
    expect(workstreamLeaders(w, await readRegistry(), hosted).map(l => [l.id, l.ended])).toEqual([[lead, false], [done, true]])
  })

  test('a coordinator handed off from the web door', async () => {
    const coordinator = await session('web-coord', 'coordinator')
    const ws = await workstream(coordinator)
    delete process.env.AGENTOP_MANAGED_ID
    __setSessionBackendForTest(backend)
    const host = createControlHost('en', { suspend: async (f: () => unknown) => f() } as never)
    const r = await quiet(() => host.spawnSession!({
      harness: 'claude', cwd: process.cwd(), attach: false, origin: 'background', prompt: 'x', force: true,
      parentSessionId: coordinator, parentVerified: true, handoff: true,
    } as never))
    expect(r).toMatchObject({ ok: true })
    expect((await read(ws)).coordinatorSessionId).toBe(r.id!)
  })

  test('a leader handed off', async () => {
    const lead = await session('lh-lead', 'leader')
    const ws = await workstream(undefined, [lead])
    const next = await handoff(lead)
    expect((await read(ws)).leaderSessionIds).toEqual([next.id])
  })

  test('a leader reopened', async () => {
    const lead = await session('ro-lead', 'leader')
    const ws = await workstream(undefined, [lead])
    const fresh = await successor(lead, 'ro-lead-2', { supersedes: lead })
    await completeReopenReparent(lead, fresh)
    expect((await read(ws)).leaderSessionIds).toEqual([fresh])
  })

  test('a leader moved to another assistant account', async () => {
    const lead = await session('as-lead', 'leader')
    const ws = await workstream(undefined, [lead])
    const deps = {
      lang: 'en', backend,
      spawn: async () => ({ ok: true, id: await successor(lead, 'as-lead-2', { harness: 'codex', endedAt: undefined }), message: '' }),
      io: {
        startable: async () => ['claude', 'codex'],
        context: async () => ({ enabled: true, accounts: [{ id: 'acc_c', harness: 'codex', root: '/r/c', bound: true, available: true, firstSeen: 1 }] }),
        hold: async () => ({ state: 'none' }),
        turns: async () => ({ turns: [] }),
        role: async () => 'leader',
        label: async () => undefined,
        killAndRetire: async () => true,
      },
    } as unknown as SwitchHostDeps
    // `link` is the host's own: the path under test.
    const r = await quiet(() => switchSessionAccountImpl({ id: lead, harness: 'codex', accountId: 'acc_c' } as never, deps))
    expect(r).toMatchObject({ ok: true })
    expect((await read(ws)).leaderSessionIds).toEqual(['as-lead-2'])
  })

  test('a failed write never fails the hand-off, and reading still finds the live session', async () => {
    const old = await session('fail-coord', 'coordinator')
    const lead = await session('fail-lead', 'leader')
    const ws = await workstream(old, [lead])
    const fresh = await successor(lead, 'fail-lead-2')
    const next = await successor(old, 'fail-coord-2')
    const deps = {
      read: readRegistry, patch: patchSession, patchMany: async () => 0, now: Date.now,
      recordLink: async (a: string, b: string) => { await patchSession(a, { handoffTo: b }) },
      replaceSession: async () => { throw new Error('disk full') },
    }
    await quiet(() => completeLeaderHandoff(old, next, undefined, undefined, deps))
    await quiet(() => completeLeaderHandoff(lead, fresh, undefined, undefined, deps))
    const w = await read(ws)
    expect(w.coordinatorSessionId).toBe(old)
    const rows = await readRegistry()
    expect(coordinatedBy((await readWorkstreams()).doc, rows, next)?.id).toBe(ws)
    expect(ledBy((await readWorkstreams()).doc, rows, fresh)?.id).toBe(ws)
    expect(workstreamLeaders(w, rows, hosted)).toMatchObject([{ id: fresh, ended: false }])
  })
})

describe('the briefing', () => {
  test('a coordinator successor gets the workstream and its running leaders; a leader, who to hand back to', async () => {
    const coordinator = await session('br-coord', 'coordinator')
    const lead = await session('br-lead', 'leader')
    const done = await session('br-done', 'leader')
    await patchSession(done, { endedAt: new Date().toISOString() })
    const ws = await workstream(coordinator, [lead, done])
    const base = { sessionId: 's', cwd: '/x' }
    const forCoordinator = contextText({ ...base, role: 'coordinator', ...(await workstreamBriefing('coordinator', { predecessorId: coordinator, cwd: '/w' }, backend)) })
    expect(forCoordinator).toContain(`You coordinate the workstream "ws ${ws}". Subject: the subject`)
    expect(forCoordinator).toContain('the instructions')
    expect(forCoordinator).toContain(`Its running leaders: conv-${lead} ("L ${lead}").`)
    const forLeader = contextText({ ...base, role: 'leader', parentId: 'previous-leader', ...(await workstreamBriefing('leader', { predecessorId: lead, cwd: '/w' }, backend)) })
    expect(forLeader).toContain(`is session conv-${coordinator}.`)
    expect(forLeader).not.toContain('previous-leader')
    expect(await workstreamBriefing('worker', { predecessorId: lead, cwd: '/w' }, backend)).toEqual({})
  })
})

describe('retirePredecessor for a coordinator', () => {
  test('only the coordinator it replaced in its own workstream', async () => {
    const retired: string[] = []
    const old = await session('rt-old', 'coordinator')
    const other = await session('rt-other', 'coordinator')
    const me = await session('rt-new', 'coordinator')
    await patchSession(old, { handoffTo: me })
    await workstream(me)
    await workstream(other)
    const rows = (await readRegistry()).map(r => ({ ...r, state: 'waiting', title: r.label ?? r.id }))
    const { defaultRoleDeps } = await import('./session-roles')
    const deps: RoleDeps = {
      ...(await defaultRoleDeps()),
      rows: async () => rows as never,
      taskOf: async () => undefined,
      leaveTeam: async () => true,
      replacesCoordinator,
      requestRetire: async id => { retired.push(id); return true },
      holdOf: async () => ({ state: 'none' }),
      prompt: async () => ({ ok: true }),
      rename: async () => ({ ok: true }),
      uiLang: async () => 'en',
    }
    const ask = (retirePredecessor: string) => roleOp(me, { ref: me, role: 'coordinator', retirePredecessor }, deps)
    expect(await ask(other)).toMatchObject({ retire: { ok: false, code: 'different_workstream' } })
    expect(retired).toEqual([])
    expect(await ask(old)).toMatchObject({ retire: { ok: true, id: old } })
    expect(retired).toEqual([old])
  })
})

test('recordLeader lists a leader once', async () => {
  const ws = await workstream(undefined)
  await recordLeader(ws, 'one')
  await recordLeader(ws, 'one')
  expect((await read(ws)).leaderSessionIds).toEqual(['one'])
})
