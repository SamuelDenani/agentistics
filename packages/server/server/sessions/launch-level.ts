/**
 * launch-level.ts — the flow policy at a session's start: which level it is, which workstream's policy
 * applies, and what the person is told when a configured choice could not be used. The order itself is the
 * pure `launchForLevel` (core). See docs/workstreams.md.
 *
 * It imports no store: `cli-start.ts` and `cli-session.ts` hand them in (`delivery/doors.lint.test.ts`).
 * A reopen, a resume, a fork and an account switch are the SAME session moving on and never come here.
 */
import {
  HARNESS_LABELS, launchForLevel, modelsFor, resolveFlowPolicy,
  type FlowLevel, type HarnessId, type LaunchChoice, type LaunchNotice, type SessionRole, type Workstream,
} from '@agentistics/core'
import type { TeamRow } from './team-links'

type PreferencesStore = Pick<typeof import('../preferences'), 'readPreferences'>
type WorkstreamStore = Pick<typeof import('./workstream-store'), 'readWorkstreams' | 'ledBy' | 'coordinatedBy'>
type RegistryStore = Pick<typeof import('./registry'), 'readRegistry'>
type Catalog = Pick<typeof import('../model-catalog'), 'modelCatalog'>
type PlanSpawn = typeof import('./spawn-spec').planSpawn

export interface LaunchLevelDeps {
  prefs: PreferencesStore
  workstreams: WorkstreamStore
  registry: RegistryStore
  catalog: Catalog
  planSpawn: PlanSpawn
}

export interface LevelLaunchRequest {
  harness: HarnessId
  cwd: string
  role: SessionRole | undefined
  /** What the command states, or else what a hand-off inherits. */
  explicit: LaunchChoice
  /** The workstream the session is born into, where the caller already knows it. */
  workstream?: Workstream | undefined
  /** Sessions whose workstream the new one belongs to: its parent, the predecessor of a hand-off. */
  related?: readonly (string | undefined)[]
  accountRoot?: string | null | undefined
}

const LEVELS: Record<SessionRole, FlowLevel> = { coordinator: 'coordinator', leader: 'lead', worker: 'worker' }

/** The workstream of a session, or else of the nearest session above it that has one. */
function workstreamAbove(
  store: WorkstreamStore,
  doc: Parameters<WorkstreamStore['ledBy']>[0],
  rows: readonly (TeamRow & { parentSessionId?: string })[],
  from: readonly (string | undefined)[],
): Workstream | undefined {
  const seen = new Set<string>()
  for (let id of from) {
    while (id && !seen.has(id)) {
      seen.add(id)
      const found = store.ledBy(doc, rows, id) ?? store.coordinatedBy(doc, rows, id)
      if (found) return found
      id = rows.find(r => r.id === id)?.parentSessionId
    }
  }
  return undefined
}

async function policyFor(deps: LaunchLevelDeps, level: FlowLevel, req: LevelLaunchRequest) {
  const global = (await deps.prefs.readPreferences()).flowPolicy
  let workstream = req.workstream
  if (!workstream && req.related?.some(Boolean)) {
    const { doc } = await deps.workstreams.readWorkstreams()
    workstream = workstreamAbove(deps.workstreams, doc, await deps.registry.readRegistry(), req.related)
  }
  const { policy, from } = resolveFlowPolicy(global, workstream?.policy)
  const choice = policy.models[level]
  return choice ? { level, choice, layer: from.models[level]! } : undefined
}

/**
 * The model and effort to start with. With no policy for the level, or one that cannot be read, `explicit`
 * comes back untouched and no model list is asked for.
 */
export async function launchAtLevel(deps: LaunchLevelDeps, req: LevelLaunchRequest): Promise<LaunchChoice & { notices: LaunchNotice[] }> {
  const untouched = () => launchForLevel({ explicit: req.explicit, harness: req.harness, catalog: [] })
  if (!req.role) return untouched()
  try {
    const policy = await policyFor(deps, LEVELS[req.role], req)
    if (!policy) return untouched()
    // Only the CLI's OWN list is evidence that a model is not offered; the built-in table is incomplete.
    const listed = !req.explicit.model && policy.choice.model
      ? await deps.catalog.modelCatalog(req.harness, req.accountRoot ?? undefined).catch(() => undefined)
      : undefined
    // Claude's lists may name only full ids; its aliases are the CLI's own and stay accepted.
    const aliases = req.harness === 'claude' ? modelsFor('claude').filter(m => !m.id.startsWith('claude-')) : []
    return launchForLevel({
      explicit: req.explicit, policy, harness: req.harness,
      catalog: listed?.source === 'cli' && listed.models.length ? [...listed.models, ...aliases] : [],
      accepts: o => deps.planSpawn({ harness: req.harness, cwd: req.cwd, ...o }).ok,
    })
  } catch (e) {
    console.error(`[flow-policy] the session starts without it: ${String(e)}`)
    return untouched()
  }
}

/** One sentence per notice: what was configured, what is used and which layer asked for it. */
export function launchNoticeText(n: LaunchNotice, harness: HarnessId, lang: 'en' | 'pt'): string {
  const cli = HARNESS_LABELS[harness]
  const layer = n.layer === 'workstream'
    ? (lang === 'pt' ? 'política do workstream' : 'workstream policy')
    : (lang === 'pt' ? 'política global' : 'global policy')
  const why = {
    'not-offered': lang === 'pt' ? `o ${cli} não oferece` : `${cli} does not offer it`,
    'other-harness': lang === 'pt' ? `é de outro assistente que não o ${cli}` : `it is for another assistant, not ${cli}`,
    'not-supported': lang === 'pt' ? `o ${cli} não aceita` : `${cli} does not take it`,
  }[n.reason]
  return lang === 'pt'
    ? `Configurado para ${n.level}: ${n.field === 'model' ? 'modelo' : 'esforço'} "${n.configured}" (${layer}); ${why}. Usado: o padrão da CLI.`
    : `Configured for ${n.level}: ${n.field} "${n.configured}" (${layer}); ${why}. Used: the CLI default.`
}
