/**
 * `flowPolicyOp` through its two writing doors, `/api/flow-policy` and `agentop flow-policy`, over the real
 * preferences writer and workstream store in a temp directory. The MCP door is in `mcp/workstream-doors.test.ts`.
 */
import { afterAll, beforeEach, describe, expect, test } from 'bun:test'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { readPreferencesFrom, updatePreferencesAt } from '../preferences'
import { parseFlowPolicyArgs, runFlowPolicy } from './cli-flow-policy'
import { flowPolicyDeps, flowPolicyRoute, type FlowPolicyDeps } from './flow-policy-web'
import { roleSenderFromBody } from './session-roles'
import { mutateWorkstreams, readWorkstreams } from './workstream-store'

const base = mkdtempSync(join(tmpdir(), 'flow-policy-'))
const prefsFile = join(base, 'preferences.json')
const wsFile = join(base, 'workstreams.json')
afterAll(() => rmSync(base, { recursive: true, force: true }))

let deps: FlowPolicyDeps
beforeEach(() => {
  writeFileSync(prefsFile, JSON.stringify({ theme: 'dark' }))
  writeFileSync(wsFile, JSON.stringify({ version: 1, workstreams: [{
    id: 'w-alpha', name: 'Alpha', subject: '', repos: [], instructions: '', leaderSessionIds: [],
    policy: { note: 'kept' }, createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z',
  }] }))
  deps = flowPolicyDeps({
    readPreferences: () => readPreferencesFrom(prefsFile, null),
    updatePreferences: mutate => updatePreferencesAt(prefsFile, null, mutate),
  }, { readWorkstreams, mutateWorkstreams }, base)
})

const verify = async (id: unknown, token: unknown) => (token === 'good' ? id as string : null)
const route = (method: string, path: string, body?: unknown) =>
  flowPolicyRoute(method, new URL(`http://x${path}`), body, b => roleSenderFromBody(b, verify), deps)
const post = (body: Record<string, unknown>) => route('POST', '/api/flow-policy', body)
const files = () => readFileSync(prefsFile, 'utf8') + readFileSync(wsFile, 'utf8')

async function cli(argv: string[], caller: { id?: string; proven: boolean } = { proven: false }) {
  const out: string[] = []
  const code = await runFlowPolicy(argv, { out: l => out.push(l), err: l => out.push(l), caller: async () => caller, sender: roleSenderFromBody, deps })
  return { code, text: out.join('\n') }
}

describe('the person', () => {
  test('writes the global policy and a workstream one, and reads which layer answered', async () => {
    expect((await post({ patch: { specialists: 'loopwright', models: { worker: { harness: 'claude', model: 'haiku' } } } })).status).toBe(200)
    const out = await post({ workstream: 'Alpha', patch: { specialists: 'aipe' } })
    expect(out.status).toBe(200)
    expect(out.body.ok && out.body.workstream).toEqual({ id: 'w-alpha', name: 'Alpha', policy: { note: 'kept', specialists: 'aipe' } })
    expect(out.body.ok && out.body.resolved.policy.models.worker).toEqual({ harness: 'claude', model: 'haiku' })
    expect(out.body.ok && out.body.resolved.from).toMatchObject({ specialists: 'workstream', models: { worker: 'global' } })
    expect(JSON.parse(readFileSync(prefsFile, 'utf8'))).toMatchObject({ theme: 'dark', flowPolicy: { specialists: 'loopwright' } })
    const got = await route('GET', '/api/flow-policy?workstream=w-alpha')
    expect(got.body).toEqual(out.body)
  })

  test('removing the last value leaves no stored policy', async () => {
    await post({ patch: { report: 'only-blocked' } })
    await post({ patch: { report: null } })
    expect(JSON.parse(readFileSync(prefsFile, 'utf8'))).not.toHaveProperty('flowPolicy')
  })

  test('an invalid value, an unknown workstream and a bad request write nothing', async () => {
    const before = files()
    const cases: [Record<string, unknown>, number, string][] = [
      [{ patch: { report: 'loud' } }, 400, 'invalid_value'],
      [{ workstream: 'Alpha', patch: { specialists: 'me' } }, 400, 'invalid_value'],
      [{ workstream: 'nope', patch: { specialists: 'aipe' } }, 404, 'unknown_workstream'],
      [{ workstream: 3, patch: {} }, 400, 'bad_request'],
      [{}, 400, 'bad_request'],
    ]
    for (const [body, status, code] of cases) {
      const out = await post(body)
      expect([out.status, out.body.ok ? undefined : out.body.code]).toEqual([status, code])
    }
    expect((await route('POST', '/api/flow-policy', 'x')).status).toBe(400)
    expect((await route('PUT', '/api/flow-policy', {})).status).toBe(405)
    expect((await route('GET', '/api/flow-policy?workstream=nope')).status).toBe(404)
    expect(files()).toBe(before)
  })
})

describe('a session never writes it', () => {
  test('proven or not, by route and by CLI, global or per workstream: 403 and nothing written', async () => {
    const before = files()
    for (const workstream of [undefined, 'Alpha']) {
      for (const [token, code] of [['good', 'person_only'], ['forged', 'unverified_sender']] as const) {
        const out = await post({ patch: { specialists: 'aipe' }, session: { id: 's1', token }, ...(workstream ? { workstream } : {}) })
        expect([out.status, out.body.ok ? undefined : out.body.code]).toEqual([403, code])
      }
      for (const proven of [true, false]) {
        const out = await cli(['set', 'specialists', 'aipe', '--json', ...(workstream ? ['--workstream', workstream] : [])], { id: 's1', proven })
        expect(out.code).toBe(1)
        expect(JSON.parse(out.text).code).toBe(proven ? 'person_only' : 'unverified_sender')
      }
    }
    expect(files()).toBe(before)
  })

  test('a proven session may read it', async () => {
    expect((await cli(['show'], { id: 's1', proven: true })).code).toBe(0)
  })
})

describe('agentop flow-policy', () => {
  test('set, show with the layer of each value, unset', async () => {
    expect((await cli(['set', 'lead', '--harness', 'claude', '--model', 'opus', '--effort', 'high'])).code).toBe(0)
    expect((await cli(['set', 'max-sessions', '4'])).code).toBe(0)
    expect((await cli(['set', 'specialists', 'aipe', '--workstream', 'Alpha'])).code).toBe(0)
    const shown = await cli(['--workstream', 'Alpha'])
    expect(shown.text).toMatch(/lead +claude opus effort high +\[global\]/)
    expect(shown.text).toMatch(/worker +CLI default +\[default\]/)
    expect(shown.text).toMatch(/specialists +aipe +\[this workstream\]/)
    expect(shown.text).toMatch(/max sessions +4 +\[global\]/)
    expect((await cli(['unset', 'lead'])).text).toMatch(/lead +CLI default +\[default\]/)
  })

  test('says what was ignored in a stored file', async () => {
    writeFileSync(prefsFile, JSON.stringify({ flowPolicy: { report: 'loud' } }))
    expect((await cli([])).text).toContain('ignored, not a valid value: report [global]')
  })

  test('usage errors exit 2 and write nothing', async () => {
    const before = files()
    for (const argv of [['nope'], ['set'], ['set', 'boss'], ['set', 'worker'], ['set', 'worker', 'opus'], ['set', 'report'],
      ['set', 'report', 'result', '--model', 'x'], ['unset', 'worker', '--model', 'x'], ['show', 'worker'], ['--model'], ['--bad']]) {
      expect([argv, (await cli(argv)).code]).toEqual([argv, 2])
    }
    expect((await cli(['set', 'max-sessions', 'many'])).code).toBe(1)
    expect(files()).toBe(before)
    expect(parseFlowPolicyArgs(['help']).kind).toBe('help')
    expect((await cli(['--help'])).text).toContain('agentop flow-policy')
  })
})
