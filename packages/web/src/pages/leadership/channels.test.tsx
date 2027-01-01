import { describe, expect, test } from 'bun:test'
import { renderToStaticMarkup } from 'react-dom/server'
import { MemoryRouter } from 'react-router-dom'
import type { ControlSession } from '@agentistics/tui/control/session-fleet'
import type { WorkstreamView } from '@agentistics/core'
import { ChannelsContent } from './ChannelsPage'

function atWidth(width: number, render: () => string) {
  const root = globalThis as { window?: unknown }
  const previous = root.window
  root.window = { innerWidth: width, innerHeight: 900, matchMedia: () => ({ matches: width < 768, addEventListener() {}, removeEventListener() {} }) }
  try { return render() } finally { if (previous === undefined) delete root.window; else root.window = previous }
}
const row = (id: string, patch: Partial<ControlSession> = {}) => ({
  id, title: `Session ${id}`, harness: 'codex', state: 'working', stateLabel: 'Working', ...patch,
}) as ControlSession
const channel = (id: string, patch: Partial<WorkstreamView> = {}): WorkstreamView => ({
  id, name: `Channel ${id}`, subject: `Subject ${id}`, instructions: `Instructions ${id}`, repos: ['github.com/example/demo'],
  policy: {}, createdAt: '2026-01-01T00:00:00Z', updatedAt: '2026-01-01T00:00:00Z', leaders: [], ...patch,
})
const rows = [row('c'), row('l', { state: 'waiting-approval', stateLabel: 'Waiting for approval' })]
const staffed = channel('a', {
  coordinator: { id: 'c', ended: false },
  leaders: [{ id: 'l', ended: false }, { id: 'gone', title: 'Old leader', ended: true }],
})
const list = [staffed, channel('b'), channel('z', { archivedAt: '2026-02-01T00:00:00Z' })]
const noop = () => {}

for (const width of [1440, 390]) describe(`Channels at ${width}px`, () => {
  const render = (lang: 'pt' | 'en', extra: Partial<Parameters<typeof ChannelsContent>[0]> = {}) => atWidth(width, () => renderToStaticMarkup(
    <MemoryRouter><ChannelsContent lang={lang} list={list} rows={rows} onSelect={noop} onOpenSession={noop} onCreate={noop}
      onEdit={noop} onArchive={noop} onRestore={noop} onStart={noop} {...extra} /></MemoryRouter>))

  test('the list says name, subject, coordinator, live leaders and what needs the person, in both languages', () => {
    const pt = render('pt')
    for (const t of ['Canais', 'Channel a', 'Subject a', 'Working', 'Sem coordenador', 'Líderes ativos', 'Precisa de você', 'Abrir coordenador', 'Iniciar coordenador', 'Novo canal', 'Arquivados (1)']) expect(pt).toContain(t)
    const en = render('en')
    for (const t of ['Channels', 'No coordinator', 'Live leaders', 'Needs you', 'Open coordinator', 'Start coordinator', 'New channel', 'Archived (1)']) expect(en).toContain(t)
    expect(en).not.toContain('Workstream')
    // Archived channels stay folded.
    expect(en).not.toContain('Channel z')
    expect(en).toContain('min-height:44px')
  })
  test('the detail shows instructions, repositories and sessions, with ended leaders folded', () => {
    const html = render('en', { selectedId: 'a' })
    for (const t of ['Instructions a', 'github.com/example/demo', 'aria-label="Open Session c"', 'aria-label="Open Session l"', 'Ended leaders (1)', 'Edit', 'Archive']) expect(html).toContain(t)
    expect(html).not.toContain('Old leader')
    expect(html).not.toContain('Start coordinator')
    expect(render('en', { selectedId: 'b' })).toContain('Start coordinator')
    const archived = render('pt', { selectedId: 'z' })
    expect(archived).toContain('Restaurar')
    expect(archived).not.toContain('Iniciar coordenador')
  })
  test('loading, unavailable, errors and a stale fleet never claim there are none', () => {
    for (const extra of [{ list: null }, { list: null, error: 'offline' }, { unavailable: true }, { list: [], error: 'offline' }]) {
      const html = render('en', extra)
      expect(html).not.toContain('No channels yet.')
      expect(html).not.toContain('>0<')
    }
    expect(render('en', { list: null })).toContain('Loading channels…')
    expect(render('en', { list: null, error: 'offline' })).toContain('Channels could not be read: offline')
    expect(render('en', { list: [] })).toContain('No channels yet.')
    const stale = render('en', { stale: 'Offline', fleetUnknown: true })
    expect(stale).toContain('State unknown')
    expect(stale).not.toContain('Needs you')
  })
})
