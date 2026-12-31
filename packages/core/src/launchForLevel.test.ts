import { describe, expect, test } from 'bun:test'
import { launchForLevel, type LaunchForLevelInput, type ModelChoice } from './flowPolicy'

const catalog = [{ id: 'opus' }, { id: 'claude-sonnet-5', also: ['sonnet'] }]
const run = (choice: ModelChoice, over: Partial<LaunchForLevelInput> = {}) =>
  launchForLevel({ explicit: {}, harness: 'claude', catalog, policy: { level: 'worker', layer: 'global', choice }, ...over })

describe('launchForLevel', () => {
  test('with no policy the explicit values come back untouched', () => {
    expect(launchForLevel({ explicit: {}, harness: 'claude', catalog: [] })).toEqual({ notices: [] })
    expect(launchForLevel({ explicit: { model: 'x', effort: 'max' }, harness: 'claude', catalog })).toEqual({ model: 'x', effort: 'max', notices: [] })
  })

  test('the policy fills only what is not stated, and an effort stays with its model', () => {
    const choice = { model: 'opus', effort: 'high' }
    expect(run(choice)).toEqual({ model: 'opus', effort: 'high', notices: [] })
    expect(run(choice, { explicit: { model: 'haiku' } })).toEqual({ model: 'haiku', notices: [] })
    expect(run(choice, { explicit: { model: 'opus' } })).toEqual({ model: 'opus', effort: 'high', notices: [] })
    expect(run(choice, { explicit: { effort: 'low' } })).toEqual({ model: 'opus', effort: 'low', notices: [] })
    expect(run({ effort: 'high' }, { explicit: { model: 'haiku' } })).toEqual({ model: 'haiku', effort: 'high', notices: [] })
  })

  test('a model the CLI does not list is left to the CLI default and reported', () => {
    expect(run({ model: 'gone', effort: 'high' })).toEqual({
      notices: [{ level: 'worker', layer: 'global', field: 'model', configured: 'gone', used: 'cli-default', reason: 'not-offered' }],
    })
    expect(run({ model: 'sonnet' }).model).toBe('sonnet')
  })

  test('an empty list proves nothing: the model is passed through', () => {
    expect(run({ model: 'gone' }, { catalog: [] })).toEqual({ model: 'gone', notices: [] })
  })

  test('a choice made for another harness is never applied', () => {
    const out = run({ harness: 'codex', model: 'gpt', effort: 'high' })
    expect(out.model).toBeUndefined()
    expect(out.effort).toBeUndefined()
    expect(out.notices.map(n => [n.field, n.reason])).toEqual([['model', 'other-harness']])
    expect(run({ harness: 'codex', model: 'gpt' }, { explicit: { model: 'opus' } }).notices).toEqual([])
    expect(run({ harness: 'claude', model: 'opus' }).model).toBe('opus')
  })

  test('an option the CLI does not take is reported, never passed', () => {
    const out = run({ model: 'opus', effort: 'absurd' }, { accepts: o => o.effort === undefined })
    expect(out).toEqual({ model: 'opus', notices: [{ level: 'worker', layer: 'global', field: 'effort', configured: 'absurd', used: 'cli-default', reason: 'not-supported' }] })
  })
})
