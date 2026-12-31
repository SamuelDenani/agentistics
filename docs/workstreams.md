# Workstreams

A workstream is a named subject that outlives any session: name, subject, repositories,
instructions, one coordinator session at a time and the leaders it opened. The code says
`workstream` because "channel" already means something else here.

`agentop session` writes it when it starts a coordinator or a leader for a workstream
([cli.md](cli.md#coordinator-of-a-workstream)). No command, route or screen creates one yet.

- Rules (pure): `packages/core/src/workstream.ts`.
- File and sessions ↔ workstream: `packages/server/server/sessions/workstream-store.ts` →
  `~/.agentistics/workstreams.json`, mode 0600, carried by `agentop backup`.

## Rules

- A reference is an id, an exact name or a unique id prefix. An exact id wins; anything else that
  matches two workstreams is `ambiguous_workstream`.
- A write re-reads the file inside a cross-process lock. If the lock cannot be taken it answers
  `busy` and writes nothing.
- A file that cannot be parsed is moved to `workstreams.json.corrupt-<ms>` by the next write, never
  by a read. If it cannot be moved, the write is refused.
- Unknown fields survive a read and a write. A file with a higher `version` is read-only.
- Archiving keeps all the data. There is no delete.
