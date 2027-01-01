/**
 * ONE table of cases through the three doors of `workstreamOp`: the CLI, `/api/workstreams` and the
 * MCP tools (the real MCP process against the real route). Each case must answer the same body.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import { gitTestEnv } from '../core/src/gitTestEnv'
import { runWorkstream } from '../server/server/sessions/cli-workstream'
import { workstreamRoute, type WorkstreamDeps } from '../server/server/sessions/workstream-web'
import { sessionProofToken } from './session-proof'

const KEY = Buffer.alloc(32, 7) // a throwaway test key, not a credential
const COORD = 'agentop-coord', LEADER = 'agentop-leader', WORKER = 'agentop-worker', OTHER = 'agentop-other'
const SESSIONS = [COORD, LEADER, WORKER, OTHER]

const base = mkdtempSync(join(tmpdir(), 'ws-doors-'))
const data = join(base, 'data')
const file = join(data, 'workstreams.json')
let running = new Set(SESSIONS)
const deps: WorkstreamDeps = {
  dataDir: data,
  rows: async () => SESSIONS.map(id => ({ id, label: `title of ${id}` })),
  live: async () => running,
  newId: () => 'w-new',
}
const verify = async (id: unknown, token: unknown) => (typeof id === 'string' && token === sessionProofToken(KEY, id) ? id : null)

const stored = (id: string, name: string, extra: Record<string, unknown>) => ({
  id, name, subject: 'subject', repos: ['o/r'], instructions: 'instructions', leaderSessionIds: [], policy: {},
  createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z', ...extra,
})
const SEED = JSON.stringify({ version: 1, workstreams: [
  stored('w-alpha', 'Alpha', { coordinatorSessionId: COORD, leaderSessionIds: [LEADER] }),
  stored('w-beta', 'Beta', { coordinatorSessionId: OTHER }),
  stored('w-old', 'Old', { archivedAt: '2026-01-02T00:00:00.000Z' }),
] })
const seed = () => { running = new Set(SESSIONS); writeFileSync(file, SEED) }

/** The timestamps are the clock's, not the door's. */
const comparable = (body: unknown) => JSON.parse(JSON.stringify(body, (k, v) => (k === 'updatedAt' || k === 'createdAt' ? undefined : v)))

/** `null` = the person. `unproven` claims a session and cannot prove it. */
type Sender = string | null
const UNPROVEN = 'agentop-unproven'

async function viaRoute(sender: Sender, method: string, path: string, body?: Record<string, unknown>) {
  const session = sender === null ? {} : { session: { id: sender, token: sender === UNPROVEN ? 'forged' : sessionProofToken(KEY, sender) } }
  return workstreamRoute(method, new URL(`http://x${path}`), method === 'GET' ? undefined : { ...body, ...session }, verify, deps)
}

async function viaCli(sender: Sender, argv: string[]) {
  const out: string[] = []
  const code = await runWorkstream([...argv, '--json'], {
    out: l => out.push(l), err: l => out.push(l), deps: async () => deps,
    caller: async () => (sender === null ? { proven: false } : { id: sender, proven: sender !== UNPROVEN }),
  })
  return { code, body: JSON.parse(out.join('\n')) as unknown }
}

let api: ReturnType<typeof Bun.serve>
const clients = new Map<string, Client>()

beforeAll(async () => {
  mkdirSync(data, { recursive: true })
  api = Bun.serve({
    hostname: '127.0.0.1', port: 0,
    fetch: async req => {
      const url = new URL(req.url)
      if (!url.pathname.startsWith('/api/workstreams')) return Response.json({}, { status: 404 })
      const out = await workstreamRoute(req.method, url, await req.json().catch(() => null), verify, deps)
      return Response.json(out.body, { status: out.status })
    },
  })
  for (const sender of [...SESSIONS, UNPROVEN]) {
    const dir = join(base, sender)
    mkdirSync(dir)
    // The unproven one holds a key the server does not: its token cannot verify.
    writeFileSync(join(dir, 'session-identity.key'), (sender === UNPROVEN ? Buffer.alloc(32, 1) : KEY).toString('hex'))
    const client = new Client({ name: 'ws-doors', version: '1' })
    await client.connect(new StdioClientTransport({
      command: process.execPath, args: [join(import.meta.dir, 'agentistics-mcp.ts')], stderr: 'pipe',
      env: { ...gitTestEnv(), HOME: dir, AGENTISTICS_DIR: dir, AGENTOP_MANAGED_ID: sender, AGENTISTICS_API: `http://127.0.0.1:${api.port}` } as Record<string, string>,
    }))
    clients.set(sender, client)
  }
}, 60_000)

afterAll(async () => {
  for (const c of clients.values()) await c.close()
  api?.stop(true)
  rmSync(base, { recursive: true, force: true })
})

async function viaMcp(sender: string, name: string, args: Record<string, unknown>) {
  const out = await clients.get(sender)!.callTool({ name, arguments: args })
  const [first] = out.content as { text: string }[]
  return { isError: out.isError === true, body: JSON.parse(first!.text) as unknown }
}

interface Case {
  what: string
  sender: Sender
  cli: string[]
  route: [method: string, path: string, body?: Record<string, unknown>]
  /** Absent = the MCP has no tool for it (a session may never do it). */
  mcp?: [tool: string, args: Record<string, unknown>]
  status: number
  code?: string
}

const read = (args: Record<string, unknown>): Case['mcp'] => ['agentistics_workstreams', args]
const edit = (args: Record<string, unknown>): Case['mcp'] => ['agentistics_workstream_edit', args]
const editCase = (what: string, sender: Sender, field: 'subject' | 'instructions', status: number, code?: string): Case => ({
  what, sender, status, ...(code ? { code } : {}),
  cli: ['edit', 'Alpha', `--${field}`, 'new text'],
  route: ['POST', '/api/workstreams/Alpha', { [field]: 'new text' }],
  mcp: edit({ ref: 'Alpha', [field]: 'new text' }),
})

const CASES: Case[] = [
  { what: 'list', sender: WORKER, cli: ['ls'], route: ['POST', '/api/workstreams', { op: 'list' }], mcp: read({}), status: 200 },
  { what: 'list with the archived', sender: WORKER, cli: ['ls', '--all'], route: ['POST', '/api/workstreams', { op: 'list', all: true }], mcp: read({ all: true }), status: 200 },
  { what: 'show another workstream', sender: LEADER, cli: ['show', 'Beta'], route: ['POST', '/api/workstreams/Beta', { op: 'show' }], mcp: read({ ref: 'Beta' }), status: 200 },
  { what: 'show nothing', sender: COORD, cli: ['show', 'nope'], route: ['POST', '/api/workstreams/nope', { op: 'show' }], mcp: read({ ref: 'nope' }), status: 404, code: 'unknown_workstream' },
  editCase('its coordinator edits the subject', COORD, 'subject', 200),
  editCase('its coordinator edits the instructions', COORD, 'instructions', 200),
  editCase('a worker edits', WORKER, 'subject', 403, 'not_coordinator'),
  editCase('its leader edits', LEADER, 'instructions', 403, 'not_coordinator'),
  editCase('another workstream\'s coordinator edits', OTHER, 'subject', 403, 'not_coordinator'),
  editCase('an unproven session edits', UNPROVEN, 'subject', 403, 'unverified_sender'),
  { what: 'an unproven session reads', sender: UNPROVEN, cli: ['ls'], route: ['POST', '/api/workstreams', { op: 'list' }], mcp: read({}), status: 403, code: 'unverified_sender' },
  { what: 'the coordinator renames', sender: COORD, cli: ['edit', 'Alpha', '--name', 'Mine'], route: ['POST', '/api/workstreams/Alpha', { name: 'Mine' }], status: 403, code: 'person_only' },
  { what: 'the coordinator changes repositories', sender: COORD, cli: ['edit', 'Alpha', '--repo', 'a/b'], route: ['POST', '/api/workstreams/Alpha', { repos: ['a/b'] }], status: 403, code: 'person_only' },
  { what: 'a session creates', sender: COORD, cli: ['new', 'Gamma'], route: ['POST', '/api/workstreams', { name: 'Gamma' }], status: 403, code: 'person_only' },
  { what: 'a session archives', sender: COORD, cli: ['archive', 'Alpha'], route: ['POST', '/api/workstreams/Alpha', { op: 'archive' }], status: 403, code: 'person_only' },
  { what: 'a session restores', sender: COORD, cli: ['restore', 'Old'], route: ['POST', '/api/workstreams/Old', { op: 'restore' }], status: 403, code: 'person_only' },
  { what: 'the person creates', sender: null, cli: ['new', 'Gamma', 'ray', '--subject', 's', '--repo', 'a/b'], route: ['POST', '/api/workstreams', { name: 'Gamma ray', subject: 's', repos: ['a/b'] }], status: 200 },
  { what: 'the person renames', sender: null, cli: ['edit', 'w-alpha', '--name', 'Renamed'], route: ['POST', '/api/workstreams/w-alpha', { name: 'Renamed' }], status: 200 },
  { what: 'the person restores', sender: null, cli: ['restore', 'Old'], route: ['POST', '/api/workstreams/Old', { op: 'restore' }], status: 200 },
  { what: 'archive with live sessions', sender: null, cli: ['archive', 'Alpha'], route: ['POST', '/api/workstreams/Alpha', { op: 'archive' }], status: 409, code: 'live_sessions' },
]

describe('workstream doors', () => {
  for (const c of CASES) {
    test(c.what, async () => {
      seed()
      const route = await viaRoute(c.sender, ...c.route)
      expect(route.status).toBe(c.status)
      expect(route.body.ok ? undefined : route.body.code).toBe(c.code)
      const afterRoute = comparable(JSON.parse(readFileSync(file, 'utf8')))
      // A refusal writes nothing.
      if (c.status !== 200) expect(afterRoute).toEqual(comparable(JSON.parse(SEED)))

      seed()
      const cli = await viaCli(c.sender, c.cli)
      expect(comparable(cli.body)).toEqual(comparable(route.body))
      expect(cli.code).toBe(route.body.ok ? 0 : 1)

      if (!c.mcp) return
      seed()
      const mcp = await viaMcp(c.sender!, ...c.mcp)
      expect(comparable(mcp.body)).toEqual(comparable(route.body))
      expect(mcp.isError).toBe(!route.body.ok)
    })
  }

  test('the archive refusal names the live sessions and ends none; it passes once they ended', async () => {
    seed()
    const refused = (await viaRoute(null, 'POST', '/api/workstreams/Alpha', { op: 'archive' })).body
    expect(refused.ok).toBe(false)
    if (!refused.ok) {
      expect(refused.sessions).toEqual([
        { as: 'coordinator', id: COORD, title: `title of ${COORD}` },
        { as: 'leader', id: LEADER, title: `title of ${LEADER}` },
      ])
      expect(refused.message).toContain(LEADER)
    }
    expect(running).toEqual(new Set(SESSIONS))
    running = new Set([WORKER])
    const done = await viaRoute(null, 'POST', '/api/workstreams/Alpha', { op: 'archive' })
    expect(done.status).toBe(200)
    expect(done.body.ok && 'workstream' in done.body && done.body.workstream.archivedAt).toBeTruthy()
  })

  test('a session cannot change the policy, by route or by MCP', async () => {
    for (const sender of [COORD, WORKER]) {
      seed()
      const route = await viaRoute(sender, 'POST', '/api/workstreams/Alpha', { policy: { specialists: 'aipe' } })
      expect([route.status, route.body.ok ? undefined : route.body.code]).toEqual([403, 'person_only'])
      const mcp = await viaMcp(sender, 'agentistics_workstream_edit', { ref: 'Alpha', policy: { specialists: 'aipe' } })
      expect(mcp.isError).toBe(true)
      expect(mcp.body).toEqual(route.body)
      expect(readFileSync(file, 'utf8')).toBe(SEED)
    }
  })

  test('the person lists by GET', async () => {
    seed()
    const out = await viaRoute(null, 'GET', '/api/workstreams')
    expect(out.body.ok && 'workstreams' in out.body && out.body.workstreams.map(w => w.id)).toEqual(['w-alpha', 'w-beta'])
  })

  test('a malformed body or field is refused, never read as the person\'s default', async () => {
    seed()
    for (const body of [null, 'x', []]) {
      expect((await workstreamRoute('POST', new URL('http://x/api/workstreams'), body, verify, deps)).status).toBe(400)
    }
    expect((await viaRoute(null, 'POST', '/api/workstreams/Alpha', { subject: 3 })).status).toBe(400)
    expect((await viaRoute(null, 'POST', '/api/workstreams/Alpha', { op: 'delete' })).status).toBe(400)
    expect((await viaRoute(null, 'DELETE', '/api/workstreams/Alpha')).status).toBe(405)
    expect(readFileSync(file, 'utf8')).toBe(SEED)
  })

  test('an unreadable file is never an empty list', async () => {
    writeFileSync(file, '{')
    expect((await viaRoute(null, 'GET', '/api/workstreams')).status).toBe(503)
  })
})
