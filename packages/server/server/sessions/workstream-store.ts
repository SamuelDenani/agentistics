/**
 * workstream-store.ts — `workstreams.json`. The rules are `@agentistics/core`'s `workstream.ts`;
 * this is the lock, the durable write and what happens to bytes that cannot be read.
 * See docs/workstreams.md.
 */
import { readFile } from 'node:fs/promises'
import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import {
  WORKSTREAMS_VERSION, emptyWorkstreamsDoc, parseWorkstreamsDoc,
  type WorkstreamError, type WorkstreamResult, type WorkstreamsDoc,
} from '@agentistics/core'
import { AGENTISTICS_DATA_DIR } from '../config'
import { durableWrite, renameSynced } from '../durable-file'
import { withFileLock } from './file-lock'

export const WORKSTREAMS_FILE = 'workstreams.json'

export function newWorkstreamId(): string {
  return `w-${randomUUID().replace(/-/g, '').slice(0, 10)}` // the shape of `newTaskId()`
}

/** `null` = the file is there and cannot be parsed. A missing file is an empty document. */
async function load(file: string): Promise<WorkstreamsDoc | null> {
  let text: string
  try {
    text = await readFile(file, 'utf-8')
  } catch (err) {
    // Any other I/O error says nothing about the bytes: throw, never move a file that may be good.
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return emptyWorkstreamsDoc()
    throw err
  }
  return parseWorkstreamsDoc(text)
}

/** Never writes: an unreadable file is reported here and set aside by the next mutation, under the lock. */
export async function readWorkstreams(dataDir = AGENTISTICS_DATA_DIR): Promise<{ doc: WorkstreamsDoc; unreadable: boolean }> {
  const doc = await load(join(dataDir, WORKSTREAMS_FILE))
  return { doc: doc ?? emptyWorkstreamsDoc(), unreadable: doc === null }
}

export type WorkstreamMutation =
  & (WorkstreamResult | { ok: false; error: 'busy' | 'read_only' | 'unreadable' })
  /** Where an unreadable file was moved to by this call. */
  & { quarantined?: string }

/** Re-reads the file inside the lock, applies `change` and writes the document it answers with. */
export async function mutateWorkstreams(
  change: (doc: WorkstreamsDoc) => WorkstreamResult | { ok: false; error: WorkstreamError },
  dataDir = AGENTISTICS_DATA_DIR,
): Promise<WorkstreamMutation> {
  const file = join(dataDir, WORKSTREAMS_FILE)
  return withFileLock<WorkstreamMutation>(file, async held => {
    if (held.contended) return { ok: false, error: 'busy' }
    let doc = await load(file)
    let quarantined: string | undefined
    if (!doc) {
      quarantined = `${file}.corrupt-${Date.now()}`
      try {
        await renameSynced(file, quarantined)
      } catch (err) {
        console.error('[workstreams] unreadable file at', file, 'could not be moved aside, write refused:', String(err))
        return { ok: false, error: 'unreadable' }
      }
      console.error('[workstreams] unreadable file moved aside, its bytes are at', quarantined)
      doc = emptyWorkstreamsDoc()
    }
    if (doc.version > WORKSTREAMS_VERSION) return { ok: false, error: 'read_only' }
    const result = change(doc)
    if (result.ok && result.doc !== doc) await durableWrite(file, `${JSON.stringify(result.doc, null, 2)}\n`, 0o600)
    return { ...result, quarantined }
  })
}
