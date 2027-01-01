/**
 * NayPage (`/nay`) — the ONE fixed Nay conversation, full size. The chat is the workspace's own
 * `SessionChat`; visiting never starts a session (that spends the person's quota). See docs/nay.md.
 */
import { useCallback, useEffect, useState, type CSSProperties, type ReactNode } from 'react'
import { useOutletContext } from 'react-router-dom'
import { Loader2 } from 'lucide-react'
import { sessionRunning } from '@agentistics/tui/control/session-dimensions'
import { PageHeader } from '../components/nav/PageHeader'
import { SessionChat } from '../components/sessions/SessionChat'
import { useIsMobile } from '../hooks/useIsMobile'
import type { AppContext } from '../lib/app-context'
import { useFleet, useFleetIndex } from '../lib/fleet'
import { composerMetrics, fleetKeyOf, loadNayFixed, nayFixedRow, openNayFixed, useNayFixed, useNayPageOffered, type NayFixedView } from '../lib/nayFixed'
import { ConfirmModal, dialogButtonStyle } from './settings/primitives'

/** How long a session just started may be missing from the fleet before the page stops saying so. */
const ARRIVAL_MS = 20_000
/** A request changes state without any session appearing or ending, which is all the fleet would say. */
const REQUESTS_MS = 5_000

const line: CSSProperties = { margin: '0 0 8px', fontSize: 13, color: 'var(--text-secondary)', lineHeight: 1.5 }

/** What was handed to the workstreams and is not closed yet, exactly as stored. */
function Handoffs({ view, pt, isMobile }: { view: NayFixedView; pt: boolean; isMobile: boolean }) {
  if (view.state !== 'ready') return null
  const requests = view.requests ?? []
  return (
    <>
      {view.handoffBlocked && <p role="status" style={line}>{pt
        ? 'Esta conversa roda sem o servidor MCP do agentistics (Configurações → Chat), então não consegue passar pedidos adiante.'
        : 'This conversation runs without the agentistics MCP server (Settings → Chat), so it cannot hand off requests.'}</p>}
      {view.requestsUnreadable && <p role="status" style={line}>{pt ? 'Não foi possível ler os pedidos.' : 'The requests cannot be read.'}</p>}
      {requests.length > 0 && (
        <details open data-nay-requests style={{ ...line, flexShrink: 0, border: '1px solid var(--border)', borderRadius: 8, padding: '0 10px' }}>
          <summary style={{ cursor: 'pointer', fontWeight: 600, lineHeight: isMobile ? '44px' : '32px' }}>
            {pt ? 'Pedidos' : 'Requests'} ({requests.length})
          </summary>
          {/* Bounded: the composer below stays on screen however many there are. */}
          <ul style={{ listStyle: 'none', margin: 0, padding: '0 0 6px', maxHeight: 'calc(20dvh / var(--ui-zoom, 1))', overflowY: 'auto' }}>
            {requests.map(r => (
              <li key={r.id} style={{ display: 'flex', flexWrap: 'wrap', columnGap: 8, padding: '4px 0', borderTop: '1px solid var(--border)' }}>
                <strong style={{ color: r.state === 'returned' ? 'var(--anthropic-orange)' : 'var(--text-primary)' }}>
                  {r.state === 'returned' ? (pt ? 'Devolvido' : 'Returned') : (pt ? 'Aberto' : 'Open')}
                </strong>
                <span style={{ minWidth: 0, overflowWrap: 'anywhere' }}>{r.workstream ?? '—'}</span>
                <span title={r.text} style={{ flex: '1 1 160px', minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{r.text}</span>
              </li>
            ))}
          </ul>
        </details>
      )}
    </>
  )
}

export default function NayPage() {
  const ctx = useOutletContext<AppContext>()
  const lang = ctx.lang === 'pt' ? 'pt' : 'en'
  const pt = lang === 'pt'
  const isMobile = useIsMobile()
  const offered = useNayPageOffered()
  const { fleet, loading, unsupported, act } = useFleet(lang, offered)
  const rowIndex = useFleetIndex(fleet.sessions)
  const view = useNayFixed(lang, fleetKeyOf(fleet.rows), offered)
  const [busy, setBusy] = useState(false)
  const [notice, setNotice] = useState<string | null>(null)
  const [confirming, setConfirming] = useState(false)
  const [started, setStarted] = useState<{ id: string; at: number } | null>(null)

  useEffect(() => {
    if (!offered) return
    const timer = setInterval(() => { if (!document.hidden) void loadNayFixed(lang) }, REQUESTS_MS)
    return () => clearInterval(timer)
  }, [offered, lang])

  const openChat = useCallback(async (body: { fresh?: boolean; current?: string } = {}) => {
    setBusy(true)
    setNotice(null)
    const out = await openNayFixed(lang, body)
    setBusy(false)
    if (out.ok && out.id) setStarted({ id: out.id, at: Date.now() })
    else setNotice(out.message ?? (pt ? 'Não foi possível abrir a conversa.' : 'Could not open the conversation.'))
  }, [lang, pt])

  const row = nayFixedRow(fleet.rows, view)
  const running = !!row && sessionRunning(row)
  const id = view.state === 'ready' ? view.id : undefined
  const arriving = !running && !!id && started?.id === id && Date.now() - started.at < ARRIVAL_MS
  const available = offered && !unsupported
  const canStartOver = available && !!id && !busy && !arriving

  const button = (label: string, onClick: () => void, primary = false) => (
    <button type="button" data-agx-write disabled={busy} onClick={onClick}
      style={dialogButtonStyle(primary ? 'primary' : 'secondary', isMobile, busy)}>
      {label}
    </button>
  )
  const state = (text: string, extra?: ReactNode, spinning = false) => (
    <div role="status" style={{ flex: 1, minHeight: 0, overflowY: 'auto', display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'center', gap: 12, textAlign: 'center', padding: 16, color: 'var(--text-secondary)', fontSize: 14 }}>
      {spinning && <Loader2 size={18} style={{ animation: 'ag-working-spin 1s linear infinite' }} />}
      <p style={{ margin: 0, maxWidth: 420, lineHeight: 1.5 }}>{text}</p>
      {extra}
    </div>
  )
  const quota = pt ? 'Iniciar uma sessão consome a cota do assistente.' : 'Starting a session uses your assistant quota.'

  // Early returns, not an else-if chain: the quality gate counts each `else if` as one more level.
  const content = (): ReactNode => {
    if (!available) return state(pt
      ? 'A Nay não está disponível aqui: o chat está desligado ou este servidor não pode rodar sessões. Veja Configurações → Chat.'
      : 'Nay is not available here: the chat is turned off or this server cannot run sessions. See Settings → Chat.')
    if (busy) return state(pt ? 'Abrindo a conversa…' : 'Opening the conversation…', undefined, true)
    if (view.state === 'loading' || loading) return state(pt ? 'Carregando a conversa…' : 'Loading the conversation…', undefined, true)
    if (view.state === 'error') return state(view.message ?? (pt ? 'Não foi possível carregar a conversa.' : 'Could not load the conversation.'),
      view.unreadable
        ? <>
            <p style={{ margin: 0, maxWidth: 420, fontSize: 12.5 }}>{pt ? `O arquivo é guardado à parte, não apagado. ${quota}` : `The file is set aside, not deleted. ${quota}`}</p>
            {button(pt ? 'Iniciar conversa' : 'Start conversation', () => { void openChat() }, true)}
          </>
        : button(pt ? 'Tentar de novo' : 'Try again', () => { void loadNayFixed(lang) }))

    if (!id) return state(pt ? `A conversa fixa ainda não foi iniciada. ${quota}` : `The fixed conversation has not been started yet. ${quota}`,
      button(pt ? 'Iniciar conversa' : 'Start conversation', () => { void openChat() }, true))

    if (row && running) {
      const full = rowIndex.get(row.id)
      return (
        <div style={{ flex: 1, minHeight: 0, display: 'flex', flexDirection: 'column' }}>
          <SessionChat
            key={row.id}
            session={row} {...(full ? { row: full } : {})} lang={lang} act={act}
            metrics={composerMetrics(row, ctx)}
            onReopened={() => { void loadNayFixed(lang) }}
          />
        </div>
      )
    }

    if (arriving) return state(pt ? 'Iniciando a sessão…' : 'Starting the session…', undefined, true)

    return state(
      pt ? `A sessão desta conversa não está rodando. Ela é reaberta se for possível; senão, uma nova começa. ${quota}`
        : `This conversation's session is not running. It is reopened if it can be; otherwise a new one starts. ${quota}`,
      button(pt ? 'Abrir conversa' : 'Open conversation', () => { void openChat() }, true))
  }

  return (
    <div data-nay-page style={{
      flex: 1, minHeight: 0, minWidth: 0, display: 'flex', flexDirection: 'column', boxSizing: 'border-box',
      padding: isMobile ? '12px 8px 0' : '0 24px 12px',
      ['--ag-composer-ground' as string]: isMobile ? 'var(--bg-base)' : 'var(--bg-surface)',
    } as CSSProperties}>
      <PageHeader lang={lang} areaId="sessions" pageId="nay" isMobile={isMobile}
        actions={canStartOver ? [{ label: pt ? 'Começar de novo' : 'Start over', onClick: () => setConfirming(true) }] : []} />
      {notice && <p role="alert" style={{ margin: '0 0 8px', fontSize: 13, color: 'var(--anthropic-orange)' }}>{notice}</p>}
      {available && <Handoffs view={view} pt={pt} isMobile={isMobile} />}
      {content()}
      <ConfirmModal
        open={confirming}
        title={pt ? 'Começar de novo?' : 'Start over?'}
        message={pt
          ? 'A sessão atual é encerrada e fica em "Nay › Inativas". Uma nova começa no lugar e consome a cota do assistente.'
          : 'The current session is ended and stays under "Nay › Inativas". A new one takes its place and uses your assistant quota.'}
        confirmLabel={pt ? 'Começar de novo' : 'Start over'}
        cancelLabel={pt ? 'Cancelar' : 'Cancel'}
        onCancel={() => setConfirming(false)}
        onConfirm={() => { setConfirming(false); if (id) void openChat({ fresh: true, current: id }) }}
      />
    </div>
  )
}
