/**
 * Golden: the exact words a leader, a worker and a session with no role are told. Adding a role must not move a byte.
 * A deliberate wording change regenerates it: `UPDATE_GOLDEN=1 bun test role-briefing.golden`.
 */
import { expect, test } from 'bun:test'
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { leaderRulesText, roleBrief, roleChangeNote, roleLine } from '@agentistics/core'
import { contextText, type ContextInput } from './agentistics-context'

const GOLDEN = join(import.meta.dir, 'role-briefing.golden.json')
const NOW = Date.parse('2026-10-12T03:00:00.000Z')

const bare: ContextInput = { sessionId: 's1', cwd: '/w', now: NOW }
const full: ContextInput = {
  ...bare, toolNames: ['agentistics_plan_limits'], taskId: 't1', taskTitle: 'Task', subtaskId: 'sub1', subtaskTitle: 'Piece',
  parentId: 'p1', parentTitle: 'Parent', harnesses: ['x'], specSkills: ['superpowers'], browser: true,
  folder: { path: 'A/B', siblings: ['A/C'] }, ownerRequests: 'OWNER REQUESTS', custodyQueue: 'CUSTODY QUEUE',
}
const away: ContextInput = {
  ...full, away: { on: true, since: '2026-10-12T02:00:00.000Z', until: '2026-10-12T12:00:00.000Z', authorised: ['releases'], maxWorkers: 6, topCaps: {} },
}

function record(): Record<string, string[]> {
  const out: Record<string, string[]> = { leaderRulesText: [leaderRulesText()] }
  for (const role of ['leader', 'worker', undefined] as const) {
    const name = role ?? 'none'
    out[`${name} roleLine`] = [roleLine(role)]
    out[`${name} roleBrief`] = [roleBrief(role)]
    out[`${name} roleChangeNote`] = roleChangeNote(role ?? null).split('\n')
    for (const lang of ['en', 'pt'] as const) {
      for (const [scenario, input] of Object.entries({ bare, full, away })) {
        out[`${name} contextText ${lang} ${scenario}`] = contextText({ ...input, lang, ...(role ? { role } : {}) }).split('\n')
      }
    }
  }
  // A leader of a workstream that asks for no specialists (`sessions/specialists.ts`): its words must not move either.
  out['leader contextText en led'] = contextText({ ...full, role: 'leader', coordinator: { id: 'c1', workstream: 'W' } }).split('\n')
  return out
}

test('leader, worker and no-role text is byte-identical to the recorded golden', () => {
  if (process.env.UPDATE_GOLDEN) writeFileSync(GOLDEN, `${JSON.stringify(record(), null, 1)}\n`)
  expect(record()).toEqual(JSON.parse(readFileSync(GOLDEN, 'utf8')))
})
