import { describe, expect, test } from 'bun:test'
import { renameInHarness } from './rename'
import type { SessionBackend } from './types'

describe('renameInHarness on a booting pane', () => {
  test('waits for the screen, finds the folder-trust dialog and types nothing', async () => {
    const frames = [[], ['❯ No, exit', '  Yes, I trust this folder', '', 'Enter to confirm · Esc to cancel']]
    const typed: string[] = []
    let reads = 0
    const backend = {
      list: async () => [{ id: 's1', alive: true }],
      capture: async () => frames[Math.min(reads++, 1)]!,
      sendText: async (_: string, text: string) => { typed.push(text); return true },
    } as unknown as SessionBackend
    const out = await renameInHarness({ id: 's1', harness: 'claude' }, 'Leader: x', backend, { timeoutMs: 100, pollMs: 1 })
    expect(out).toEqual({ kind: 'skipped', reason: 'dialog' })
    expect(typed).toEqual([])
  })
})
