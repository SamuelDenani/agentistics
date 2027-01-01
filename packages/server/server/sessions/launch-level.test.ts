/**
 * The flow policy at the real doors: `agentop session` start and batch, and the control host the web and
 * the hand-off spawn through. The backend records the argv and launches nothing; stores live in the
 * test data directory. The order itself is pinned by `core/src/launchForLevel.test.ts`.
 */
import { afterAll, afterEach, beforeAll, describe, expect, setDefaultTimeout, test } from 'bun:test'
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createWorkstream, editWorkstream, modelsFor, type LaunchNotice } from '@agentistics/core'
import { batch, start } from './cli-session'
import { parseSessionArgs } from './cli-parse'
import { addSession, readRegistry } from './registry'
import { __setHarnessAgentsReaderForTest } from './harness-agents-io'
import { __setSessionBackendForTest } from './index'
import { resetHarnessAvailability } from './harness-available'
import { ensureSpawnRole } from './session-roles'
import { coordinatedBy, ledBy, mutateWorkstreams, newWorkstreamId, readWorkstreams, recordLeader } from './workstream-store'
import { launchAtLevel, launchNoticeText, type LaunchLevelDeps } from './launch-level'
import { planSpawn } from './spawn-spec'
import { createControlHost } from '../cli-start'
import type { ModelCatalog } from '../model-catalog'
import { addSubtask, createTask } from './task-web'
import { updatePreferences } from '../preferences'
import { isolateAgentEnv } from './agent-env.testing'
import type { ManagedSession, SessionBackend } from './types'

isolateAgentEnv()
// A door start waits for the pane to settle and reads the machine; bun's 5s is not enough on a busy one.
setDefaultTimeout(60_000)
const stubBin = mkdtempSync(join(tmpdir(), 'level-bin-'))
const pathBefore = process.env.PATH
beforeAll(() => {
  __setHarnessAgentsReaderForTest(async () => [])
  writeFileSync(join(stubBin, 'claude'), '#!/bin/sh\nexit 0\n')
  chmodSync(join(stubBin, 'claude'), 0o755)
  process.env.PATH = `${stubBin}:${pathBefore ?? ''}`
  resetHarnessAvailability()
})
afterAll(() => {
  __setHarnessAgentsReaderForTest(null)
  if (pathBefore === undefined) delete process.env.PATH; else process.env.PATH = pathBefore
  resetHarnessAvailability()
  rmSync(stubBin, { recursive: true, force: true })
})
afterEach(async () => {
  __setSessionBackendForTest(null)
  await updatePreferences(() => ({ flowPolicy: undefined }))
})

const hosted = new Set<string>()
function recorder() {
  const argv: string[][] = []
  const backend = {
    id: 'tmux', unavailable: async () => undefined,
    list: async () => [...hosted].map(id => ({ id, alive: true, attached: false, createdMs: 0, lastActivityMs: 0 })),
    spawn: async (r: { id: string; argv: string[] }) => { argv.push(r.argv); hosted.add(r.id) },
    capture: async () => [], kill: async (id: string) => hosted.delete(id), detachHint: async () => 'C-b d',
    attachCommand: (id: string) => ['true', id],
  } as unknown as SessionBackend
  __setSessionBackendForTest(backend)
  return { argv, backend }
}
const flag = (argv: readonly string[], name: string) => (argv.includes(name) ? argv[argv.indexOf(name) + 1] : undefined)

async function quiet<T>(fn: () => Promise<T>): Promise<{ result: T; errors: string }> {
  const log = console.log, err = console.error, errors: string[] = []
  console.log = () => {}; console.error = (...a: unknown[]) => { errors.push(a.join(' ')) }
  try { return { result: await fn(), errors: errors.join('\n') } } finally { console.log = log; console.error = err }
}

async function cli(args: string[], from?: string) {
  if (from) process.env.AGENTOP_MANAGED_ID = from; else delete process.env.AGENTOP_MANAGED_ID
  const { argv, backend } = recorder()
  const cmd = parseSessionArgs(args)
  if (cmd.kind !== 'start' && cmd.kind !== 'batch') throw new Error(JSON.stringify(cmd))
  const run = cmd.kind === 'batch'
    ? () => batch(cmd, backend, { provesCaller: async () => true })
    : () => start(cmd, backend, { settleMs: 30, provesCaller: async () => true })
  return { ...await quiet(run), argv }
}

async function workstream(policy: Record<string, unknown>): Promise<string> {
  const id = newWorkstreamId()
  await mutateWorkstreams(doc => createWorkstream(doc, { name: `level ${id}` }, id, new Date().toISOString()))
  const r = await mutateWorkstreams(doc => editWorkstream(doc, id, { policy }, new Date().toISOString()))
  if (!r.ok) throw new Error(r.error)
  return id
}

/** A running leader listed in a workstream with `policy`. */
async function leader(id: string, policy: Record<string, unknown>): Promise<string> {
  await addSession({ id, harness: 'claude', cwd: process.cwd(), createdAt: new Date().toISOString(), conversationId: `conv-${id}` } as ManagedSession)
  await ensureSpawnRole([`conv-${id}`, id], 'leader')
  hosted.add(id)
  await recordLeader(await workstream(policy), id)
  return id
}

const setGlobal = (models: Record<string, unknown>) => updatePreferences(() => ({ flowPolicy: { models } }))
const coordinator = async (...extra: string[]) => cli(['claude', '--bg', '--force', '--cwd', process.cwd(), '-p', 'x',
  '--role', 'coordinator', '--workstream', await workstream({}), ...extra])

describe('agentop session start', () => {
  test('with no policy the CLI gets no model and no effort, as before', async () => {
    const out = await coordinator()
    expect(out.result).toBe(0)
    expect(out.argv).toHaveLength(1)
    expect(out.argv[0]).not.toContain('--model')
    expect(out.argv[0]).not.toContain('--effort')
  })

  test('the level of the role gets the configured model, and the command still wins', async () => {
    await setGlobal({ coordinator: { model: 'opus', effort: 'high' }, worker: { model: 'haiku' } })
    const plain = await coordinator()
    expect([flag(plain.argv[0]!, '--model'), flag(plain.argv[0]!, '--effort')]).toEqual(['opus', 'high'])
    expect((await readRegistry()).at(-1)).toMatchObject({ model: 'opus', effort: 'high' })
    const stated = await coordinator('--model', 'sonnet')
    expect([flag(stated.argv[0]!, '--model'), flag(stated.argv[0]!, '--effort')]).toEqual(['sonnet', undefined])
  })

  test('a choice it cannot apply starts on the CLI default and says so', async () => {
    await setGlobal({ coordinator: { harness: 'codex', model: 'gpt-5' } })
    const out = await coordinator()
    expect(out.result).toBe(0)
    expect(out.argv[0]).not.toContain('--model')
    expect(out.errors).toContain('Configured for coordinator: model "gpt-5" (global policy)')
  })
})

describe('the workstream of the caller', () => {
  test('a batch from a leader takes the worker level of its workstream over the global one', async () => {
    await setGlobal({ worker: { model: 'haiku' } })
    const from = await leader('level-batch-lead', { models: { worker: { model: 'opus' } } })
    const task = (await createTask({ title: 'level batch' }))!
    const piece = (await addSubtask(task.id, 'piece'))!
    const out = await cli(['batch', '--task', task.id, '--subtask', piece, '--force', '--shared-cwd', '--session', 'claude: a', '--session', 'claude: b'], from)
    expect(out.result).toBe(0)
    expect(out.argv.map(a => flag(a, '--model'))).toEqual(['opus', 'opus'])
  })

  test('the host door the web and hand-off use applies it, and reports what it could not', async () => {
    delete process.env.AGENTOP_MANAGED_ID
    await setGlobal({ worker: { harness: 'codex', model: 'gpt-5' } })
    const parent = await leader('level-web-lead', { models: { worker: { effort: 'low' } } })
    const { argv } = recorder()
    const host = createControlHost('pt', { suspend: async (f: () => unknown) => f() } as never)
    const spawn = (extra: Record<string, unknown>) => quiet(() => host.spawnSession!({ harness: 'claude', cwd: stubBin, attach: false, origin: 'web', force: true, parentSessionId: parent, parentVerified: true, ...extra }))
    const own = (await spawn({})).result
    expect([own.ok, own.message]).toEqual([true, expect.any(String)])
    expect(flag(argv[0]!, '--effort')).toBe('low')
    expect(own.launchNotices).toBeUndefined()
    await leader('level-web-lead-2', {})
    const other = (await spawn({ parentSessionId: 'level-web-lead-2' })).result
    expect(argv[1]).not.toContain('--model')
    expect(other.launchNotices?.map(n => n.reason)).toEqual(['other-harness'])
    expect(other.message).toContain('Configurado para worker: modelo "gpt-5" (política global)')
  })
})

describe('launchAtLevel', () => {
  let asked = 0
  const listed = (source: 'cli' | 'table'): ModelCatalog => ({ models: [{ ...modelsFor('claude')[0]!, id: 'opus' }], source, freeText: source === 'table' })
  const deps = (over: Partial<LaunchLevelDeps> = {}): LaunchLevelDeps => ({
    prefs: { readPreferences: async () => ({ flowPolicy: { models: { worker: { model: 'gone' } } } }) as never },
    workstreams: { readWorkstreams, ledBy, coordinatedBy },
    registry: { readRegistry },
    catalog: { modelCatalog: async () => { asked++; return listed('cli') } },
    planSpawn,
    ...over,
  })
  const req = { harness: 'claude' as const, cwd: process.cwd(), role: 'worker' as const, explicit: {} }

  test('no role, no policy for the level or a stated model: no model list is asked for', async () => {
    asked = 0
    expect(await launchAtLevel(deps(), { ...req, role: undefined })).toEqual({ notices: [] })
    expect(await launchAtLevel(deps(), { ...req, role: 'leader' })).toEqual({ notices: [] })
    expect(await launchAtLevel(deps(), { ...req, explicit: { model: 'x' } })).toEqual({ model: 'x', notices: [] })
    expect(asked).toBe(0)
  })

  test('only the CLI\'s own list says a model is not offered', async () => {
    expect((await launchAtLevel(deps(), req)).notices.map(n => n.reason)).toEqual(['not-offered'])
    const table = deps({ catalog: { modelCatalog: async () => listed('table') } })
    expect(await launchAtLevel(table, req)).toEqual({ model: 'gone', notices: [] })
  })

  test('a store that cannot be read never stops the start', async () => {
    const broken = deps({ prefs: { readPreferences: async () => { throw new Error('unreadable') } } })
    const { result, errors } = await quiet(() => launchAtLevel(broken, { ...req, explicit: { effort: 'low' } }))
    expect(result).toEqual({ effort: 'low', notices: [] })
    expect(errors).toContain('unreadable')
  })

  test('the sentence names what was configured, the layer and what is used', () => {
    const n: LaunchNotice = { level: 'lead', layer: 'workstream', field: 'effort', configured: 'max', used: 'cli-default', reason: 'not-supported' }
    expect(launchNoticeText(n, 'codex', 'en')).toBe('Configured for lead: effort "max" (workstream policy); Codex does not take it. Used: the CLI default.')
    expect(launchNoticeText(n, 'codex', 'pt')).toContain('Usado: o padrão da CLI.')
  })
})
