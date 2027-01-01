/**
 * nayFixed.ts — the browser's side of the ONE fixed Nay conversation (`/nay`).
 *
 * The server says which session it is (`GET /api/fleet/nay/fixed`). One store for the page and the
 * dock, so the two can never disagree about it (and draw it twice).
 */
import { useEffect, useSyncExternalStore } from 'react'
import type { SessionMeta } from '@agentistics/core'
import type { ControlSession } from '@agentistics/tui/control/session-fleet'
import { sessionRunning } from '@agentistics/tui/control/session-dimensions'
import type { SessionComposerMetrics } from '../components/sessions/SessionChat'
import type { AppContext } from './app-context'
import { sessionPlanFactor } from './costBasis'

/** A request of the fixed conversation that is not closed, as the server has it stored. */
export interface NayRequest { id: string; workstream?: string; state: 'open' | 'returned'; at: string; text: string }

interface Handoffs { requests?: NayRequest[]; requestsUnreadable?: boolean; handoffBlocked?: 'mcp_off' }

export type NayFixedView =
  | { state: 'loading' }
  | { state: 'error'; message?: string; unreadable?: boolean }
  /** No `id` = no conversation has ever been started. */
  | ({ state: 'ready'; id?: string; conversationId?: string } & Handoffs)

interface Reply extends Handoffs { ok?: boolean; message?: string; id?: string; conversationId?: string; error?: string }

function store<T>(initial: T) {
  let value = initial
  const listeners = new Set<() => void>()
  return {
    get: () => value,
    set(next: T) { value = next; for (const l of listeners) l() },
    subscribe(cb: () => void) { listeners.add(cb); return () => { listeners.delete(cb) } },
  }
}

const views = store<NayFixedView>({ state: 'loading' })
const offered = store(true)
/** Bumped by every request: an answer that arrives after a newer question is dropped. */
let asked = 0

export function resetNayFixed(): void {
  asked++
  views.set({ state: 'loading' })
  offered.set(true)
}

const ready = (r: Reply): NayFixedView => ({
  state: 'ready', ...(r.id ? { id: r.id } : {}), ...(r.conversationId ? { conversationId: r.conversationId } : {}),
  ...(r.requests ? { requests: r.requests } : {}), ...(r.requestsUnreadable ? { requestsUnreadable: true } : {}),
  ...(r.handoffBlocked ? { handoffBlocked: r.handoffBlocked } : {}),
})

export async function loadNayFixed(lang: 'pt' | 'en'): Promise<void> {
  const n = ++asked
  let next: NayFixedView
  try {
    const res = await fetch(`/api/fleet/nay/fixed?lang=${lang}`)
    const r = await res.json() as Reply
    next = res.ok && r.ok ? ready(r) : { state: 'error', ...(r.message ? { message: r.message } : {}), ...(r.error === 'unreadable' ? { unreadable: true } : {}) }
  } catch {
    next = { state: 'error' }
  }
  if (n !== asked) return
  // A failed re-read says nothing new: keep what was last known.
  if (next.state === 'error' && views.get().state === 'ready') return
  views.set(next)
}

/** Open (or, with `fresh`, start over). The server reuses the live session; only it starts one. */
export async function openNayFixed(lang: 'pt' | 'en', body: { fresh?: boolean; current?: string } = {}): Promise<Reply> {
  try {
    const res = await fetch(`/api/fleet/nay/fixed?lang=${lang}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    })
    const r = await res.json() as Reply
    if (res.ok && r.ok && r.id) { asked++; views.set(ready(r)); return r }
    const message = r.message === 'chat_disabled'
      ? (lang === 'pt' ? 'O chat está desligado em Configurações → Chat.' : 'The chat is turned off in Settings → Chat.')
      : r.message
    return { ok: false, ...(message ? { message } : {}) }
  } catch {
    return { ok: false, message: lang === 'pt' ? 'Não foi possível falar com o servidor.' : 'Could not reach the server.' }
  }
}

/** `key` is the fleet's shape: a session appearing or ending is when the answer can have changed. */
export function useNayFixed(lang: 'pt' | 'en', key: string, enabled = true): NayFixedView {
  useEffect(() => { if (enabled) void loadNayFixed(lang) }, [lang, key, enabled])
  return useSyncExternalStore(views.subscribe, views.get, views.get)
}

export function fleetKeyOf(rows: readonly ControlSession[]): string {
  return rows.map(r => `${r.id}:${sessionRunning(r) ? 1 : 0}`).join()
}

/** The fleet row of the fixed conversation, a running one before an ended one. */
export function nayFixedRow(rows: readonly ControlSession[], view: NayFixedView): ControlSession | undefined {
  if (view.state !== 'ready' || !view.id) return undefined
  const byId = rows.find(r => r.id === view.id)
  if (byId && sessionRunning(byId)) return byId
  const conv = view.conversationId
  return (conv ? rows.find(r => r.conversationId === conv && sessionRunning(r)) : undefined) ?? byId
}

/** Whether this machine offers Nay (and may reopen and end her session): `App` says, the nav listens. */
export const setNayPageOffered = (next: boolean): void => { if (next !== offered.get()) offered.set(next) }
export const useNayPageOffered = (): boolean => useSyncExternalStore(offered.subscribe, offered.get, offered.get)

export function composerMetrics(s: ControlSession, ctx: Pick<AppContext, 'data' | 'currency' | 'brlRate' | 'costBasis' | 'planBasis'>): SessionComposerMetrics {
  const meta: SessionMeta | undefined = s.conversationId !== undefined
    ? ctx.data?.sessions?.find(x => x.session_id === s.conversationId)
    : undefined
  return { meta, currency: ctx.currency, brlRate: ctx.brlRate, costBasis: ctx.costBasis, planFactor: sessionPlanFactor(ctx.planBasis.basis, s.harness) }
}
