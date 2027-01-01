import { expect, test } from 'bun:test'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { durableWrite } from './durable-file'
import { sseClients, watchWorkstreams, type SseController } from './sse'

test('a write to workstreams.json, and only to it, signals the open pages', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'agentop-ws-watch-'))
  const seen: string[] = []
  const client = { enqueue: (b: Uint8Array) => seen.push(new TextDecoder().decode(b)) } as unknown as SseController
  sseClients.add(client)
  const close = watchWorkstreams(dir)
  try {
    await Bun.sleep(100)
    await durableWrite(join(dir, 'preferences.json'), '{}', 0o600)
    await Bun.sleep(300)
    expect(seen).toEqual([])
    await durableWrite(join(dir, 'workstreams.json'), '{}', 0o600)
    for (let i = 0; i < 40 && seen.length === 0; i++) await Bun.sleep(50)
    expect(seen[0]).toBe('event: workstreams\ndata: {}\n\n')
    await Bun.sleep(300)
    seen.length = 0
    await durableWrite(join(dir, 'workstreams.json'), '{"version":1}', 0o600)
    for (let i = 0; i < 40 && seen.length === 0; i++) await Bun.sleep(50)
    expect(seen.length).toBeGreaterThan(0)
  } finally {
    await close()
    sseClients.delete(client)
    await rm(dir, { recursive: true, force: true })
  }
})
