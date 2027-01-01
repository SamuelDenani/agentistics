/** Settings → Sessions → flow policy: each value says its layer, and Save posts only what changed. */
import React, { act } from 'react'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import { resolveFlowPolicy } from '@agentistics/core'
import type { Root } from 'react-dom/client'

let createRoot: typeof import('react-dom/client').createRoot
let mod: typeof import('./FlowPolicySettings')
const originalFetch = globalThis.fetch
beforeAll(async () => {
  GlobalRegistrator.register({ width: 1440, height: 900 })
  ;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
  window.matchMedia = (() => ({ matches: false, addEventListener() {}, removeEventListener() {} })) as unknown as typeof window.matchMedia
  createRoot = (await import('react-dom/client')).createRoot
  mod = await import('./FlowPolicySettings')
})
afterAll(async () => { globalThis.fetch = originalFetch; await GlobalRegistrator.unregister() })

let host: HTMLDivElement, root: Root, posts: unknown[], answer: (body: unknown) => unknown
const reply = (global: unknown) => ({ ok: true, global, resolved: resolveFlowPolicy(global) })
beforeEach(() => {
  posts = []
  answer = () => reply({ specialists: 'none', models: { worker: { harness: 'claude', model: 'haiku' } } })
  globalThis.fetch = (async (_url: RequestInfo | URL, init?: RequestInit) => {
    if (init?.method !== 'POST') return Response.json(reply({ specialists: 'aipe', models: { worker: { harness: 'claude', model: 'haiku' } }, report: 'loud' }))
    posts.push(JSON.parse(String(init.body)))
    return Response.json(answer(posts.at(-1)))
  }) as typeof fetch
  host = document.createElement('div'); document.body.appendChild(host); root = createRoot(host)
})
afterEach(() => { act(() => root.unmount()); host.remove() })

const tick = () => new Promise(r => setTimeout(r, 20))
const mount = async (pt = false) => {
  await act(async () => { root.render(<mod.default pt={pt} isMobile={false} />) })
  await act(tick)
}
const sources = () => Array.from(host.querySelectorAll('[data-flow-source]'), e => e.textContent)
const save = () => Array.from(host.querySelectorAll('button')).find(b => /Save policy|Salvar política|Saving/.test(b.textContent ?? ''))!
/** React reads the native setter's value, not an assignment through its own tracker. */
const type = async (input: HTMLInputElement, value: string) => {
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, value)
    input.dispatchEvent(new Event('input', { bubbles: true }))
  })
}

describe('flow policy settings', () => {
  test('says where each value comes from and what it ignored', async () => {
    await mount()
    // director, coordinator, lead, worker, specialists, report, max sessions
    expect(sources()).toEqual(['from: default', 'from: default', 'from: default', 'from: global', 'from: global', 'from: default', 'from: default'])
    expect(host.querySelector('[role="alert"]')!.textContent).toContain('report')
    expect(save().disabled).toBe(true)
  })

  test('Save posts only the changed field, then shows the new source', async () => {
    await mount()
    await type(host.querySelector('input[type="number"]')!, '3')
    expect(save().disabled).toBe(false)
    await act(async () => { save().click(); await tick() })
    expect(posts).toEqual([{ patch: { maxSessions: 3 } }])
    expect(sources()[4]).toBe('from: global')
    expect(host.querySelector('[role="status"]')!.textContent).toBe('Saved')
  })

  test('a refusal is shown in the server\'s words', async () => {
    answer = () => ({ ok: false, code: 'invalid_value', message: 'Not a valid flow policy value.' })
    await mount(true)
    await type(host.querySelector('input[type="number"]')!, '0')
    await act(async () => { save().click(); await tick() })
    expect(Array.from(host.querySelectorAll('[role="alert"]'), e => e.textContent)).toContain('Not a valid flow policy value.')
  })
})

describe('flowPolicyPatch', () => {
  test('a cleared choice and a cleared field are removals', () => {
    const empty = { harness: '', model: '', effort: '' }
    const before = { models: { director: empty, coordinator: empty, lead: { harness: 'claude', model: 'opus', effort: '' }, worker: empty }, specialists: 'aipe', report: '', maxSessions: '4' }
    const after = { ...before, models: { ...before.models, lead: empty, worker: { harness: '', model: ' sonnet ', effort: '' } }, specialists: '', maxSessions: '' }
    expect(mod.flowPolicyPatch(before, after)).toEqual({ models: { lead: null, worker: { model: 'sonnet' } }, specialists: null, maxSessions: null })
    expect(mod.flowPolicyPatch(before, before)).toEqual({})
  })
})
