import { describe, expect, test } from 'bun:test'
import {
  archiveWorkstream, createWorkstream, editWorkstream, emptyWorkstreamsDoc, parseWorkstreamsDoc,
  resolveWorkstream, restoreWorkstream, type WorkstreamsDoc,
} from './workstream'

const NOW = '2026-01-01T00:00:00.000Z'
const LATER = '2026-01-02T00:00:00.000Z'

function add(doc: WorkstreamsDoc, name: string, id: string): WorkstreamsDoc {
  const r = createWorkstream(doc, { name }, id, NOW)
  if (!r.ok) throw new Error(r.error)
  return r.doc
}

describe('workstream', () => {
  const doc = add(add(emptyWorkstreamsDoc(), 'billing', 'w-aaaa000001'), 'billing', 'w-aaaa000002')

  test('a repeated name is ambiguous, the id still resolves', () => {
    expect(resolveWorkstream(doc, 'billing')).toEqual({ ok: false, error: 'ambiguous_workstream' })
    expect(resolveWorkstream(doc, 'w-aaaa000002')).toMatchObject({ ok: true, workstream: { id: 'w-aaaa000002' } })
  })

  test('a prefix resolves only when it is unique', () => {
    const one = add(doc, 'search', 'w-bbbb000001')
    expect(resolveWorkstream(one, 'w-bb')).toMatchObject({ ok: true, workstream: { name: 'search' } })
    expect(resolveWorkstream(one, 'w-aaaa')).toEqual({ ok: false, error: 'ambiguous_workstream' })
    expect(resolveWorkstream(one, '')).toEqual({ ok: false, error: 'unknown_workstream' })
    expect(resolveWorkstream(one, 'nothing')).toEqual({ ok: false, error: 'unknown_workstream' })
  })

  test('a blank name is refused on create and on edit', () => {
    expect(createWorkstream(doc, { name: '  ' }, 'w-cccc000001', NOW)).toEqual({ ok: false, error: 'invalid_name' })
    expect(editWorkstream(doc, 'w-aaaa000001', { name: '' }, LATER)).toEqual({ ok: false, error: 'invalid_name' })
  })

  test('edit, archive and restore keep everything else', () => {
    const edited = editWorkstream(doc, 'w-aaaa000001', { subject: 's', repos: ['a/b'], policy: { x: [1] } }, LATER)
    if (!edited.ok) throw new Error(edited.error)
    const archived = archiveWorkstream(edited.doc, 'w-aaaa000001', LATER)
    if (!archived.ok) throw new Error(archived.error)
    expect(archived.workstream).toEqual({ ...edited.workstream, archivedAt: LATER })
    const restored = restoreWorkstream(archived.doc, 'w-aaaa000001', LATER)
    if (!restored.ok) throw new Error(restored.error)
    expect(restored.workstream).toEqual(edited.workstream)
    expect(restored.doc.workstreams).toHaveLength(2)
  })

  test('unreadable is not the same as newer', () => {
    expect(parseWorkstreamsDoc('{')).toBeNull()
    expect(parseWorkstreamsDoc('{"version":1,"workstreams":[{"id":"w-1"}]}')).toBeNull()
    expect(parseWorkstreamsDoc('{"version":2,"workstreams":{}}')).toMatchObject({ version: 2, workstreams: [] })
  })
})
