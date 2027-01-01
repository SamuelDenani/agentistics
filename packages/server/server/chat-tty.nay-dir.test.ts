import { describe, expect, test } from 'bun:test'
import { join } from 'node:path'
import { isNayCwd } from '@agentistics/core'
import { AGENTISTICS_DATA_DIR } from './config'
import { NAY_CHAT_DIR, nayDirOf } from './chat-tty'

describe('Nay directory belongs to the instance', () => {
  test("this instance's data dir holds it, never another instance's", () => {
    expect(NAY_CHAT_DIR.startsWith(join(AGENTISTICS_DATA_DIR, '/'))).toBe(true)
  })

  test('the default data dir keeps the path it always had', () => {
    expect(nayDirOf('/home/u/.agentistics')).toBe('/home/u/.agentistics/nay-chat')
  })

  test('a data dir of any name still yields a directory recognised as Nay', () => {
    const dir = nayDirOf('/tmp/instance-b')
    expect(dir).toBe('/tmp/instance-b/.agentistics/nay-chat')
    expect(isNayCwd(dir)).toBe(true)
  })
})
