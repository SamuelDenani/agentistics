import { describe, expect, test } from 'bun:test'
import { guardHelp } from '../cli-help-guard'
import { parseWorkstreamArgs } from './workstream-parse'

const request = (...argv: string[]) => {
  const c = parseWorkstreamArgs(argv)
  return c.kind === 'run' ? c.request : c.kind
}

describe('parseWorkstreamArgs', () => {
  test('the verbs', () => {
    expect(request()).toEqual({ op: 'list' })
    expect(request('ls', '--all')).toEqual({ op: 'list', all: true })
    expect(request('show', 'Site', 'redesign', '--json')).toEqual({ op: 'show', ref: 'Site redesign' })
    expect(request('new', 'Site', '--subject', 'x', '--repo', 'a/b', '--repo', 'c/d')).toEqual({ op: 'create', name: 'Site', subject: 'x', repos: ['a/b', 'c/d'] })
    expect(request('edit', 'w-1', '--instructions', '- [ ] ship')).toEqual({ op: 'edit', ref: 'w-1', instructions: '- [ ] ship' })
    expect(request('edit', 'w-1', '--repo', '')).toEqual({ op: 'edit', ref: 'w-1', repos: [] })
    expect(request('archive', 'w-1')).toEqual({ op: 'archive', ref: 'w-1' })
    expect(request('restore', 'w-1')).toEqual({ op: 'restore', ref: 'w-1' })
  })

  test('what it cannot read it refuses, never acts on', () => {
    for (const argv of [['archive'], ['archive', 'x', '--force'], ['archive', 'x', '--subject', 'y'], ['edit', 'x', '--subject'], ['delete', 'x'], ['new'], ['ls', 'x'], ['toString', 'x']]) {
      expect(request(...argv), argv.join(' ')).toBe('error')
    }
  })

  test('a help token anywhere is help', () => {
    expect(request('archive', 'X', '--help')).toBe('help')
    expect(guardHelp('workstream', ['archive', 'X', '--help'])).toContain('agentop workstream')
  })
})
