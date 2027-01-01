import { describe, expect, test } from 'bun:test'
import { hasRolePrefix, roleBrief, roleChangeNote, roleLine, rolePrefix, stripRolePrefix, titleForRole } from './sessionRole'

describe('role title prefix', () => {
  test('leader adds the prefix in the UI language, keeping the title', () => {
    expect(titleForRole('Fix login', 'leader', 'en')).toBe('[ LEADER ] - Fix login')
    expect(titleForRole('Corrigir login', 'leader', 'pt')).toBe('[ LÍDER ] - Corrigir login')
  })
  test('is idempotent and never doubles, across languages', () => {
    const once = titleForRole('Fix login', 'leader', 'en')
    expect(titleForRole(once, 'leader', 'en')).toBe(once)
    expect(titleForRole(once, 'leader', 'pt')).toBe('[ LÍDER ] - Fix login')
    expect(titleForRole('[ LEADER ] - [ LÍDER ] - x', 'leader', 'en')).toBe('[ LEADER ] - x')
  })
  test('worker, auto and null strip the prefix', () => {
    expect(titleForRole('[ LÍDER ] - Corrigir', 'worker', 'pt')).toBe('Corrigir')
    expect(titleForRole('[ LEADER ] - Fix', null, 'en')).toBe('Fix')
    expect(titleForRole('Plain', undefined, 'en')).toBe('Plain')
  })
  test('strip tolerates spacing and accent variants, and leaves ordinary brackets', () => {
    expect(stripRolePrefix('[LIDER]- x')).toBe('x')
    expect(stripRolePrefix('[ leader ] x')).toBe('x')
    expect(stripRolePrefix('[WIP] leader notes')).toBe('[WIP] leader notes')
    // No pass cap: a title repeating the prefix more times than any fixed limit still loses all of them.
    expect(stripRolePrefix('[LEADER] '.repeat(5) + 'x')).toBe('x')
    expect(stripRolePrefix('[ LÍDER ] - '.repeat(40) + 'x')).toBe('x')
    expect(hasRolePrefix(stripRolePrefix('[ LEADER ] - '.repeat(9)))).toBe(false)
    expect(hasRolePrefix('[ LEADER ] - x')).toBe(true)
    expect(hasRolePrefix('x')).toBe(false)
    expect(rolePrefix('en')).toBe('[ LEADER ] - ')
  })
  test('an empty title with leader yields the bare tag', () => {
    expect(titleForRole('', 'leader', 'en')).toBe('[ LEADER ]')
  })
})

describe('role lines', () => {
  test('each stored role has its own line; none keeps the decide-from-request line', () => {
    expect(roleLine('leader')).toContain('LEADER')
    expect(roleLine('worker')).toContain('WORKER')
    expect(roleLine(undefined)).toContain('decide from the request')
  expect(roleLine(undefined)).toContain('agentistics_session_role with role "worker"')
  expect(roleLine('worker')).not.toContain('agentistics_session_role')
  expect(roleLine('leader')).not.toContain('agentistics_session_role')
    expect(roleLine('leader')).not.toContain('decide from the request')
    // AUTO: the session must record its decision, either way, with the tool.
    expect(roleLine(undefined)).toContain('agentistics_session_role')
    expect(roleLine(undefined)).toContain('role "worker"')
    expect(roleLine(undefined)).toContain('role "leader"')
    expect(roleLine('leader')).not.toContain('agentistics_session_role')
  })
  test('the change note quotes the role line', () => {
    expect(roleChangeNote('leader')).toBe(`[from agentistics · role]\n[agentistics] your role is now LEADER — ${roleBrief('leader')}`)
    expect(roleChangeNote(null)).toContain('AUTO')
  })
})

describe('role origin', () => {
  test('parseRoleOrigin accepts the three shapes only', async () => {
    const { parseRoleOrigin } = await import('./sessionRole')
    expect(parseRoleOrigin('manual')).toBe('manual')
    expect(parseRoleOrigin('auto')).toBe('auto')
    expect(parseRoleOrigin({ leader: 'x' })).toEqual({ leader: 'x' })
    expect(parseRoleOrigin({ leader: '' })).toBeUndefined()
    expect(parseRoleOrigin('boss')).toBeUndefined()
    expect(parseRoleOrigin(null)).toBeUndefined()
  })
})

describe('coordinator', () => {
  test('is a stored role with its own line and rules, and none of the leader rules', async () => {
    const { isSessionRole, isSessionRoleRequest, isOrchestratorRole, missingCoordinatorItems, missingLeaderItems, COORDINATOR_RULE_ITEMS, LEADER_RULE_ITEMS } = await import('./sessionRole')
    expect([isSessionRole('coordinator'), isSessionRoleRequest('coordinator'), isOrchestratorRole('coordinator'), isOrchestratorRole('worker')]).toEqual([true, true, true, false])
    expect(roleLine('coordinator')).toContain('COORDINATOR')
    expect(missingCoordinatorItems(roleChangeNote('coordinator'))).toEqual([])
    expect(missingLeaderItems(roleBrief('coordinator'))).toHaveLength(LEADER_RULE_ITEMS.length)
    // Pinned: dropping a rule from the list would otherwise keep every delivery check green.
    expect(COORDINATOR_RULE_ITEMS.map(i => i.id)).toEqual(['one-leader', 'no-implement', 'no-subagent', 'answer-wakes', 'approve-spec', 'approval-author', 'handback'])
    for (const i of COORDINATOR_RULE_ITEMS) expect(i.text).not.toMatch(/["\n]/)
  })
  test('wears no title prefix and loses a leader one', () => {
    expect(titleForRole('[ LÍDER ] - Motor', 'coordinator', 'pt')).toBe('Motor')
    expect(titleForRole('Motor', 'coordinator', 'en')).toBe('Motor')
  })
})

describe('the role rules cover what real sessions got wrong', () => {
  test('the coordinator answers a question with a message that wakes, never a notice', async () => {
    const { coordinatorRulesText } = await import('./sessionRole')
    expect(coordinatorRulesText()).toContain('never kind notice')
  })
  test('the leader opens a worker in a worktree, never in the main checkout', async () => {
    const { leaderRulesText } = await import('./sessionRole')
    expect(leaderRulesText()).toContain('git worktree add')
    expect(leaderRulesText()).toContain('never in the main checkout')
  })
})
