/** Settings → Sessions: the person's GLOBAL flow policy (`/api/flow-policy`). One workstream's is `agentop flow-policy`. */
import { useEffect, useState } from 'react'
import {
  // @harness-adapters-only: a policy names the CLI a session is launched on; the native harness has no launch.
  FLOW_LEVELS, FLOW_REPORTS, FLOW_SPECIALISTS, HARNESS_MODELS, HARNESS_ORDER, parseFlowPolicy,
  type FlowLevel, type FlowPolicyLayer, type HarnessId, type ResolvedFlowPolicy,
} from '@agentistics/core'
import { HARNESS_LABELS } from '../../lib/harness'
import { Button, FieldInput, SectionHeader, Select } from './primitives'

type Choice = { harness: string; model: string; effort: string }
type Form = { models: Record<FlowLevel, Choice>; specialists: string; report: string; maxSessions: string }

function formOf(layer: FlowPolicyLayer): Form {
  const choice = (level: FlowLevel): Choice => ({ harness: '', model: '', effort: '', ...layer.models?.[level] })
  return {
    models: { director: choice('director'), coordinator: choice('coordinator'), lead: choice('lead'), worker: choice('worker') },
    specialists: layer.specialists ?? '',
    report: layer.report ?? '',
    maxSessions: layer.maxSessions ? String(layer.maxSessions) : '',
  }
}

/** Only what changed, so a field somebody else wrote meanwhile (the CLI) is left alone. `null` removes. */
export function flowPolicyPatch(before: Form, after: Form): Record<string, unknown> {
  const patch: Record<string, unknown> = {}
  const models: Record<string, unknown> = {}
  for (const level of FLOW_LEVELS) {
    const now = Object.entries(after.models[level]).map(([k, v]) => [k, v.trim()] as const)
    if (now.every(([k, v]) => v === before.models[level][k as keyof Choice])) continue
    const set = now.filter(([, v]) => v)
    models[level] = set.length ? Object.fromEntries(set) : null
  }
  if (Object.keys(models).length) patch.models = models
  if (after.specialists !== before.specialists) patch.specialists = after.specialists || null
  if (after.report !== before.report) patch.report = after.report || null
  const max = after.maxSessions.trim()
  // A non-number is sent as typed, and the server refuses it by name.
  if (max !== before.maxSessions) patch.maxSessions = max === '' ? null : /^\d+$/.test(max) ? Number(max) : max
  return patch
}

const LEVEL_LABELS: Record<FlowLevel, { en: string; pt: string }> = {
  director: { en: 'Director', pt: 'Diretor' },
  coordinator: { en: 'Coordinator', pt: 'Coordenador' },
  lead: { en: 'Leader', pt: 'Líder' },
  worker: { en: 'Worker', pt: 'Worker' },
}

export default function FlowPolicySettings({ pt, isMobile }: { pt: boolean; isMobile: boolean }) {
  const [saved, setSaved] = useState<{ form: Form; resolved: ResolvedFlowPolicy } | null>(null)
  const [form, setForm] = useState<Form>(formOf({}))
  const [saving, setSaving] = useState(false)
  const [notice, setNotice] = useState<{ error: boolean; text: string } | null>(null)

  const show = (body: { global: unknown; resolved: ResolvedFlowPolicy }) => {
    const next = formOf(parseFlowPolicy(body.global).policy)
    setSaved({ form: next, resolved: body.resolved }); setForm(next)
  }
  const failed = (message?: string) => setNotice({ error: true, text: message ?? (pt ? 'Não foi possível carregar ou salvar a política.' : 'Could not load or save the policy.') })

  useEffect(() => {
    let gone = false
    fetch('/api/flow-policy').then(r => r.json()).then(body => { if (!gone) body.ok ? show(body) : failed(body.message) })
      .catch(() => { if (!gone) failed() })
    return () => { gone = true }
  }, [])

  async function save() {
    if (!saved) return
    setSaving(true); setNotice(null)
    try {
      const r = await fetch('/api/flow-policy', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ patch: flowPolicyPatch(saved.form, form) }) })
      const body = await r.json()
      if (!body.ok) return failed(body.message)
      show(body); setNotice({ error: false, text: pt ? 'Salvo' : 'Saved' })
    } catch { failed() } finally { setSaving(false) }
  }

  const source = (layer: string | undefined) => (
    <span data-flow-source style={{ fontSize: 11, color: 'var(--text-tertiary)' }}>
      {layer === 'global' ? (pt ? 'origem: global' : 'from: global') : (pt ? 'origem: padrão' : 'from: default')}
    </span>
  )
  const heading = (text: string, layer: string | undefined) => (
    <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'baseline', flexWrap: 'wrap', gap: 8, marginBottom: 6 }}>
      <strong style={{ fontSize: 13, color: 'var(--text-primary)' }}>{text}</strong>{source(layer)}
    </div>
  )
  const setChoice = (level: FlowLevel, patch: Partial<Choice>) => {
    setForm(f => ({ ...f, models: { ...f.models, [level]: { ...f.models[level], ...patch } } })); setNotice(null)
  }
  const set = (patch: Partial<Form>) => { setForm(f => ({ ...f, ...patch })); setNotice(null) }
  const grid: React.CSSProperties = { display: 'grid', gridTemplateColumns: isMobile ? 'minmax(0,1fr)' : 'repeat(3,minmax(0,1fr))', gap: '0 10px', alignItems: 'end' }
  const unset = pt ? 'Não definido' : 'Not set'
  const dirty = !!saved && Object.keys(flowPolicyPatch(saved.form, form)).length > 0

  return <section data-flow-policy>
    <SectionHeader label={pt ? 'Política de fluxo' : 'Flow policy'} />
    <p style={{ fontSize: 12.5, color: 'var(--text-secondary)', lineHeight: 1.5, margin: '0 0 14px' }}>
      {pt
        ? 'Modelo por nível, especialistas e relato, para todos os workstreams. Só você muda. A de um workstream: agentop flow-policy --workstream.'
        : 'Model per level, specialists and reporting, for every workstream. Only you change it. One workstream’s own: agentop flow-policy --workstream.'}
    </p>
    {saved && <>
      {FLOW_LEVELS.map(level => {
        const c = form.models[level]
        const models = HARNESS_MODELS[c.harness as HarnessId] ?? []
        const name = LEVEL_LABELS[level][pt ? 'pt' : 'en']
        return <div key={level} data-flow-level={level} style={{ marginBottom: 14 }}>
          {heading(name, saved.resolved.from.models[level])}
          <div style={grid}>
            <div style={{ marginBottom: 14, minWidth: 0 }}>
              <Select write value={c.harness}
                // A model belongs to its assistant: changing one clears the other.
                onChange={harness => setChoice(level, { harness, model: '', effort: '' })}
                // @harness-adapters-only: same reason as the import.
                options={[{ value: '', label: pt ? 'Qualquer assistente' : 'Any assistant' }, ...HARNESS_ORDER.map(h => ({ value: h, label: HARNESS_LABELS[h] }))]} />
            </div>
            <div style={{ marginBottom: 14, minWidth: 0 }}>
              <Select write value={c.model} onChange={model => setChoice(level, { model })}
                options={[
                  { value: '', label: pt ? 'Modelo padrão da CLI' : 'CLI default model' },
                  ...(c.model && !models.some(m => m.id === c.model) ? [{ value: c.model, label: c.model }] : []),
                  ...models.map(m => ({ value: m.id, label: m.label })),
                ]}
                creatable={{ label: t => (pt ? `Usar "${t}"` : `Use "${t}"`), onCreate: model => setChoice(level, { model }) }} />
            </div>
            <FieldInput isMobile={isMobile} label={`${name}: ${pt ? 'esforço' : 'effort'}`} hideLabel placeholder={pt ? 'Esforço (opcional)' : 'Effort (optional)'}
              value={c.effort} onChange={effort => setChoice(level, { effort })} />
          </div>
        </div>
      })}
      <div style={grid}>
        <div style={{ minWidth: 0 }}>
          {heading(pt ? 'Especialistas' : 'Specialists', saved.resolved.from.specialists)}
          <div style={{ marginBottom: 14 }}>
            <Select write value={form.specialists} onChange={specialists => set({ specialists })}
              options={[{ value: '', label: unset }, ...FLOW_SPECIALISTS.map(v => ({ value: v, label: v }))]} />
          </div>
        </div>
        <div style={{ minWidth: 0 }}>
          {heading(pt ? 'Relato' : 'Report', saved.resolved.from.report)}
          <div style={{ marginBottom: 14 }}>
            <Select write value={form.report} onChange={report => set({ report })}
              options={[{ value: '', label: unset }, ...FLOW_REPORTS.map(v => ({ value: v, label: v }))]} />
          </div>
        </div>
        <div style={{ minWidth: 0 }}>
          {heading(pt ? 'Máximo de sessões' : 'Max sessions', saved.resolved.from.maxSessions)}
          <FieldInput isMobile={isMobile} label={pt ? 'Máximo de sessões' : 'Max sessions'} hideLabel type="number" min={1} placeholder={unset}
            value={form.maxSessions} onChange={maxSessions => set({ maxSessions })} />
        </div>
      </div>
      <p style={{ fontSize: 11.5, color: 'var(--text-tertiary)', margin: '10px 0' }}>
        {pt ? 'Relato e máximo de sessões ainda são só guardados.' : 'Report and max sessions are only stored for now.'}
      </p>
      {saved.resolved.invalid.length > 0 && <p role="alert" style={{ fontSize: 12, color: '#ef4444' }}>
        {pt ? 'Ignorado, valor inválido no arquivo: ' : 'Ignored, not a valid stored value: '}{saved.resolved.invalid.map(i => i.field).join(', ')}
      </p>}
      <Button write kind="primary" disabled={!dirty || saving} onClick={() => void save()}>{saving ? (pt ? 'Salvando…' : 'Saving…') : (pt ? 'Salvar política' : 'Save policy')}</Button>
    </>}
    {notice && <p role={notice.error ? 'alert' : 'status'} style={{ fontSize: 12.5 }}>{notice.text}</p>}
  </section>
}
