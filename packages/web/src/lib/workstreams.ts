/**
 * The browser's side of `/api/workstreams`: one read that follows the server's event stream, and one
 * write. The rules are the server's (`sessions/workstream-web.ts`); nothing is decided here.
 */
import { useEffect, useState } from 'react'
import type { WorkstreamReply, WorkstreamView } from '@agentistics/core'
import { subscribeEvent } from './eventStream'

export interface WorkstreamsState {
  /** `null` = never read: the page must not claim there are none. */
  list: WorkstreamView[] | null
  /** Why the last read failed; a list from before stays on screen. */
  error: string | null
  reload: () => void
}

export async function workstreamRequest(path: string, body?: unknown): Promise<WorkstreamReply> {
  try {
    const res = await fetch(path, body === undefined ? undefined
      : { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) })
    const json = await res.json() as Partial<WorkstreamReply> & { message?: string; error?: string }
    if (typeof json.ok === 'boolean') return json as WorkstreamReply
    return { ok: false, code: 'http', message: json.message ?? json.error ?? `HTTP ${res.status}` }
  } catch (e) {
    return { ok: false, code: 'network', message: e instanceof Error ? e.message : String(e) }
  }
}

/** `liveKey` changes when a session starts or ends: that rewrites no file, so it is its own reason to read again. */
export function useWorkstreams(enabled: boolean, liveKey: string): WorkstreamsState {
  const [list, setList] = useState<WorkstreamView[] | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [tick, setTick] = useState(0)
  const reload = () => setTick(t => t + 1)
  useEffect(() => {
    if (!enabled) return
    const offChange = subscribeEvent('workstreams', reload)
    const offConnected = subscribeEvent('connected', reload)
    return () => { offChange(); offConnected() }
  }, [enabled])
  useEffect(() => {
    if (!enabled) return
    let current = true
    void workstreamRequest('/api/workstreams?all=1').then(reply => {
      if (!current) return
      if (reply.ok && 'workstreams' in reply) { setList(reply.workstreams); setError(null) }
      else setError(reply.ok ? 'bad_response' : reply.message)
    })
    return () => { current = false }
  }, [enabled, tick, liveKey])
  return { list, error, reload }
}
