/** One real process of `workstream-store.test.ts`: says it is ready, waits for stdin to close, creates one workstream. */
import { createWorkstream } from '@agentistics/core'
import { mutateWorkstreams, newWorkstreamId } from './workstream-store'

const [dataDir, name] = process.argv.slice(2) as [string, string]
process.stdout.write('ready\n')
await Bun.stdin.text()
const result = await mutateWorkstreams(doc => {
  Bun.sleepSync(50) // holds the read-to-write window open, so an unlocked store loses writes every time
  return createWorkstream(doc, { name }, newWorkstreamId(), new Date().toISOString())
}, dataDir)
process.exit(result.ok ? 0 : 1)
