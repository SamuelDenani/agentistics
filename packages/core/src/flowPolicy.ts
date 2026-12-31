/**
 * flowPolicy.ts — PURE. How a flow of sessions should run: the model per level, the specialists, a
 * session ceiling and how often to report. Layers, lowest first: the default, the person's global
 * `Preferences.flowPolicy`, one workstream's `policy`. See docs/workstreams.md.
 */

import { HARNESS_ORDER, type HarnessId } from './types'

export const FLOW_LEVELS = ['director', 'coordinator', 'lead', 'worker'] as const
export type FlowLevel = (typeof FLOW_LEVELS)[number]

export const FLOW_SPECIALISTS = ['aipe', 'loopwright', 'none'] as const
export type FlowSpecialists = (typeof FLOW_SPECIALISTS)[number]

export const FLOW_REPORTS = ['every-milestone', 'result', 'only-blocked'] as const
export type FlowReport = (typeof FLOW_REPORTS)[number]

export interface ModelChoice {
  harness?: string
  model?: string
  effort?: string
}

export interface FlowPolicy {
  models: Partial<Record<FlowLevel, ModelChoice>>
  specialists: FlowSpecialists
  /** `null` = no ceiling. Stored only: nothing enforces it yet. */
  maxSessions: number | null
  /** Stored only: nothing enforces it yet. */
  report: FlowReport
}

export type FlowPolicyLayer = Partial<FlowPolicy>
export type FlowLayer = 'default' | 'global' | 'workstream'

export const DEFAULT_FLOW_POLICY: Readonly<FlowPolicy> = { models: {}, specialists: 'none', maxSessions: null, report: 'result' }

export interface ResolvedFlowPolicy {
  policy: FlowPolicy
  /** The layer each value came from. A level absent from `models` has no configured model. */
  from: {
    models: Partial<Record<FlowLevel, FlowLayer>>
    specialists: FlowLayer
    maxSessions: FlowLayer
    report: FlowLayer
  }
  /** Stored values that were dropped, so the layer below answered. */
  invalid: { layer: Exclude<FlowLayer, 'default'>; field: string }[]
}

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v)
const among = <T extends string>(list: readonly T[], v: unknown): v is T => list.includes(v as T)
/** A value that reaches a CLI as `--model <v>`: it may never look like another flag. */
const isArg = (v: unknown): boolean => typeof v === 'string' && /^[^-\s\p{Cc}][^\p{Cc}]*$/u.test(v)

function isChoice(v: unknown): v is ModelChoice {
  if (!isObject(v)) return false
  return Object.entries(v).every(([k, x]) =>
    k === 'harness' ? HARNESS_ORDER.includes(x as HarnessId) : (k === 'model' || k === 'effort') && isArg(x))
}

/**
 * One stored layer. An invalid value is dropped and named in `invalid`; a `ModelChoice` with any
 * invalid part is dropped whole, or what is left of it would be paired with a harness it never named.
 */
export function parseFlowPolicy(raw: unknown): { policy: FlowPolicyLayer; invalid: string[] } {
  const policy: FlowPolicyLayer = {}
  const invalid: string[] = []
  if (raw === undefined || raw === null) return { policy, invalid }
  if (!isObject(raw)) return { policy, invalid: ['policy'] }
  for (const [key, value] of Object.entries(raw)) {
    if (value === undefined || value === null) continue
    if (key === 'models' && isObject(value)) {
      const models: FlowPolicy['models'] = {}
      for (const [level, choice] of Object.entries(value)) {
        if (choice === null || choice === undefined) continue
        if (!among(FLOW_LEVELS, level) || !isChoice(choice)) invalid.push(`models.${level}`)
        else if (Object.keys(choice).length > 0) models[level] = { ...choice }
      }
      if (Object.keys(models).length > 0) policy.models = models
    } else if (key === 'specialists' && among(FLOW_SPECIALISTS, value)) policy.specialists = value
    else if (key === 'report' && among(FLOW_REPORTS, value)) policy.report = value
    else if (key === 'maxSessions' && Number.isSafeInteger(value) && (value as number) > 0) policy.maxSessions = value as number
    else invalid.push(key)
  }
  return { policy, invalid }
}

/**
 * Per field, and `models` per level, the highest layer that says something wins. A `ModelChoice` is
 * replaced WHOLE: one layer's harness is never paired with another's model.
 */
export function resolveFlowPolicy(global: unknown, workstream?: unknown): ResolvedFlowPolicy {
  const out: ResolvedFlowPolicy = {
    policy: { ...DEFAULT_FLOW_POLICY, models: {} },
    from: { models: {}, specialists: 'default', maxSessions: 'default', report: 'default' },
    invalid: [],
  }
  for (const [layer, raw] of [['global', global], ['workstream', workstream]] as const) {
    const { policy, invalid } = parseFlowPolicy(raw)
    out.invalid.push(...invalid.map(field => ({ layer, field })))
    for (const level of FLOW_LEVELS) {
      const choice = policy.models?.[level]
      if (!choice) continue
      out.policy.models[level] = choice
      out.from.models[level] = layer
    }
    if (policy.specialists !== undefined) { out.policy.specialists = policy.specialists; out.from.specialists = layer }
    if (policy.maxSessions !== undefined) { out.policy.maxSessions = policy.maxSessions; out.from.maxSessions = layer }
    if (policy.report !== undefined) { out.policy.report = policy.report; out.from.report = layer }
  }
  return out
}

/**
 * The stored layer `current` with `patch` applied: `null` removes a field (or one level's model), so the
 * layer below answers again. Unknown stored fields survive. A patch with an invalid value changes
 * nothing: at a write door it is refused, not dropped.
 */
export function patchFlowPolicy(current: unknown, patch: unknown): { ok: true; next: Record<string, unknown> } | { ok: false; invalid: string[] } {
  if (!isObject(patch) || (patch.models !== undefined && !isObject(patch.models))) return { ok: false, invalid: ['policy'] }
  const { invalid } = parseFlowPolicy(patch)
  if (invalid.length > 0) return { ok: false, invalid }
  const next: Record<string, unknown> = isObject(current) ? { ...current } : {}
  for (const [key, value] of Object.entries(patch)) {
    if (key === 'models') {
      const models: Record<string, unknown> = isObject(next.models) ? { ...next.models } : {}
      for (const [level, choice] of Object.entries(value as Record<string, unknown>)) {
        if (choice === null || (isObject(choice) && Object.keys(choice).length === 0)) delete models[level]
        else models[level] = choice
      }
      if (Object.keys(models).length > 0) next.models = models
      else delete next.models
    } else if (value === null) delete next[key]
    else next[key] = value
  }
  return { ok: true, next }
}

export interface LaunchChoice { model?: string; effort?: string }

export interface LaunchNotice {
  level: FlowLevel
  layer: FlowLayer
  field: 'model' | 'effort'
  /** What the policy asked for. What is used instead is the CLI's own default. */
  configured: string
  used: 'cli-default'
  /** `not-offered`: the CLI's own list lacks it. `not-supported`: the CLI has no such option or value. */
  reason: 'not-offered' | 'other-harness' | 'not-supported'
}

export interface LaunchForLevelInput {
  /** What the command states, or else what a hand-off inherits. It is never changed. */
  explicit: LaunchChoice
  policy?: { level: FlowLevel; choice: ModelChoice; layer: FlowLayer } | undefined
  harness: string
  /** The CLI's own model list. EMPTY proves nothing: the model is passed through. */
  catalog: readonly { id: string; also?: string[] }[]
  /** Whether this harness's CLI takes these options at all. Absent = it does. */
  accepts?: (o: LaunchChoice) => boolean
}

/**
 * The model and effort a session starts with: explicit (or inherited), then the policy of its level, then the
 * CLI default. The policy never changes the harness and never makes a start fail: what it cannot apply is
 * left to the CLI default and reported.
 */
export function launchForLevel({ explicit, policy, harness, catalog, accepts }: LaunchForLevelInput): LaunchChoice & { notices: LaunchNotice[] } {
  const out: LaunchChoice & { notices: LaunchNotice[] } = {
    ...(explicit.model ? { model: explicit.model } : {}),
    ...(explicit.effort ? { effort: explicit.effort } : {}),
    notices: [],
  }
  if (!policy) return out
  const { choice, layer, level } = policy
  const drop = (field: LaunchNotice['field'], configured: string, reason: LaunchNotice['reason']) =>
    out.notices.push({ level, layer, field, configured, used: 'cli-default', reason })
  const otherHarness = choice.harness !== undefined && choice.harness !== harness

  const refusal = (field: LaunchNotice['field'], value: string): LaunchNotice['reason'] | undefined => {
    if (otherHarness) return 'other-harness'
    if (field === 'model' && catalog.length > 0 && !catalog.some(m => m.id === value || m.also?.includes(value))) return 'not-offered'
    return accepts && !accepts({ [field]: value }) ? 'not-supported' : undefined
  }
  const fill = (field: LaunchNotice['field']) => {
    const value = choice[field]
    if (out[field] || !value) return
    const reason = refusal(field, value)
    if (reason) drop(field, value, reason)
    else out[field] = value
  }
  fill('model')
  // An effort belongs to the model it was chosen for.
  if (choice.model === undefined || out.model === choice.model) fill('effort')
  return out
}
