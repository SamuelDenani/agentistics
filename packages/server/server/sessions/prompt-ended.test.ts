import { afterAll, afterEach, beforeAll, describe, expect, test } from 'bun:test'
import { createControlHost } from '../cli-start'
import { __setSessionBackendForTest } from './index'
import { addSession, removeSession } from './registry'
import type { SessionBackend } from './types'

const filed: string[] = []
let savedUpdateCheck: string | undefined
beforeAll(() => {
  savedUpdateCheck = process.env.AGENTISTICS_NO_UPDATE_CHECK
  process.env.AGENTISTICS_NO_UPDATE_CHECK = '1'
})
afterAll(() => {
  if (savedUpdateCheck === undefined) delete process.env.AGENTISTICS_NO_UPDATE_CHECK
  else process.env.AGENTISTICS_NO_UPDATE_CHECK = savedUpdateCheck
})
afterEach(async () => {
  __setSessionBackendForTest(null)
  for (const id of filed.splice(0)) await removeSession(id)
})

/** A young claude pane at its input box; `after` is what tmux says once the keys were written. */
async function send(text: string, after: 'gone' | 'unreadable', takes = true) {
  const id = `prompt-ended-${crypto.randomUUID()}`
  filed.push(id)
  await addSession({ id, harness: 'claude', cwd: process.cwd(), createdAt: new Date().toISOString() })
  let written = false
  __setSessionBackendForTest({
    id: 'tmux', unavailable: async () => undefined,
    list: async () => {
      if (written && after === 'unreadable') throw new Error('tmux list-sessions failed (code 1)')
      return [{ id, alive: !written, createdMs: 1, attached: false }]
    },
    capture: async () => ['────────────', '> ', '────────────'],
    sendText: async () => { written = true; return takes },
  } as unknown as SessionBackend)
  const host = createControlHost('en', { async suspend<T>(_fn: () => Promise<T>): Promise<T> { throw new Error('no terminal') } })
  return host.promptSession!(id, text)
}

describe('promptSession after the keys are written', () => {
  test('a pane that is gone did not receive an ordinary message', async () => {
    expect(await send('status?', 'gone')).toMatchObject({ ok: false, failure: 'ended' })
  })
  test('an unreadable tmux after a good send is not a failure', async () => {
    expect(await send('status?', 'unreadable')).toMatchObject({ ok: true })
  })
  test('an unreadable tmux after a failed send is unconfirmed, never ended', async () => {
    expect(await send('status?', 'unreadable', false)).toMatchObject({ ok: false, failure: 'unconfirmed' })
  })
  test('/exit closing the pane is the command working', async () => {
    expect(await send('/exit', 'gone')).toMatchObject({ ok: true })
  })
})
