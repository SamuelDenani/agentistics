import { describe, expect, test } from 'bun:test'
import { DEFAULT_FLOW_POLICY, parseFlowPolicy, patchFlowPolicy, resolveFlowPolicy } from './flowPolicy'

describe('parseFlowPolicy', () => {
  test('keeps what is valid and names what it drops', () => {
    const out = parseFlowPolicy({
      specialists: 'aipe', report: 'sometimes', maxSessions: 0, specialist: 'aipe',
      models: { worker: { harness: 'claude', model: 'sonnet', effort: 'high' }, boss: { model: 'x' } },
    })
    expect(out.policy).toEqual({ specialists: 'aipe', models: { worker: { harness: 'claude', model: 'sonnet', effort: 'high' } } })
    expect(out.invalid.sort()).toEqual(['maxSessions', 'models.boss', 'report', 'specialist'])
  })

  test('a choice with any invalid part is dropped whole', () => {
    for (const choice of [{ harness: 'nope', model: 'opus' }, { harness: 'claude', model: '--yolo' }, { model: 3 }, { modle: 'opus' }, 'opus']) {
      const out = parseFlowPolicy({ models: { lead: choice } })
      expect(out.policy).toEqual({})
      expect(out.invalid).toEqual(['models.lead'])
    }
  })

  test('nothing stored is not invalid; a non-object is', () => {
    expect(parseFlowPolicy(undefined)).toEqual({ policy: {}, invalid: [] })
    expect(parseFlowPolicy({})).toEqual({ policy: {}, invalid: [] })
    expect(parseFlowPolicy('aipe').invalid).toEqual(['policy'])
  })
})

describe('resolveFlowPolicy', () => {
  test('with nothing configured it is the default, said so', () => {
    const out = resolveFlowPolicy(undefined, {})
    expect(out.policy).toEqual(DEFAULT_FLOW_POLICY)
    expect(out.from).toEqual({ models: {}, specialists: 'default', maxSessions: 'default', report: 'default' })
    expect(out.invalid).toEqual([])
  })

  test('default, then global, then workstream, per field and per level', () => {
    const out = resolveFlowPolicy(
      { specialists: 'loopwright', maxSessions: 4, models: { lead: { harness: 'claude', model: 'opus' }, worker: { harness: 'claude', model: 'haiku', effort: 'low' } } },
      { specialists: 'aipe', models: { worker: { harness: 'codex', effort: 'high' } } },
    )
    expect(out.policy).toEqual({
      specialists: 'aipe', maxSessions: 4, report: 'result',
      // Replaced WHOLE: the global model is not paired with the workstream's harness.
      models: { lead: { harness: 'claude', model: 'opus' }, worker: { harness: 'codex', effort: 'high' } },
    })
    expect(out.from).toEqual({ models: { lead: 'global', worker: 'workstream' }, specialists: 'workstream', maxSessions: 'global', report: 'default' })
  })

  test('an invalid value is reported with its layer and the layer below answers', () => {
    const out = resolveFlowPolicy(
      { report: 'only-blocked', models: { worker: { model: 'sonnet' } } },
      { report: 'loud', models: { worker: { harness: 'nope', model: 'x' } } },
    )
    expect(out.policy.report).toBe('only-blocked')
    expect(out.policy.models.worker).toEqual({ model: 'sonnet' })
    expect(out.from.models.worker).toBe('global')
    expect(out.invalid).toEqual([{ layer: 'workstream', field: 'report' }, { layer: 'workstream', field: 'models.worker' }])
  })
})

describe('patchFlowPolicy', () => {
  const stored = { specialists: 'aipe', note: 'kept', models: { lead: { model: 'opus' }, worker: { model: 'haiku' } } }

  test('sets, removes with null, and keeps what it does not know', () => {
    const out = patchFlowPolicy(stored, { specialists: null, maxSessions: 3, models: { lead: null, worker: { harness: 'codex' } } })
    expect(out).toEqual({ ok: true, next: { note: 'kept', maxSessions: 3, models: { worker: { harness: 'codex' } } } })
    expect(patchFlowPolicy({ models: { lead: { model: 'opus' } } }, { models: { lead: null } })).toEqual({ ok: true, next: {} })
    expect(stored.specialists).toBe('aipe')
  })

  test('an invalid value changes nothing', () => {
    expect(patchFlowPolicy(stored, { report: 'loud' })).toEqual({ ok: false, invalid: ['report'] })
    expect(patchFlowPolicy(stored, { models: { lead: { model: '-x' } } })).toEqual({ ok: false, invalid: ['models.lead'] })
    expect(patchFlowPolicy(stored, { models: null })).toEqual({ ok: false, invalid: ['policy'] })
    expect(patchFlowPolicy(stored, 'aipe')).toEqual({ ok: false, invalid: ['policy'] })
  })
})
