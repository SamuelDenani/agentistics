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

## AIPE specialists

A workstream whose resolved flow policy says `specialists: "aipe"` (its own, else the person's global
one) lets its leaders open [AIPE](https://github.com/blpsoares/aipe)
agents as ordinary workers. There is no new role, and agentistics never runs AIPE nor reads or writes
its files.

The leader's briefing gets one extra paragraph (`AIPE_LEADER_LINE`):

1. It prepares the journey and sends the spec to the coordinator (`agentistics_session_message`, kind
   `question`).
2. After the yes it runs `aipe journey spec --approve --journey <id>` and comments on its board task:
   approved by the workstream's coordinator, the coordinator's session id, the spec version. The person
   is never named as the approver.
3. It runs `aipe session dispatch` and follows with `aipe session collect`.

The paragraph does not change who may authorise opening sessions.

- No `aipe` on PATH: the paragraph is left out and the start prints
  `specialists: unavailable (...)` (stderr of `agentop session`, or the server log).
- `dispatch` runs `agentop session batch --task aipe/<journey>` and names no subtask, so agentistics
  creates one per agent, titled after its directory, and reuses it while it is not done. A worker is
  still never filed on the task itself. This applies to any `aipe/...` task.
- The agents are the leader's workers: a leader hand-off moves them to the successor, and
  `inheritedLeads` counts the `aipe/<journey>` task as the successor's.

### What an agent delivers

A worker whose task is `aipe/<journey>` (`specialistSourceOfTask`) gets one more briefing line: after
recording the result where its brief says, it also sends the leader a handback with status, PR link
and evidence, and a `block` when the status is blocked or escalated. A message to a leader that handed
off reaches its successor. The board comment is the agent session's, so it carries the agent's name.
The leader runs `aipe session collect` when an agent stops without a handback. The server never reads
or writes the AIPE ledger.

## Loopwright specialists

A workstream whose resolved flow policy says `specialists: "loopwright"` tells its leader about
[Loopwright](https://github.com/SamuelDenani/loopwright)'s worker mode (written against v0.6.0, its
`docs/loopwright/workers.md`). Agentistics never runs Loopwright and never reads or writes its ledger: the
leader runs it, and Loopwright opens, briefs, waits for and closes its own workers.

The leader gets one paragraph (`LOOPWRIGHT_LEADER_LINE`), whether a coordinator, a single start or a
batch opened it: run `worker check --workers agentistics` first, then `/execute-issue <reference>
--workers agentistics`, ask for the person's approval of the task's text through the coordinator, and
never answer an approval window. It never gets AIPE's paragraph too.

The paragraph needs `.loopwright/loop/commands/worker.mjs` at the root of the checkout the leader starts
in (a linked worktree is its own checkout). Agentistics only looks for the file and runs nothing from the
repository. Without it the session starts normally and the start prints
`specialists: unavailable (...)`, where AIPE's does.

A session started with Loopwright's worker prompt (`Read .loopwright/run/<dispatch>/prompt.md and carry it
out.`) and the worker role gets no hand-back line, under any policy: Loopwright's guard refuses
`kind: handback`, and the answer is a file the leader reads.

The model stays Loopwright's. It passes `--model` for each agent, and a model the command states wins over
the flow policy.

## The doors

The screen is `/leadership/channels` ("Channels"), a door like the others: it reads and writes through
`/api/workstreams`, and starts a coordinator through `/api/fleet/new` (see `docs/sessions-web.md`).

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

Only the person starts a coordinator, with one exception: the fixed Nay conversation may start one for
a workstream that already exists (`agentop session <harness> --role coordinator --workstream <ref>`),
under the same limits: not archived, one live coordinator.

Archiving is refused (`live_sessions`, naming them) while the coordinator or a recorded leader runs.
It never ends a session. Workers a leader started are not recorded in the workstream, so they do not
hold it.

## Requests

The fixed Nay conversation, a coordinator or a leader passes a person's request down by reference, never in its own words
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

Only three directions exist: the [fixed Nay conversation](nay.md#the-fixed-conversation-nay) to the
current coordinator of a workstream that is not archived, a coordinator to the leaders of its
workstream, and a leader to the workers it opened. The Nay seat is the session recorded in
`nay-fixed.json`, followed through reopens and hand-offs; another session in Nay's folder has none of
it. That seat talks to coordinators only, whatever role its session carries.

Every refusal delivers and records nothing:

| Code | When |
|---|---|
| `ref_required`, `request_has_body`, `ref_without_request` | the call is malformed |
| `wrong_direction` | any other pair of sessions |
| `nay_without_mcp` | the fixed conversation's persona is set to run without the MCP server |
| `ref_not_found` | the ref is in neither place, and every conversation of the seat was read |
| `not_from_person` | the turn exists and the person did not write it: an opening briefing, another session's or agentistics' message, a notification |
| `conversation_unreadable` | the ref was not found and a conversation of the seat cannot be read: no reader for its harness (Hermes), or no linked conversation |
| `requests_unavailable` | the record could not be written |

### Results

A question about a request is answered with a message that wakes its target (`question`, or `request`
from the Nay seat), never a `notice`, which waits queued.

A final handback that carries `requestId` answers that request
(`server/sessions/workstream-results.ts`). The request moves `open` -> `returned` -> `closed`, and only
its current target or that session's successor may move it.

- It goes back one level, to the live session holding the sender's seat now: a hand-off or a reopen is
  followed, and a coordinator that was replaced without one is the workstream's current coordinator.
  A worker answers its leader; the leader reviews and answers the coordinator with its own `requestId`.
- A result for the Nay seat goes to whoever holds it, also after "Start over", which replaces the
  session without a hand-off. A result kept for it is briefed to the next session that takes the seat.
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
| `request_id_without_handback` | `requestId` on another kind: send that message without it |
| `unknown_request` | no such request |
| `not_request_target` | the caller is not the session it was delivered to, nor its successor |
| `not_the_origin` | `to` does not name the sender of the request |
| `already_returned` | the result was delivered |
| `delivery_in_progress` | the same result is being delivered now |
| `delivery_unverified` | an earlier attempt cannot be checked |

Delivered requests are kept in `~/.agentistics/workstream-requests.json` (mode 0600, carried by
`agentop backup`), under the same file rules as `workstreams.json` below. What the server cannot tell
apart from the person is in [security.md](security.md#8e-relayed-requests--what-a-reference-proves).

## Flow policy

How a flow of sessions should run. Pure rules: `packages/core/src/flowPolicy.ts`.

| Field | Values | Default |
|---|---|---|
| `models.<level>` (`director`, `coordinator`, `lead`, `worker`) | `{harness?, model?, effort?}` | none (the CLI's own default) |
| `specialists` | `aipe`, `loopwright`, `none` | `none` |
| `maxSessions` | a positive integer | no ceiling |
| `report` | `every-milestone`, `result`, `only-blocked` | `result` |

`maxSessions` and `report` are stored and nothing enforces them yet.

### Layers

Lowest first: the default, the global policy (`flowPolicy` in the preferences), the workstream's
`policy`. `resolveFlowPolicy(global, workstream)` answers the policy and the layer each value came from.

- Merged per field, and `models` per level.
- A level's choice is replaced whole: one layer's harness is never paired with another's model.
- An invalid stored value is dropped and reported (`invalid`), and the layer below answers. A choice
  with any invalid part is dropped whole.

### Who changes it

Only the person. `GET /api/flow-policy[?workstream=ref]` reads; `POST /api/flow-policy`
`{patch, workstream?}` writes, where `null` in the patch removes a value. A session that proves itself
gets `403 person_only`, by route, by `agentop flow-policy` and by the MCP workstream edit. The generic
`PUT /api/preferences` drops `flowPolicy`, and the MCP source may not name it
(`NEVER_PREFERENCE_KEYS`). As everywhere on this server, a request carrying no session proof is taken
to be the person's.

Edit the global one in Settings → Sessions → Flow policy, or with
[`agentop flow-policy`](cli.md#flow-policy), which also edits a workstream's.

### Models per level

A new session takes its model and effort from the level of its role: a coordinator from `coordinator`,
a leader from `lead`, a worker from `worker`. A session with no role takes nothing, and `director` is
stored but no role uses it yet. It applies to `agentop session` start and batch, to the web and to a
hand-off. A reopen, a resume, a fork and an account switch keep what the session had.

The workstream whose policy applies is the one the session is born into, or else the one of the
nearest session above it (the parent, the predecessor of a hand-off).

Order: what the command states, then what a hand-off inherits, then the policy, then the CLI default.
The pure rule is `launchForLevel` (`packages/core/src/flowPolicy.ts`).

- The policy never changes the harness: a choice that names another assistant is not applied.
- An effort configured with a model goes only with that model.
- A configured value the CLI cannot take starts the session on the CLI default. What was configured,
  the layer and what was used are said on the command line (and as `launchNotices` in `--json` and in
  the web answer), in the language in use. "Not offered" is judged by the CLI's own model list only: with no such list the model
  is passed through. Claude's aliases are always accepted.
- A model the command states is not checked here; it behaves as before.
- A policy that cannot be read never stops a start.
