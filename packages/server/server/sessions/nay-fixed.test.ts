import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { NAY_FIXED_FILE, openNayFixed, readNayFixed, replaceFixedSession, type NayFixedDeps } from './nay-fixed'
import type { TeamRow } from './team-links'

let dir: string
let rows: TeamRow[]
let starts: number
let reopened: string[]
let killed: string[]
let filed: string[]
let resumable: Set<string>

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'nay-fixed-'))
  rows = []; starts = 0; reopened = []; killed = []; filed = []; resumable = new Set()
})
afterEach(() => rm(dir, { recursive: true, force: true }))

const add = (id: string, over: Partial<TeamRow> = {}) => { rows.push({ id, conversationId: `c-${id}`, ...over }) }
const end = (id: string) => { rows.find(r => r.id === id)!.endedAt = '2026-12-31T00:00:00Z' }

/** Fresh each time: nothing is remembered between two calls but the file, as after a restart. */
const deps = (over: Partial<NayFixedDeps> = {}): NayFixedDeps => ({
  dataDir: dir,
  rows: async () => rows,
  live: async () => new Set(rows.filter(r => !r.endedAt).map(r => r.id)),
  fleet: async () => rows.map(r => ({ id: r.id, conversationId: r.conversationId, resume: resumable.has(r.id) ? {} : undefined })),
  reopen: async id => {
    reopened.push(id)
    add(`${id}-again`, { conversationId: `c-${id}`, supersedes: id })
    return { ok: true, id: `${id}-again` }
  },
  start: async () => {
    const id = `s${++starts}`
    await new Promise(r => setTimeout(r, 20))
    add(id)
    return { ok: true, id }
  },
  end: async id => { killed.push(id); end(id); return { ok: true } },
  fileEnded: async key => { filed.push(key) },
  ...over,
})

const open = (req: { fresh?: boolean; current?: string } = {}, over: Partial<NayFixedDeps> = {}) => openNayFixed('en', req, deps(over))
const read = () => readNayFixed('en', deps())

describe('the fixed Nay conversation', () => {
  test('nothing opened yet: no session, and reading starts none', async () => {
    expect(await read()).toEqual({ ok: true })
    expect(starts).toBe(0)
  })

  test('two opens at once start ONE session, recorded 0600', async () => {
    const [a, b] = await Promise.all([open(), open()])
    expect(starts).toBe(1)
    expect([a.id, b.id]).toEqual(['s1', 's1'])
    expect(await read()).toEqual({ ok: true, id: 's1', conversationId: 'c-s1' })
    expect((await stat(join(dir, NAY_FIXED_FILE))).mode & 0o777).toBe(0o600)
  })

  test('an ended session that can be reopened is reopened, and the page then shows the new one', async () => {
    await open()
    end('s1'); resumable.add('s1')
    expect((await open()).id).toBe('s1-again')
    expect(reopened).toEqual(['s1'])
    expect(starts).toBe(1)
    expect((await read()).id).toBe('s1-again')
  })

  test('a reopen or hand-off done elsewhere is followed on read', async () => {
    await open()
    end('s1'); add('r', { conversationId: 'c-s1', supersedes: 's1' })
    expect((await read()).id).toBe('r')
    rows.find(r => r.id === 'r')!.handoffTo = 'h'
    end('r'); add('h')
    expect(await read()).toEqual({ ok: true, id: 'h', conversationId: 'c-h' })
    expect((await open()).id).toBe('h')
    expect(starts).toBe(1)
  })

  test('the replace hook records the successor, and ignores other sessions', async () => {
    await open()
    await replaceFixedSession('other', 'other2', { dataDir: dir, rows: async () => rows })
    expect((await read()).id).toBe('s1')
    end('s1'); add('h')
    await replaceFixedSession('s1', 'h', { dataDir: dir, rows: async () => rows })
    expect(JSON.parse(await readFile(join(dir, NAY_FIXED_FILE), 'utf-8'))).toEqual({ version: 1, sessionId: 'h', conversationId: 'c-h' })
  })

  test('found by id, whatever directory the session runs in (own-agent responder)', async () => {
    await open({}, { start: async () => { add('agent', { cwd: '/somewhere/else' } as Partial<TeamRow>); return { ok: true, id: 'agent' } } })
    expect((await read()).id).toBe('agent')
  })

  test('a failed start records nothing', async () => {
    const out = await open({}, { start: async () => ({ ok: false, message: 'no memory', code: 'memory_budget' }) })
    expect(out).toEqual({ ok: false, message: 'no memory', code: 'memory_budget' })
    expect(await readdir(dir)).toEqual([])
  })

  test('a failed reopen starts nothing and keeps the record', async () => {
    await open()
    end('s1'); resumable.add('s1')
    expect((await open({}, { reopen: async () => ({ ok: false, message: 'no' }) })).ok).toBe(false)
    expect(starts).toBe(1)
    expect((await read()).id).toBe('s1')
  })

  test('start over ends the current one, files it and starts another; a second click does not start a third', async () => {
    await open()
    const [a, b] = await Promise.all([open({ fresh: true, current: 's1' }), open({ fresh: true, current: 's1' })])
    expect(killed).toEqual(['s1'])
    expect(filed).toEqual(['c-s1'])
    expect([a.id, b.id]).toEqual(['s2', 's2'])
    expect(starts).toBe(2)
  })

  test('start over keeps the current conversation when it cannot be ended', async () => {
    await open()
    expect((await open({ fresh: true, current: 's1' }, { end: async () => ({ ok: false }) })).ok).toBe(false)
    expect(starts).toBe(1)
    expect((await read()).id).toBe('s1')
  })

  test('an unreadable file is never overwritten: reading says so, opening moves it aside', async () => {
    await writeFile(join(dir, NAY_FIXED_FILE), '{not json')
    expect((await read()).error).toBe('unreadable')
    expect(await readFile(join(dir, NAY_FIXED_FILE), 'utf-8')).toBe('{not json')
    expect((await open()).ok).toBe(true)
    const aside = (await readdir(dir)).find(f => f.includes('.corrupt-'))!
    expect(await readFile(join(dir, aside), 'utf-8')).toBe('{not json')
  })

  test('a file from a newer version is left alone', async () => {
    await writeFile(join(dir, NAY_FIXED_FILE), '{"version":2}')
    expect((await open()).error).toBe('read_only')
    expect(starts).toBe(0)
    expect(await readFile(join(dir, NAY_FIXED_FILE), 'utf-8')).toBe('{"version":2}')
  })
})
