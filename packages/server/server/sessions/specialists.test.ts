/**
 * AIPE specialists: the leader's paragraph, and the agents a fake `aipe` opens through the real `agentop session
 * batch` and `rename`. The fake `agentop` on PATH hands its argv back to this process, so no test touches tmux.
 */
import { afterAll, afterEach, beforeAll, describe, expect, setDefaultTimeout, spyOn, test } from 'bun:test'
import { chmodSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { createWorkstream, type SessionRole } from '@agentistics/core'
import { batch, runSession, start } from './cli-session'
import { parseSessionArgs } from './cli-parse'
import { AIPE_AGENT_LINE, AIPE_LEADER_LINE, contextText, type ContextInput } from './agentistics-context'
import { defaultMessageDeps, resetMessageRateLimit, sendSessionMessage, type MessageDeps } from './session-message'
import { addSession, patchSession, readRegistry } from './registry'
import { inheritedLeads } from './leader-succession'
import { __setHarnessAgentsReaderForTest } from './harness-agents-io'
import { __setSessionBackendForTest } from './index'
import { resetHarnessAvailability } from './harness-available'
import { ensureSpawnRole, storedRoleFor } from './session-roles'
import { mutateWorkstreams, newWorkstreamId, workstreamBriefing } from './workstream-store'
import { asksForAipe, specialistSourceOfTask } from './specialists'
import { openTaskStore } from './task-source'
import { updatePreferences } from '../preferences'
import { resetHostWhich, restoreHostWhich, setHostWhichForTests } from '../host-which'
import { isolateAgentEnv } from './agent-env.testing'
import type { ManagedSession, SessionBackend } from './types'

isolateAgentEnv()
setDefaultTimeout(120_000)

const bin = realpathSync(mkdtempSync(join(tmpdir(), 'specialists-bin-')))
const pathBefore = process.env.PATH

/** The fake `aipe session dispatch --journey <id>`: one `agentop session batch`, then one `rename` per agent. */
const FAKE_AIPE = `#!${process.execPath}
const args = process.argv.slice(2)
const journey = args[args.indexOf('--journey') + 1]
const agents = JSON.parse(process.env.FAKE_AIPE_AGENTS)
const run = argv => {
  // By path: a briefing puts the user's bin directories first on PATH, where a real agentop may live.
  const r = Bun.spawnSync([import.meta.dir + '/agentop', ...argv])
  if (r.exitCode !== 0) { console.error(r.stderr.toString() + r.stdout.toString()); process.exit(1) }
  return r.stdout.toString()
}
const out = run(['session', 'batch', '--task', 'aipe/' + journey, '--json',
  ...agents.flatMap(a => ['--session', 'claude@' + a.cwd + ': build the piece of ' + a.name])])
const { started } = JSON.parse(out)
for (const a of agents) run(['session', 'rename', started.find(s => s.cwd === a.cwd).id, a.name])
`
const FAKE_AGENTOP = `#!${process.execPath}
const r = await fetch(process.env.FAKE_AGENTOP_URL, { method: 'POST', body: JSON.stringify({ argv: process.argv.slice(2), caller: process.env.AGENTOP_MANAGED_ID }) })
const { code, stdout, stderr } = await r.json()
process.stdout.write(stdout); process.stderr.write(stderr); process.exit(code)
`

const hosted = new Set<string>()
const spawned = new Map<string, string>()
const backend = {
  id: 'tmux', unavailable: async () => undefined,
  list: async () => [...hosted].map(id => ({ id, alive: true, attached: false, createdMs: 0, lastActivityMs: 0 })),
  spawn: async (r: { id: string }) => { hosted.add(r.id); spawned.set(r.id, JSON.stringify(r)) },
  capture: async () => [], sendText: async () => true, sendKey: async () => true,
  kill: async (id: string) => hosted.delete(id),
} as unknown as SessionBackend

beforeAll(() => {
  __setHarnessAgentsReaderForTest(async () => [])
  for (const [name, text] of Object.entries({ claude: '#!/bin/sh\nexit 0\n', aipe: FAKE_AIPE, agentop: FAKE_AGENTOP })) {
    writeFileSync(join(bin, name), text)
    chmodSync(join(bin, name), 0o755)
  }
  process.env.PATH = `${bin}:${pathBefore ?? ''}`
  resetHarnessAvailability(); resetHostWhich()
})
afterAll(() => {
  __setHarnessAgentsReaderForTest(null); __setSessionBackendForTest(null)
  if (pathBefore === undefined) delete process.env.PATH; else process.env.PATH = pathBefore
  resetHarnessAvailability(); resetHostWhich()
  rmSync(bin, { recursive: true, force: true })
})
afterEach(async () => {
  __setSessionBackendForTest(null); restoreHostWhich()
  await updatePreferences(() => ({ flowPolicy: undefined }))
})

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

async function workstream(coordinator: string, policy: Record<string, unknown>, leaders: string[] = []): Promise<string> {
  const id = newWorkstreamId()
  const r = await mutateWorkstreams(doc => {
    const made = createWorkstream(doc, { name: `ws ${id}`, policy }, id, new Date().toISOString())
    if (!made.ok) return made
    const workstream = { ...made.workstream, coordinatorSessionId: coordinator, leaderSessionIds: leaders }
    return { ok: true, doc: { ...made.doc, workstreams: made.doc.workstreams.map(w => (w.id === id ? workstream : w)) }, workstream }
  })
  if (!r.ok) throw new Error(r.error)
  return id
}

/** The message door with the real registry and board; only the fleet read and the typing are stood in. */
async function messageDeps(typed: { to: string; text: string }[]): Promise<MessageDeps> {
  return {
    ...await defaultMessageDeps(),
    rows: async () => (await readRegistry()).filter(r => hosted.has(r.id)).map(r => ({ id: r.id, ...(r.conversationId ? { conversationId: r.conversationId } : {}) })) as never,
    prompt: async (to, text) => { typed.push({ to, text }); return { ok: true } },
    handbackEvent: async () => {},
    stampProvenance: async () => {},
  }
}

/** Runs `agentop session <args>` as `caller`, and returns the one row it added. */
async function startAs(caller: string, args: string[]): Promise<ManagedSession> {
  process.env.AGENTOP_MANAGED_ID = caller
  __setSessionBackendForTest(backend)
  const cmd = parseSessionArgs(['claude', '--bg', '--force', '--cwd', process.cwd(), '-p', 'x', ...args])
  if (cmd.kind !== 'start') throw new Error('not a start')
  const before = new Set((await readRegistry()).map(r => r.id))
  expect(await quiet(() => start(cmd, backend, { settleMs: 30, provesCaller: async () => true, handoffGate: async () => ({ ok: true }) }))).toBe(0)
  return (await readRegistry()).find(r => !before.has(r.id))!
}

/** `aipe session dispatch` as `leader`, answering its `agentop` calls in this process. */
async function dispatch(leader: string, journey: string, names: string[]): Promise<ManagedSession[]> {
  const agents = names.map(name => ({ name, cwd: mkdtempSync(join(bin, 'worktree-')) }))
  const agentop = Bun.serve({
    port: 0,
    async fetch(req) {
      const { argv, caller } = await req.json() as { argv: string[]; caller: string }
      process.env.AGENTOP_MANAGED_ID = caller
      __setSessionBackendForTest(backend)
      const out: string[] = [], err: string[] = []
      const log = console.log, error = console.error
      console.log = (...a) => { out.push(a.join(' ')) }; console.error = (...a) => { err.push(a.join(' ')) }
      try {
        const cmd = parseSessionArgs(argv.slice(1))
        const code = cmd.kind === 'batch'
          ? await batch({ ...cmd, force: true }, backend, { provesCaller: async () => true })
          : await runSession(argv.slice(1))
        return Response.json({ code, stdout: out.join('\n'), stderr: err.join('\n') })
      } finally { console.log = log; console.error = error }
    },
  })
  try {
    const child = Bun.spawn([join(bin, 'aipe'), 'session', 'dispatch', '--journey', journey], {
      env: { ...process.env, AGENTOP_MANAGED_ID: leader, FAKE_AIPE_AGENTS: JSON.stringify(agents), FAKE_AGENTOP_URL: agentop.url.href },
      stdout: 'pipe', stderr: 'pipe',
    })
    const [code, stderr] = await Promise.all([child.exited, new Response(child.stderr).text()])
    expect([code, stderr]).toEqual([0, ''])
  } finally { await agentop.stop(true) }
  const rows = await readRegistry()
  return agents.map(a => rows.find(r => r.cwd === a.cwd)!)
}

const BASE: ContextInput = { sessionId: 's1', cwd: '/w', now: 0, role: 'leader', coordinator: { id: 'c1', workstream: 'W' } }

describe('the leader paragraph', () => {
  test('only a resolved `specialists: aipe` asks for AIPE', () => {
    const own = [{ specialists: 'aipe' }, { specialists: 'loopwright' }, { specialists: 'none' }, {}]
    expect(own.map(p => asksForAipe(undefined, p))).toEqual([true, false, false, false])
    // The global policy answers only where the workstream says nothing valid.
    expect(own.map(p => asksForAipe({ specialists: 'aipe' }, p))).toEqual([true, false, false, true])
    expect(asksForAipe({ specialists: 'aipe' }, { specialists: 'bogus' })).toBe(true)
  })

  test('only a task titled `aipe/<journey>` is AIPE\'s', () => {
    expect(['aipe/j-1', 'aipe/', 'aipe', 'my aipe/j-1', '', undefined].map(specialistSourceOfTask)).toEqual(['aipe', null, null, null, null, null])
  })

  test('is one added line, and only for a leader', () => {
    const without = contextText(BASE).split('\n')
    const lines = contextText({ ...BASE, specialists: 'aipe' }).split('\n')
    expect(lines.filter(l => l !== AIPE_LEADER_LINE)).toEqual(without)
    expect(lines.length).toBe(without.length + 1)
    expect(contextText({ ...BASE, role: 'worker', specialists: 'aipe' })).not.toContain(AIPE_LEADER_LINE)
    for (const part of ['kind: question', '`aipe journey spec --approve --journey <id>`', '`aipe session dispatch --journey <id>`', '`aipe session collect --journey <id>`', 'Never name the person as the approver']) {
      expect(AIPE_LEADER_LINE).toContain(part)
    }
  })

  test('only a worker on an `aipe/<journey>` task is asked for a handback on top of the usual report', () => {
    const agent: ContextInput = { sessionId: 's1', cwd: '/w', now: 0, role: 'worker', taskId: 't1', taskTitle: 'aipe/j-1', parentId: 'l1' }
    const lines = contextText(agent).split('\n')
    expect(lines.filter(l => l === AIPE_AGENT_LINE)).toHaveLength(1)
    for (const other of [{ taskTitle: 'plain work' }, { role: 'leader' as const }]) expect(contextText({ ...agent, ...other })).not.toContain(AIPE_AGENT_LINE)
    for (const part of ['kind: handback', 'status, the PR link and the evidence', 'blocked or escalated', 'kind: block']) expect(AIPE_AGENT_LINE).toContain(part)
    expect(AIPE_LEADER_LINE).toContain('if one stops without sending it, run `aipe session collect`')
  })

  test('other leaders of a workstream are told exactly what they were told before', async () => {
    const coordinator = await session('other-coord', 'coordinator')
    for (const policy of [{}, { specialists: 'none' }, { specialists: 'loopwright' }]) {
      const leader = await session(`other-${policy.specialists ?? 'unset'}`, 'leader')
      await workstream(coordinator, policy, [leader])
      expect(await workstreamBriefing('leader', { predecessorId: leader }, backend))
        .toEqual({ coordinator: { id: `conv-${coordinator}`, workstream: expect.any(String) } })
    }
  })

  test('the global policy reaches a workstream that names none, and the workstream can refuse it', async () => {
    await updatePreferences(() => ({ flowPolicy: { specialists: 'aipe' } }))
    const coordinator = await session('global-coord', 'coordinator')
    for (const [name, policy, told] of [['global-unset', {}, 'aipe'], ['global-none', { specialists: 'none' }, undefined]] as const) {
      const leader = await session(name, 'leader')
      await workstream(coordinator, policy, [leader])
      expect((await workstreamBriefing('leader', { predecessorId: leader }, backend)).specialists).toBe(told)
    }
  })

  test('without `aipe` on PATH it is left out and the start says why', async () => {
    const coordinator = await session('missing-coord', 'coordinator')
    const leader = await session('missing-lead', 'leader')
    await workstream(coordinator, { specialists: 'aipe' }, [leader])
    setHostWhichForTests({ search: () => null })
    resetHostWhich()
    const error = spyOn(console, 'error').mockImplementation(() => {})
    try {
      const told = await workstreamBriefing('leader', { predecessorId: leader }, backend)
      expect(told).toEqual({ coordinator: { id: `conv-${coordinator}`, workstream: expect.any(String) } })
      expect(error.mock.calls).toEqual([['specialists: unavailable (`aipe` is not on PATH)']])
    } finally { error.mockRestore() }
  })
})

test('agents dispatched by a fake `aipe` are the leader\'s workers, and hand back to its successor', async () => {
  const coordinator = await session('e2e-coord', 'coordinator')
  const ws = await workstream(coordinator, { specialists: 'aipe' })
  const leader = await startAs(coordinator, ['--role', 'leader', '--workstream', ws])
  expect(spawned.get(leader.id)).toContain('aipe session dispatch --journey')

  const agents = await dispatch(leader.id, 'j-1', ['Skyler', 'Jesse'])
  const task = (await openTaskStore().read()).tasks.find(t => t.title === 'aipe/j-1')!
  for (const [i, agent] of agents.entries()) {
    expect(agent.parentSessionId).toBe(leader.id)
    expect(await storedRoleFor([agent.conversationId, agent.id])).toBe('worker')
    expect(agent.label).toBe(['Skyler', 'Jesse'][i]!)
    expect(agent.taskId).toBe(task.id)
    expect(spawned.get(agent.id)).toContain('AIPE opened you for your leader')
  }
  // Each agent is on a subtask of its own, never on the task itself.
  const subtasks = (await openTaskStore().read()).subtasks.filter(s => s.taskId === task.id)
  expect(agents.map(a => subtasks.find(s => s.id === a.subtaskId)?.title)).toEqual(agents.map(a => basename(a.cwd)))

  const next = await startAs(leader.id, ['--handoff'])
  expect(spawned.get(next.id)).toContain('aipe session dispatch --journey')
  await patchSession(leader.id, { endedAt: new Date().toISOString() })
  hosted.delete(leader.id)
  const rows = await readRegistry()
  expect(agents.map(a => rows.find(r => r.id === a.id)!.parentSessionId)).toEqual([next.id, next.id])
  expect(inheritedLeads(rows, new Set([next.id])).get(next.id)).toContain(task.id)

  // The agents were told the old leader's id: their result still reaches the successor.
  const typed: { to: string; text: string }[] = []
  const deps = await messageDeps(typed)
  resetMessageRateLimit()
  for (const [agent, kind] of [[agents[0]!, 'handback'], [agents[1]!, 'block']] as const) {
    const body = `status of ${agent.label}: ${kind}`
    const sent = await sendSessionMessage(agent.id, { to: leader.conversationId!, kind, body }, deps)
    expect(sent).toMatchObject({ ok: true, to: next.id, mirrored: true })
    expect(typed.at(-1)).toEqual({ to: next.id, text: `[from session ${agent.id} · ${kind}]\n${body}` })
    // The board comment is the agent's own, on its subtask: the board names it by that session's title.
    const comment = (await openTaskStore().read()).comments.find(c => c.body === body)!
    expect(comment).toMatchObject({ taskId: task.id, subtaskId: agent.subtaskId, sessionId: agent.id, kind })
    expect((await readRegistry()).find(r => r.id === comment.sessionId)!.label).toBe(agent.label)
  }
})

test('a leader\'s batch on any other task still needs a subtask', async () => {
  const leader = await session('plain-lead', 'leader')
  process.env.AGENTOP_MANAGED_ID = leader
  const cmd = parseSessionArgs(['batch', '--task', 'plain work', '--force', '--session', `claude@${mkdtempSync(join(bin, 'worktree-'))}: x`])
  if (cmd.kind !== 'batch') throw new Error('not a batch')
  const before = (await readRegistry()).length
  expect(await quiet(() => batch(cmd, backend, { provesCaller: async () => true }))).toBe(1)
  expect((await readRegistry()).length).toBe(before)
})

test('a leader a coordinator opens by batch gets the paragraph too', async () => {
  const coordinator = await session('batch-coord', 'coordinator')
  await workstream(coordinator, { specialists: 'aipe' })
  process.env.AGENTOP_MANAGED_ID = coordinator
  const cmd = parseSessionArgs(['batch', '--task', 'ws work', '--force', '--role', 'leader', '--session', `claude@${mkdtempSync(join(bin, 'worktree-'))}: x`])
  if (cmd.kind !== 'batch') throw new Error('not a batch')
  const before = new Set((await readRegistry()).map(r => r.id))
  __setSessionBackendForTest(backend)
  expect(await quiet(() => batch(cmd, backend, { provesCaller: async () => true }))).toBe(0)
  const leader = (await readRegistry()).find(r => !before.has(r.id))!
  expect(spawned.get(leader.id)).toContain('aipe session dispatch --journey')
})

test('a batch-opened leader gets the paragraph from the global policy', async () => {
  await updatePreferences(() => ({ flowPolicy: { specialists: 'aipe' } }))
  const coordinator = await session('global-batch-coord', 'coordinator')
  await workstream(coordinator, {})
  process.env.AGENTOP_MANAGED_ID = coordinator
  const cmd = parseSessionArgs(['batch', '--task', 'global ws work', '--force', '--role', 'leader', '--session', `claude@${mkdtempSync(join(bin, 'worktree-'))}: x`])
  if (cmd.kind !== 'batch') throw new Error('not a batch')
  const before = new Set((await readRegistry()).map(r => r.id))
  __setSessionBackendForTest(backend)
  expect(await quiet(() => batch(cmd, backend, { provesCaller: async () => true }))).toBe(0)
  const leader = (await readRegistry()).find(r => !before.has(r.id))!
  expect(spawned.get(leader.id)).toContain('aipe session dispatch --journey')
})
