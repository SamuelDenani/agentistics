import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { archiveWorkstream, createWorkstream, editWorkstream } from '@agentistics/core'
import { lockFile } from './file-lock'
import { WORKSTREAMS_FILE, claimCoordinator, mutateWorkstreams, newWorkstreamId, readWorkstreams } from './workstream-store'

const NOW = '2026-01-01T00:00:00.000Z'
let dir: string
let file: string

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'workstreams-'))
  file = join(dir, WORKSTREAMS_FILE)
})
afterEach(async () => { await rm(dir, { recursive: true, force: true }) })

const create = (name: string) =>
  mutateWorkstreams(doc => createWorkstream(doc, { name }, newWorkstreamId(), NOW), dir)

describe('workstream store', () => {
  test('8 processes writing at once lose nothing', async () => {
    const names = Array.from({ length: 8 }, (_, i) => `ws-${i}`)
    const child = join(import.meta.dir, 'workstream-store.child.testing.ts')
    const procs = names.map(name => Bun.spawn([process.execPath, child, dir, name], { stdin: 'pipe', stdout: 'pipe', stderr: 'inherit' }))
    await Promise.all(procs.map(p => p.stdout.getReader().read())) // all loaded before any of them writes
    for (const p of procs) void p.stdin.end()
    expect(await Promise.all(procs.map(p => p.exited))).toEqual(names.map(() => 0))
    expect((await readWorkstreams(dir)).doc.workstreams.map(w => w.name).sort()).toEqual(names)
  }, 30_000)

  test('a contended lock answers busy and leaves the bytes alone', async () => {
    await create('first')
    const before = await readFile(file)
    const held = await lockFile(file)
    try {
      expect(await create('second')).toEqual({ ok: false, error: 'busy' })
    } finally { await held.release() }
    expect(await readFile(file)).toEqual(before)
  }, 15_000) // waits out file-lock's WAIT_MS

  test('the file is private and reading a missing one creates nothing', async () => {
    expect(await readWorkstreams(dir)).toEqual({ doc: { version: 1, workstreams: [] }, unreadable: false })
    expect(await readdir(dir)).toEqual([])
    await create('first')
    expect((await stat(file)).mode & 0o777).toBe(0o600)
  })

  test('invalid JSON is moved aside with its bytes and the next write starts over', async () => {
    await writeFile(file, '{ not json')
    expect((await readWorkstreams(dir)).unreadable).toBe(true)
    const result = await create('fresh')
    expect(result.quarantined).toStartWith(`${file}.corrupt-`)
    expect(await readFile(result.quarantined!, 'utf-8')).toBe('{ not json')
    expect((await readWorkstreams(dir)).doc.workstreams.map(w => w.name)).toEqual(['fresh'])
  })

  test('an unreadable file that cannot be moved refuses the write', async () => {
    await writeFile(file, '{ not json')
    const real = Date.now
    Date.now = () => 1
    // A non-empty directory already on the target name makes the rename fail.
    await mkdir(join(`${file}.corrupt-1`, 'taken'), { recursive: true })
    try {
      expect(await create('lost')).toEqual({ ok: false, error: 'unreadable' })
    } finally { Date.now = real }
    expect(await readFile(file, 'utf-8')).toBe('{ not json')
  })

  test('unknown fields survive a read and a write', async () => {
    await create('first')
    const stored = JSON.parse(await readFile(file, 'utf-8'))
    stored.later = 'top'
    stored.workstreams[0].later = { nested: 1 }
    await writeFile(file, JSON.stringify(stored))
    const id = stored.workstreams[0].id as string
    await mutateWorkstreams(doc => editWorkstream(doc, id, { subject: 's' }, NOW), dir)
    await mutateWorkstreams(doc => archiveWorkstream(doc, id, NOW), dir)
    const after = JSON.parse(await readFile(file, 'utf-8'))
    expect(after.later).toBe('top')
    expect(after.workstreams[0]).toMatchObject({ later: { nested: 1 }, subject: 's', archivedAt: NOW })
  })

  test('a newer version is read and never written', async () => {
    const text = JSON.stringify({ version: 2, workstreams: [] })
    await writeFile(file, text)
    expect((await readWorkstreams(dir)).doc.version).toBe(2)
    expect(await create('no')).toEqual({ ok: false, error: 'read_only' })
    expect(await readFile(file, 'utf-8')).toBe(text)
    expect(await readdir(dir)).toEqual([WORKSTREAMS_FILE])
  })
})

test('an archived workstream cannot be claimed, even after the gate let the spawn through', async () => {
  const made = await create('gone')
  if (!made.ok) throw new Error('setup')
  await mutateWorkstreams(doc => archiveWorkstream(doc, made.workstream.id, NOW), dir)
  const claim = await claimCoordinator(made.workstream.id, 'agentop-late', { list: async () => [] } as never, dir)
  expect(claim.ok).toBe(false)
  expect((await readWorkstreams(dir)).doc.workstreams[0]!.coordinatorSessionId).toBeUndefined()
})
