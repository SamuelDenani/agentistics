import { useState } from 'react'
import { useNavigate, useOutletContext, useSearchParams } from 'react-router-dom'
import { ACTIVE_STATES, type ControlSession } from '@agentistics/tui/control/session-fleet'
import { needsOwner, stripRolePrefix, type WorkstreamLiveSession, type WorkstreamMember, type WorkstreamView } from '@agentistics/core'
import type { AppContext } from '../../lib/app-context'
import { useFleet } from '../../lib/fleet'
import { useWorkstreams, workstreamRequest } from '../../lib/workstreams'
import { useIsMobile } from '../../hooks/useIsMobile'
import { PageHeader, type PageAction } from '../../components/nav/PageHeader'
import { Pill } from '../../components/Pill'
import { Drawer } from '../../components/Drawer'
import { Disclosure } from '../../components/Disclosure'
import { Field, inputStyle } from '../../components/sessions/formBits'
import { NewSessionModal } from '../../components/sessions/NewSessionModal'
import { Button, ConfirmModal, DialogActions, RecordCard, RecordCardAction } from '../settings/primitives'

type Lang = 'pt' | 'en'

export default function ChannelsPage() {
  const { lang, capabilities } = useOutletContext<AppContext>()
  const enabled = capabilities?.localShell !== false
  const navigate = useNavigate()
  const [params, setParams] = useSearchParams()
  const { fleet, loading, unsupported, stale } = useFleet(lang, enabled)
  const liveKey = fleet.rows.filter(r => (ACTIVE_STATES as readonly string[]).includes(r.state)).map(r => r.id).sort().join()
  const { list, error, reload } = useWorkstreams(enabled, liveKey)
  const [form, setForm] = useState<WorkstreamView | 'new' | null>(null)
  const [archiving, setArchiving] = useState<WorkstreamView | null>(null)
  const [starting, setStarting] = useState<WorkstreamView | null>(null)
  const [failure, setFailure] = useState<string | null>(null)
  const select = (id: string | null) => { setFailure(null); setParams(id ? { channel: id } : {}) }
  const openSession = (id: string) => navigate(`/sessions/${encodeURIComponent(id)}`)

  return <>
    <ChannelsContent lang={lang} list={list} rows={fleet.rows} selectedId={params.get('channel')}
      unavailable={!enabled || unsupported} fleetUnknown={loading || !!stale} error={error} stale={stale} failure={failure}
      onSelect={select} onOpenSession={openSession} onCreate={() => setForm('new')} onEdit={setForm} onArchive={setArchiving} onStart={setStarting}
      onRestore={w => void workstreamRequest(`/api/workstreams/${w.id}`, { op: 'restore' }).then(r => { setFailure(r.ok ? null : r.message); reload() })} />
    {form && <ChannelForm key={form === 'new' ? 'new' : form.id} lang={lang} channel={form === 'new' ? undefined : form}
      onClose={() => setForm(null)} onSaved={id => { setForm(null); reload(); select(id) }} />}
    {archiving && <ArchiveChannel lang={lang} channel={archiving} onClose={() => setArchiving(null)}
      onDone={() => { setArchiving(null); reload(); select(null) }} onOpenSession={openSession} />}
    {starting && <NewSessionModal lang={lang} initialCoordinator={{ workstream: starting.id, name: starting.name }}
      onClose={() => setStarting(null)} onStarted={id => { setStarting(null); reload(); if (id) openSession(id) }} />}
  </>
}

/** The fleet row a member is drawn as: its current id, else the conversation it holds. */
function rowOf(rows: readonly ControlSession[], m: WorkstreamMember): ControlSession | undefined {
  return rows.find(r => r.id === m.id) ?? (m.conversationId ? rows.find(r => r.conversationId === m.conversationId) : undefined)
}

function coordinatorState(w: WorkstreamView, rows: readonly ControlSession[], fleetUnknown: boolean, pt: boolean): string {
  const c = w.coordinator
  if (!c) return pt ? 'Sem coordenador' : 'No coordinator'
  if (c.ended) return pt ? 'Coordenador encerrado' : 'Coordinator ended'
  if (fleetUnknown) return pt ? 'Estado desconhecido' : 'State unknown'
  return rowOf(rows, c)?.stateLabel ?? (pt ? 'Iniciando' : 'Starting')
}

const live = (w: WorkstreamView) => w.leaders.filter(l => !l.ended)

function needsPerson(w: WorkstreamView, rows: readonly ControlSession[]): boolean {
  const members = [...(w.coordinator && !w.coordinator.ended ? [w.coordinator] : []), ...live(w)]
  return members.some(m => { const row = rowOf(rows, m); return !!row && needsOwner(row) })
}

/** Fixture-friendly composition; the live page supplies the channels, the fleet and the actions. */
export function ChannelsContent({ lang, list, rows, selectedId, unavailable = false, fleetUnknown = false, error, stale, failure,
  onSelect, onOpenSession, onCreate, onEdit, onArchive, onRestore, onStart }: {
  lang: Lang; list: readonly WorkstreamView[] | null; rows: readonly ControlSession[]; selectedId?: string | null
  unavailable?: boolean; fleetUnknown?: boolean; error?: string | null; stale?: string | null; failure?: string | null
  onSelect: (id: string | null) => void; onOpenSession: (id: string) => void; onCreate: () => void
  onEdit: (w: WorkstreamView) => void; onArchive: (w: WorkstreamView) => void; onRestore: (w: WorkstreamView) => void; onStart: (w: WorkstreamView) => void
}) {
  const pt = lang === 'pt'
  const isMobile = useIsMobile()
  const [showArchived, setShowArchived] = useState(false)
  const header = (status?: string, actions: readonly PageAction[] = [], title?: string) =>
    <PageHeader lang={lang} areaId="sessions" pageId="channels" isMobile={isMobile} status={status} actions={actions} {...(title ? { title } : {})} />
  const notes = <>
    {stale && <p role="status">{stale}</p>}
    {error && <p role="status">{pt ? `Não foi possível ler os canais: ${error}` : `Channels could not be read: ${error}`}</p>}
    {failure && <p role="alert">{failure}</p>}
  </>

  if (unavailable || !list) return <div style={{ minWidth: 0 }}>
    {header()}
    {unavailable ? <p role="status">{pt ? 'A liderança não está disponível nesta instância.' : 'Leadership is unavailable on this instance.'}</p>
      : error ? notes
      : <p role="status">{pt ? 'Carregando canais…' : 'Loading channels…'}</p>}
  </div>

  const active = list.filter(w => !w.archivedAt)
  const archived = list.filter(w => w.archivedAt)
  const selected = selectedId ? list.find(w => w.id === selectedId) : undefined
  const openMember = (m: WorkstreamMember) => onOpenSession(rowOf(rows, m)?.id ?? m.id)
  const running = (w: WorkstreamView) => w.coordinator && !w.coordinator.ended ? w.coordinator : undefined

  if (selected) {
    const member = (m: WorkstreamMember) => {
      const row = rowOf(rows, m)
      const name = stripRolePrefix(row?.title ?? m.title ?? m.id)
      return <li key={m.id} style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
        <Button style={{ minHeight: 44, width: isMobile ? '100%' : undefined, whiteSpace: 'normal', overflowWrap: 'anywhere', textAlign: 'left' }}
          aria-label={pt ? `Abrir ${name}` : `Open ${name}`} onClick={() => openMember(m)}>{name}</Button>
        <Pill tone={!m.ended && row && needsOwner(row) ? 'warn' : !m.ended && row?.state === 'working' ? 'ok' : 'neutral'}>
          {m.ended ? (pt ? 'Encerrada' : 'Ended') : fleetUnknown || !row ? (pt ? 'Estado desconhecido' : 'State unknown') : row.stateLabel}
        </Pill>
      </li>
    }
    const members = (items: readonly WorkstreamMember[]) =>
      <ul style={{ listStyle: 'none', margin: 0, padding: 0, display: 'flex', flexDirection: 'column', gap: 8 }}>{items.map(member)}</ul>
    const heading = (text: string) => <h2 style={{ fontSize: 14, margin: '20px 0 8px', color: 'var(--text-primary)' }}>{text}</h2>
    const text = (value: string, empty: string) =>
      <p style={{ margin: 0, fontSize: 13, color: value ? 'var(--text-secondary)' : 'var(--text-tertiary)', whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>{value || empty}</p>
    const ended = selected.leaders.filter(l => l.ended)
    return <div style={{ minWidth: 0 }}>
      <div style={{ paddingTop: isMobile ? 0 : 12 }}>
        <Button style={{ minHeight: 44, width: 'auto' }} onClick={() => onSelect(null)}>{pt ? '← Canais' : '← Channels'}</Button>
      </div>
      {header(selected.archivedAt ? (pt ? 'Arquivado' : 'Archived') : coordinatorState(selected, rows, fleetUnknown, pt),
        selected.archivedAt ? [{ label: pt ? 'Restaurar' : 'Restore', primary: true, onClick: () => onRestore(selected) }]
          : [{ label: pt ? 'Editar' : 'Edit', onClick: () => onEdit(selected) }, { label: pt ? 'Arquivar' : 'Archive', onClick: () => onArchive(selected) }],
        selected.name)}
      {notes}
      {heading(pt ? 'Assunto' : 'Subject')}
      {text(selected.subject, pt ? 'Sem assunto.' : 'No subject.')}
      {heading(pt ? 'Instruções' : 'Instructions')}
      {text(selected.instructions, pt ? 'Sem instruções.' : 'No instructions.')}
      {heading(pt ? 'Repositórios' : 'Repositories')}
      {text(selected.repos.join('\n'), pt ? 'Nenhum repositório.' : 'No repositories.')}
      {heading(pt ? 'Coordenador' : 'Coordinator')}
      {selected.coordinator ? members([selected.coordinator]) : text('', pt ? 'Sem coordenador.' : 'No coordinator.')}
      {!selected.archivedAt && !running(selected) && <div style={{ marginTop: 8 }}>
        <Button write kind="primary" style={{ minHeight: 44 }} onClick={() => onStart(selected)}>{pt ? 'Iniciar coordenador' : 'Start coordinator'}</Button>
      </div>}
      {heading(pt ? 'Líderes' : 'Leaders')}
      {live(selected).length ? members(live(selected)) : text('', pt ? 'Nenhum líder ativo.' : 'No live leaders.')}
      {ended.length > 0 && <div style={{ marginTop: 8 }}>
        <Disclosure open={showArchived} onToggle={() => setShowArchived(v => !v)} panelId="ended-leaders" buttonStyle={{ minHeight: 44, padding: 0 }}
          header={chevron => <>{chevron}<span style={{ fontSize: 13, color: 'var(--text-secondary)' }}>{pt ? `Líderes encerrados (${ended.length})` : `Ended leaders (${ended.length})`}</span></>}>
          {members(ended)}
        </Disclosure>
      </div>}
    </div>
  }

  const card = (w: WorkstreamView) => {
    const coordinator = running(w)
    const needs = !w.archivedAt && !fleetUnknown && needsPerson(w, rows)
    return <RecordCard key={w.id} fieldLayout="stacked" title={w.name}
      onClick={() => coordinator ? openMember(coordinator) : onSelect(w.id)}
      badge={needs ? <Pill tone="warn">{pt ? 'Precisa de você' : 'Needs you'}</Pill> : undefined}
      fields={[
        ...(w.subject ? [{ label: pt ? 'Assunto' : 'Subject', value: w.subject }] : []),
        ...(w.archivedAt ? [] : [
          { label: pt ? 'Coordenador' : 'Coordinator', value: coordinatorState(w, rows, fleetUnknown, pt) },
          { label: pt ? 'Líderes ativos' : 'Live leaders', value: live(w).length },
        ]),
      ]}
      actions={<>
        <RecordCardAction label={pt ? `Detalhes de ${w.name}` : `Details of ${w.name}`} onClick={() => onSelect(w.id)}>{pt ? 'Detalhes' : 'Details'}</RecordCardAction>
        {w.archivedAt ? <RecordCardAction write label={pt ? `Restaurar ${w.name}` : `Restore ${w.name}`} onClick={() => onRestore(w)}>{pt ? 'Restaurar' : 'Restore'}</RecordCardAction>
          : coordinator ? <RecordCardAction label={pt ? `Abrir o coordenador de ${w.name}` : `Open the coordinator of ${w.name}`} onClick={() => openMember(coordinator)}>{pt ? 'Abrir coordenador' : 'Open coordinator'}</RecordCardAction>
          : <RecordCardAction write label={pt ? `Iniciar coordenador de ${w.name}` : `Start the coordinator of ${w.name}`} onClick={() => onStart(w)}>{pt ? 'Iniciar coordenador' : 'Start coordinator'}</RecordCardAction>}
      </>} />
  }
  const grid = (items: readonly WorkstreamView[]) =>
    <div style={{ display: 'grid', gridTemplateColumns: isMobile ? 'minmax(0, 1fr)' : 'repeat(auto-fit, minmax(min(100%, 300px), 1fr))', gap: 12 }}>{items.map(card)}</div>

  return <div style={{ minWidth: 0 }}>
    {header(undefined, [{ label: pt ? 'Novo canal' : 'New channel', primary: true, onClick: onCreate }])}
    {notes}
    {!error && active.length === 0 && <p>{pt ? 'Nenhum canal ainda.' : 'No channels yet.'}</p>}
    {grid(active)}
    {archived.length > 0 && <div style={{ marginTop: 16 }}>
      <Disclosure open={showArchived} onToggle={() => setShowArchived(v => !v)} panelId="archived-channels" buttonStyle={{ minHeight: 44, padding: 0 }}
        header={chevron => <>{chevron}<span style={{ fontSize: 13, color: 'var(--text-secondary)' }}>{pt ? `Arquivados (${archived.length})` : `Archived (${archived.length})`}</span></>}>
        {grid(archived)}
      </Disclosure>
    </div>}
  </div>
}

export function ChannelForm({ lang, channel, onClose, onSaved }: {
  lang: Lang; channel?: WorkstreamView | undefined; onClose: () => void; onSaved: (id: string) => void
}) {
  const pt = lang === 'pt'
  const isMobile = useIsMobile()
  const initial = { name: channel?.name ?? '', subject: channel?.subject ?? '', instructions: channel?.instructions ?? '', repos: channel?.repos.join('\n') ?? '' }
  const [value, setValue] = useState(initial)
  const [busy, setBusy] = useState(false)
  const [notice, setNotice] = useState<string | null>(null)
  const dirty = JSON.stringify(value) !== JSON.stringify(initial)
  const save = async () => {
    setBusy(true); setNotice(null)
    const reply = await workstreamRequest(channel ? `/api/workstreams/${channel.id}` : '/api/workstreams',
      { ...value, repos: value.repos.split('\n').map(r => r.trim()).filter(Boolean) })
    setBusy(false)
    if (reply.ok && 'workstream' in reply) onSaved(reply.workstream.id)
    else setNotice(reply.ok ? 'bad_response' : reply.message)
  }
  const style = { ...inputStyle, paddingLeft: 12, fontSize: isMobile ? 16 : 13, minHeight: isMobile ? 44 : undefined }
  const input = (key: keyof typeof initial, label: string, rows?: number, hint?: string) =>
    <Field label={label} {...(hint ? { hint } : {})}>
      {rows ? <textarea aria-label={label} rows={rows} style={{ ...style, resize: 'vertical' }} value={value[key]} onChange={e => setValue(v => ({ ...v, [key]: e.target.value }))} />
        : <input aria-label={label} style={style} value={value[key]} onChange={e => setValue(v => ({ ...v, [key]: e.target.value }))} />}
    </Field>
  return <Drawer open lang={lang} dirty={dirty} onClose={onClose} title={channel ? (pt ? 'Editar canal' : 'Edit channel') : (pt ? 'Novo canal' : 'New channel')}>
    <form onSubmit={e => { e.preventDefault(); void save() }} style={{ display: 'flex', flexDirection: 'column', gap: 16 }}>
      {input('name', pt ? 'Nome' : 'Name')}
      {input('subject', pt ? 'Assunto' : 'Subject')}
      {input('instructions', pt ? 'Instruções' : 'Instructions', 6)}
      {input('repos', pt ? 'Repositórios' : 'Repositories', 3, pt ? 'Um por linha.' : 'One per line.')}
      {notice && <p role="alert">{notice}</p>}
      <DialogActions>
        <Button write kind="primary" type="submit" disabled={busy || !value.name.trim()}>{pt ? 'Salvar' : 'Save'}</Button>
      </DialogActions>
    </form>
  </Drawer>
}

export function ArchiveChannel({ lang, channel, onClose, onDone, onOpenSession }: {
  lang: Lang; channel: WorkstreamView; onClose: () => void; onDone: () => void; onOpenSession: (id: string) => void
}) {
  const pt = lang === 'pt'
  const [busy, setBusy] = useState(false)
  const [refusal, setRefusal] = useState<{ message: string; sessions?: WorkstreamLiveSession[] } | null>(null)
  const archive = async () => {
    setBusy(true); setRefusal(null)
    const reply = await workstreamRequest(`/api/workstreams/${channel.id}`, { op: 'archive' })
    setBusy(false)
    if (reply.ok) onDone()
    else setRefusal(reply)
  }
  return <ConfirmModal open busy={busy} title={pt ? `Arquivar ${channel.name}?` : `Archive ${channel.name}?`}
    message={pt ? 'O canal sai da lista. Nenhuma sessão é encerrada.' : 'The channel leaves the list. No session is ended.'}
    confirmLabel={pt ? 'Arquivar' : 'Archive'} cancelLabel={pt ? 'Cancelar' : 'Cancel'} onConfirm={() => void archive()} onCancel={onClose}>
    {refusal && <div role="alert">
      <p>{refusal.message}</p>
      {refusal.sessions?.map(s => <Button key={s.id} style={{ minHeight: 44, marginBottom: 8, width: '100%' }} onClick={() => onOpenSession(s.id)}>
        {pt ? 'Abrir' : 'Open'} {s.title ?? s.id} ({s.as === 'coordinator' ? (pt ? 'coordenador' : 'coordinator') : (pt ? 'líder' : 'leader')})
      </Button>)}
    </div>}
  </ConfirmModal>
}
