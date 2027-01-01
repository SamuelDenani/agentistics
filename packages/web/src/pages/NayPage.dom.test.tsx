/**
 * `/nay` — what the page says in each state, at a phone and a desktop width, in both languages.
 * Layout (no horizontal scroll, composer visible) is checked in a real browser, not here.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import { act } from 'react'
import type { Root } from 'react-dom/client'
import { MemoryRouter, Outlet, Route, Routes } from 'react-router-dom'

let createRoot: typeof import('react-dom/client').createRoot
let NayPage: typeof import('./NayPage').default
let nay: typeof import('../lib/nayFixed')
let nudgeFleet: typeof import('../lib/fleet').nudgeFleet
let host: HTMLDivElement, root: Root
let previousAct: unknown
const realFetch = globalThis.fetch

let record: { status: number; body: Record<string, unknown> }
let state = 'exited'
let posts: unknown[] = []

const row = () => ({
  id: 's1', conversationId: 'c1', title: 'Nay', harness: 'claude', cwd: '/h/.agentistics/nay-chat', project: 'nay-chat',
  state, stateLabel: state, actionable: state !== 'exited', attached: false,
  searchFields: { name: '', folder: '', harness: '', note: '', task: '', prompt: '' },
})

beforeAll(async () => {
  GlobalRegistrator.register({ width: 1440, height: 900, url: 'http://localhost/nay' })
  window.matchMedia = (() => ({ matches: false, addEventListener() {}, removeEventListener() {} })) as never
  Object.defineProperty(window.Element.prototype, 'animate', { configurable: true, value: undefined, writable: true })
  previousAct = (globalThis as any).IS_REACT_ACT_ENVIRONMENT
  ;(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true
  createRoot = (await import('react-dom/client')).createRoot
  NayPage = (await import('./NayPage')).default
  nay = await import('../lib/nayFixed')
  nudgeFleet = (await import('../lib/fleet')).nudgeFleet
})
beforeEach(() => {
  record = { status: 200, body: { ok: true } }
  state = 'exited'
  posts = []
  ;(globalThis as any).EventSource = class { readyState = 0; addEventListener() {}; removeEventListener() {}; close() {} }
  globalThis.fetch = (async (url: unknown, init?: RequestInit) => {
    const u = String(url)
    if (u.includes('/api/fleet/nay/fixed')) {
      if (init?.method !== 'POST') return Response.json(record.body, { status: record.status })
      posts.push(JSON.parse(String(init.body)))
      return Response.json({ ok: true, id: 's2', conversationId: 'c2' })
    }
    if (u.includes('/api/fleet/chat')) return Response.json({ turns: [], live: true })
    if (u.startsWith('/api/fleet?')) return Response.json({ sessions: [{ ...row(), verbs: [] }], rows: [row()], attention: 0, tasks: [], finishedTasks: [] })
    return new Response('{}', { status: 404 })
  }) as typeof fetch
  nay.resetNayFixed()
  localStorage.clear(); sessionStorage.clear()
  host = document.createElement('div'); document.body.appendChild(host)
  root = createRoot(host)
})
afterEach(async () => {
  await act(async () => { root.unmount() })
  host.remove()
  globalThis.fetch = realFetch
})
// The store is module state and one `bun test` process runs every file: a "not offered" case left behind hides Nay in the next one.
afterAll(async () => { nay.resetNayFixed(); (globalThis as any).IS_REACT_ACT_ENVIRONMENT = previousAct; await GlobalRegistrator.unregister() })

const tick = (ms = 60) => act(async () => { await new Promise(r => setTimeout(r, ms)) })
const text = () => document.body.textContent ?? ''
const button = (label: string) => Array.from(document.querySelectorAll('button')).find(b => b.textContent === label)
/** The fleet store outlives a test and answers on its own clock: wait for what is expected. */
const until = async (ok: () => unknown) => { for (let i = 0; i < 60 && !ok(); i++) await tick(25) }
const click = async (label: string) => { await act(async () => { button(label)!.click() }); await tick() }

async function mount(lang: 'pt' | 'en', width: number) {
  ;(window as any).happyDOM.setViewport({ width, height: 900 })
  const ctx = { lang, data: null, currency: 'USD', brlRate: 5, costBasis: 'api', planBasis: { basis: null } }
  await act(async () => {
    root.render(
      <MemoryRouter initialEntries={['/nay']}>
        <Routes><Route element={<Outlet context={ctx} />}><Route path="/nay" element={<NayPage />} /></Route></Routes>
      </MemoryRouter>,
    )
  })
  // A remount does not poll at once; in the app the shell has already asked by the time /nay opens.
  await act(async () => { nudgeFleet() })
  await tick()
  await until(() => !/Carregando|Loading/.test(text()))
}

const COPY = {
  pt: { start: 'Iniciar conversa', open: 'Abrir conversa', over: 'Começar de novo', retry: 'Tentar de novo', never: 'ainda não foi iniciada', off: 'A Nay não está disponível' },
  en: { start: 'Start conversation', open: 'Open conversation', over: 'Start over', retry: 'Try again', never: 'has not been started yet', off: 'Nay is not available' },
}

for (const width of [1440, 390]) {
  for (const lang of ['pt', 'en'] as const) {
    const c = COPY[lang]
    describe(`/nay at ${width}px in ${lang}`, () => {
      test('visiting starts nothing; the button does', async () => {
        await mount(lang, width)
        expect(text()).toContain(c.never)
        expect(posts).toEqual([])
        await click(c.start)
        expect(posts).toEqual([{}])
      })

      test('a running conversation is the session chat itself', async () => {
        record.body = { ok: true, id: 's1', conversationId: 'c1' }
        state = 'waiting'
        await mount(lang, width)
        await until(() => document.querySelector('[data-nay-page] textarea'))
        if (!document.querySelector('[data-nay-page] textarea')) console.log(host.innerHTML.slice(0, 3000))
        expect(document.querySelector('[data-nay-page] textarea')).not.toBeNull()
        expect(posts).toEqual([])
      })

      test('start over asks first, and names the session being replaced', async () => {
        record.body = { ok: true, id: 's1', conversationId: 'c1' }
        await mount(lang, width)
        await until(() => button(c.open))
        expect(button(c.open)).toBeDefined()
        await click(c.over)
        expect(posts).toEqual([])
        const confirm = Array.from(document.querySelectorAll('button')).filter(b => b.textContent === c.over).at(-1)!
        await act(async () => { confirm.click() })
        await tick()
        expect(posts).toEqual([{ fresh: true, current: 's1' }])
      })

      test('lists the stored requests with workstream and state', async () => {
        record.body = {
          ok: true, id: 's1', conversationId: 'c1', handoffBlocked: 'mcp_off',
          requests: [
            { id: 'rq-1', workstream: 'Billing', state: 'open', at: '2027-01-01T00:00:00Z', text: 'ship it' },
            { id: 'rq-2', state: 'returned', at: '2027-01-01T00:00:00Z', text: 'fix it' },
          ],
        }
        await mount(lang, width)
        await until(() => document.querySelector('[data-nay-requests]'))
        const list = document.querySelector('[data-nay-requests]')!.textContent!
        for (const s of lang === 'pt' ? ['Pedidos (2)', 'Aberto', 'Devolvido'] : ['Requests (2)', 'Open', 'Returned']) expect(list).toContain(s)
        expect(list).toContain('Billing')
        expect(list).toContain('ship it')
        expect(text()).toContain(lang === 'pt' ? 'não consegue passar pedidos' : 'cannot hand off requests')
      })

      test('a failed read is an error, never "no conversation"', async () => {
        record = { status: 500, body: { ok: false } }
        await mount(lang, width)
        expect(button(c.retry)).toBeDefined()
        expect(text()).not.toContain(c.never)
      })

      test('not offered: says unavailable', async () => {
        nay.setNayPageOffered(false)
        await mount(lang, width)
        expect(text()).toContain(c.off)
        expect(text()).not.toContain(c.never)
      })
    })
  }
}
