# Workstreams

A workstream is a named subject that outlives any session: name, subject, repositories,
instructions, one coordinator session at a time and the leaders it opened. The code says
`workstream` because "channel" already means something else here.

`agentop session` writes it when it starts a coordinator or a leader for a workstream
([cli.md](cli.md#coordinator-of-a-workstream)). The person creates and keeps them with
`agentop workstream` ([cli.md](cli.md#workstream)) or `/api/workstreams`.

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

## The doors

One operation, `workstreamOp` (`server/sessions/workstream-web.ts`): list, show, create, edit,
archive, restore. The route, the CLI and the MCP tools only translate to it.

| Route | Does |
|---|---|
| `GET /api/workstreams` (`?all=1`) | the list |
| `POST /api/workstreams` | create; `{"op":"list"}` lists |
| `POST /api/workstreams/:ref` | edit; `op` `show`, `archive` or `restore` |

A body carrying `session` (`{id, token}`) is a session and must prove it, or gets `403
unverified_sender`. A body without it is the person.

| Who | May |
|---|---|
| the person | everything |
| any proven session | list and show |
| the workstream's own coordinator | also edit `subject` and `instructions` |

Archiving is refused (`live_sessions`, naming them) while the coordinator or a recorded leader runs.
It never ends a session. Workers a leader started are not recorded in the workstream, so they do not
hold it.

## Requests

A coordinator or a leader passes a person's request down by reference, never in its own words
(`server/sessions/workstream-requests.ts`, `person-messages.ts`).

1. `agentistics_person_messages` (`POST /api/person-messages`) lists the person's latest 20 messages
   to the caller's seat, each with a ref: `om-` plus a hash of the conversation, the time and the full
   text. A turn with no time cannot be referenced. The seat's conversations are the caller's own and
   those of the sessions it replaced (the hand-off and reopen links that `currentLeaderId` follows to
   the caller), and no other. A replaced session keeps only its own.
2. `agentistics_session_message` with `kind: "request"`, `to`, `ref` and an optional `note`. There is
   no `body`.
3. The server resolves the ref, from the seat's conversations or from a request already delivered to
   the seat, so it crosses levels and a successor can relay what the person sent to its predecessor
   and what its predecessor received.
4. The target reads `[from session <id> · request]`, the words quoted whole and unchanged, then the
   note under its own label. It is never read as the person typing there.

Only two directions exist: a coordinator to the leaders of its workstream, and a leader to the workers
it opened.

Every refusal delivers and records nothing:

| Code | When |
|---|---|
| `ref_required`, `request_has_body`, `ref_without_request` | the call is malformed |
| `wrong_direction` | any other pair of sessions |
| `ref_not_found` | the ref is in neither place, and every conversation of the seat was read |
| `not_from_person` | the turn exists and the person did not write it: an opening briefing, another session's or agentistics' message, a notification |
| `conversation_unreadable` | the ref was not found and a conversation of the seat cannot be read: no reader for its harness (Hermes), or no linked conversation |
| `requests_unavailable` | the record could not be written |

Delivered requests are kept in `~/.agentistics/workstream-requests.json` (mode 0600, carried by
`agentop backup`), under the same file rules as `workstreams.json` below. What the server cannot tell
apart from the person is in [security.md](security.md#8e-relayed-requests--what-a-reference-proves).
