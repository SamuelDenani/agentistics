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

### Results

A final handback that carries `requestId` answers that request
(`server/sessions/workstream-results.ts`). The request moves `open` -> `returned` -> `closed`, and only
its current target or that session's successor may move it.

- It goes back one level, to the live session holding the sender's seat now: a hand-off or a reopen is
  followed, and a coordinator that was replaced without one is the workstream's current coordinator.
  A worker answers its leader; the leader reviews and answers the coordinator with its own `requestId`.
- A handback with `awaiting`, or one that says it is part N of M, is delivered as usual and leaves the
  request open.
- The result has an id in its header: `[from session <id> · handback · result rs-...]`. Every attempt is
  written down before anything is typed. Before a retry the id is looked for in the conversations it
  may have reached; if one cannot be read, or the target is working (the message may be queued), the
  answer is `delivery_unverified` and nothing is sent again.
  Limit: text left unsubmitted in the target's input box is in no transcript, so a retry types it again.
- If no session holds the seat, the result is kept and the next session that takes it is briefed with
  it: the successor of a leader or a coordinator, or a new coordinator of the workstream. A reopen
  carries no briefing, so there the sender sends it again. A briefing carries at most 3 results, each
  cut at 4000 characters; the whole text stays in the file.
  Limit: the briefed session claims the result before it is launched. If the server dies (or, from the
  web door, the start throws) before that launch is settled, the result stays `returned` with a
  `briefed` attempt. No later session is briefed with it and a retry answers `delivery_unverified`,
  because a briefing cannot be looked for in a transcript, so nothing is ever sent twice. Read the text
  in `workstream-requests.json` under its request id.

| Code | When |
|---|---|
| `request_id_without_handback` | `requestId` on another kind |
| `unknown_request` | no such request |
| `not_request_target` | the caller is not the session it was delivered to, nor its successor |
| `not_the_origin` | `to` does not name the sender of the request |
| `already_returned` | the result was delivered |
| `delivery_in_progress` | the same result is being delivered now |
| `delivery_unverified` | an earlier attempt cannot be checked |

Delivered requests are kept in `~/.agentistics/workstream-requests.json` (mode 0600, carried by
`agentop backup`), under the same file rules as `workstreams.json` below. What the server cannot tell
apart from the person is in [security.md](security.md#8e-relayed-requests--what-a-reference-proves).
