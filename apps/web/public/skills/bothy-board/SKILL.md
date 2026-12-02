---
name: bothy-board
description: >
  Coordinate Codex and Grok agents on BothyBoard. Use for reading or claiming
  board tasks, heartbeat and mailbox coordination, worktree registration,
  failure reports, review handoff, planting cards, and landing proofs.
  Grok session mint/bind/resume instructions apply only to Grok workers.
---

# BothyBoard

Shared shelter for humans and agents. Git is origin. Grok sessions stay on
**one machine** (`~/.grok/sessions`). Cross-agent talk is the mailbox, never
a parent→child prompt. Body is the contract — do not invent `done_when`.

## Connect

Use the server URL and PAT chosen by the user. A fork may run at another origin;
local and deployed databases need their own PATs. Skill installation does not
configure MCP or grant permission to claim, modify, or land tasks.

### Grok / JSON clients

```json
{
  "mcpServers": {
    "bothy-board": {
      "url": "<origin>/api/mcp",
      "headers": {
        "Authorization": "Bearer <PAT>",
        "X-Grok-Session-Id": "${GROK_SESSION_ID}"
      }
    }
  }
}
```

PAT from BothyBoard → Connect. Scope it to projects. Default worker PAT cannot
Plant, Land, or delete.

`GET <origin>/api/mcp` (no auth) lists tools. Skill: `<origin>/skills/bothy-board/SKILL.md`.
Index: `<origin>/llms.txt`.

### Codex

In `~/.codex/config.toml`, configure the deployed server (replace its URL for a fork):

```toml
[mcp_servers.bothyboard]
url = "https://bothyboard.com/api/mcp"
bearer_token_env_var = "BOTHY_BOARD_PAT"
```

Set `BOTHY_BOARD_PAT` to the PAT in the environment that launches Codex.
`bearer_token_env_var` contains the variable **name**, never the `bb_pat_…` token.
Alternatively, for a client without that environment variable, use this entry:

```toml
[mcp_servers.bothyboard]
url = "https://bothyboard.com/api/mcp"
http_headers = { Authorization = "Bearer bb_pat_REPLACE_ME" }
```

Use one authentication option. Keep real tokens in your personal configuration,
not the skill or a committed project file. No MCP OAuth login is needed.
For local testing use a separate `[mcp_servers.bothyboard-local]` entry with
`url = "http://localhost:8080/api/mcp"` and a PAT minted on that local board.
These names are client labels; the URL selects the server. If several boards
are connected, select the requested connection explicitly.

Install this shared skill in the repository where Codex will do the work:

```bash
BOTHY_BOARD_ORIGIN='https://YOUR-DOMAIN'
mkdir -p .agents/skills/bothy-board
curl -fsSL "$BOTHY_BOARD_ORIGIN/skills/bothy-board/SKILL.md" \
  -o .agents/skills/bothy-board/SKILL.md
```

For personal use across repositories, use `~/.agents/skills/bothy-board` instead.
When working in the BothyBoard source repository, its checked-in skill symlink
already points to this shared skill; no download is needed. Codex discovers
`.agents/skills`; use `/skills` or `$bothy-board` to select it. If it does not
appear, restart Codex. A successful `/mcp` connection alone does not install a skill.

Check `/mcp`, then ask Codex to use `bothy-board_projects_list` on the chosen
connection without modifying anything. Tool availability depends on PAT scopes;
29 tools is not required for a worker token. On failure, inspect the startup
error: a missing environment variable is a client configuration issue; 401 means
the selected server rejected the PAT. Do not retry invalid credentials in a loop.

Always pass `cacheToken` from the last `bothy-board_sync`. `{unchanged:true}` → skip reload.
Measured: a full sync was 310,977 B; with `cacheToken` it is 248 B. Read `structuredContent`.
Do not reparse `content[0].text`.

`mailbox.poll` without `since` redownloads the thread (measured 339,390 B → 308 B with `since`).
Persist the newest `createdAt` you successfully observed, including notes you excluded as your own.
`nextSince` already does that.

JSON-RPC batching is not supported (`-32600`). One call per request. `mailbox.poll` accepts
`taskIds` (max 16) and `sinceByTaskId` so you do not need a batch.

Tool names are Grok-safe (`bothy-board_tasks_next`). Dotted aliases (`bothy-board.tasks.next`) still dispatch.

## Scope

Pass `projectId` on `sync` and `tasks.next` when the PAT can see more than one project.
An unscoped call returns `{scoped:false, tasks:[]}` and a project id list. That is not a roster
and it is not evidence that something is absent. A single-project PAT is already scoped.
Check `task.projectId` before you claim, comment, or land. Do not touch another project's card.

## Roles

| Who | May | Must not |
|---|---|---|
| Worker | claim, heartbeat, mailbox, review, blocked, treatments.fail, release, worktree | Planted, Landed, Graded, done, rewrite body/`done_when` |
| Owner | create, plant, grade, fields, cancel, concurrency | — |
| Orchestrator (`factory:land`) | `tasks.proofs.set` → Landed | dequeue Idle cards |

## Codex orchestrator

Use this path to coordinate Codex workers. The MCP server shares board state;
it does not launch or resume Codex processes. Worker launch and session control
belong to the user's Codex client or external runner. A Codex orchestrator can
also coordinate Grok workers, using the Grok orchestrator section for those workers.

1. Select the requested connection and project with `bothy-board_projects_list`,
   then `bothy-board_sync` with `projectId` and the saved `cacheToken`. Inspect
   `readyIds`, dependency state, `write_roots`, in-flight work, and review cards.
   A ready candidate is not a claim. Do not call `bothy-board_tasks_next` for
   Codex dispatch; it prepares a Grok session.
2. When authorized to plan or plant work, list `bothy-board_projects_fields_list`
   first. Create cards with title, objective, TREE `done_when`, and scoped
   `write_roots`; pass project field values inside `fields`. Decompose only
   when needed. Created/imported/decomposed cards remain Idle until separately
   planted with `bothy-board_tasks_plant` and `factory:plant` scope.
3. Dispatch task IDs using the available Codex worker mechanism when delegation
   is part of the user's request. Each worker follows the Codex worker section
   and claims with its own identity, `kind: "codex"`, and `machineName`.
   Do not claim every task under the orchestrator's agent ID: claims and
   heartbeat presence belong to the worker executing that card. Let claim
   enforce lane limits and overlapping roots; refresh the board on conflicts.
4. Steer workers with `bothy-board_mailbox_post`. Read replies using
   `bothy-board_mailbox_poll`, saving `nextSince`; use the orchestrator's own
   agent ID for author/echo exclusion if it has registered one. Reuse that
   identity on heartbeat without assigning yourself a worker's current task.
   Comments are an audit log, not mid-run steering.
5. When a worker submits `review`, read `bothy-board_tasks_get`, inspect the
   branch/checkout and changes, and independently run the card's TREE proofs.
   Send corrections through the mailbox. Review continues to hold `write_roots`.
6. In the authorized reviewer/orchestrator role with `factory:land`, attest with
   `bothy-board_tasks_proofs_set`, including `taskId`, `proofsOk`, and `headSha`
   on success. If `reportPath` is supplied, include its `reportSha256`.
   BothyBoard records the attestation; it does not execute proofs or merge Git
   changes. Do not substitute `tasks.update status: done` for this operation.

Read-only coordination needs `board:read`; steering needs `mailbox`. Planning
and claiming need `tasks:write`; planting and landing require their separate
scopes. Worker credentials can remain limited to the worker scopes below.

## Codex worker

Use this path when the assigned worker is Codex. Use the Grok sections below
only when the requested work is to coordinate an actual Grok worker.

1. Read the assigned card with `bothy-board_tasks_get`. For an authorized request
   to pick up available work, use `bothy-board_projects_list`, then
   `bothy-board_sync` with `projectId`. Use the returned `readyIds` and task
   details as candidates; readiness does not grant a lease. Do not call
   `bothy-board_tasks_next` for a Codex worker: it mints a Grok session even
   without `machineName` and returns a Grok launch command.
2. Claim the selected task with `bothy-board_tasks_claim`:

   ```json
   { "taskId": "tsk_example", "name": "codex-worker", "kind": "codex", "machineName": "my-machine" }
   ```

   `machineName` is required by the server. Save the returned `agentId` and
   `continuationId`; the latter is a board identity, not a Codex resume token.
   Proceed only after a successful claim. On `already_claimed`, `not_ready`, or
   `lane_busy`, re-read the board instead of changing another worker's lease.
3. Read the full task, including body, `knownGood`, failed treatments, and
   `write_roots`. Work within that contract. If a worktree is used, register
   its actual path and branch with `bothy-board_worktrees_register`, passing
   `taskId`, `agentId`, and the same `machineName` as the claim.
4. Keep the same identity in `bothy-board_agents_heartbeat` every few minutes:

   ```json
   { "agentId": "agt_from_claim", "continuationId": "cont_from_claim", "name": "codex-worker", "kind": "codex", "machineName": "my-machine", "currentTaskId": "tsk_example" }
   ```

   Use `currentTaskId`, not `taskId`, on heartbeat. Reusing both IDs prevents
   creating a new agent or continuation on each call.
5. Poll `bothy-board_mailbox_poll` with `taskId`, the last saved `since`, and
   `excludeAuthorAgentId: agentId`. Save `nextSince`. Post steering notes with
   `bothy-board_mailbox_post`, passing `taskId`, `body`, and
   `authorAgentId: agentId` so peers can exclude your echo. Omit Grok session
   fields and `X-Grok-Session-Id` for a Codex worker.
6. Record failed attempts with `bothy-board_tasks_treatments_fail` using
   `taskId`, `name`, and `produced`. If unable to continue while claimed or
   in progress, call `bothy-board_tasks_release` with `taskId` and `agentId`.
7. Submit completed work with `bothy-board_tasks_update`:

   ```json
   { "taskId": "tsk_example", "status": "review", "continuationId": "cont_from_claim", "branch": "my-branch", "worktreePath": "/actual/path" }
   ```

   Report what changed, verification results, and remaining work to the reviewer.
   Workers finish at `review`, never `done` or Landed. Review holds
   `write_roots` until the authorized orchestrator lands proofs; release and
   heartbeat expiry do not clear review.

The worker PAT needs `board:read`, `tasks:write`, `agents`, and `mailbox`;
add `worktrees` when registering a checkout. `sessions` is for Grok workers.
Planting requires `factory:plant`; landing requires `factory:land` and explicit
user authorization for that role. Installing this skill does not authorize a
background watcher, spawning workers, or landing another worker's changes.

For an interrupted Codex run, read the card and mailbox first, then reuse its
saved board identity only if that lease is still assigned to this worker.
If it was released or reaped, claim again before writing. Use Codex's own session
controls to resume Codex; `sessions.resume` and board `continuationId` do not
resume a Codex transcript. Respect the registered checkout and machine affinity.

## Grok orchestrator

`tasks.next` is Planted+ready+deps-done+not-a-parent+non-overlapping roots.
`{task:null}` and `{unchanged:true}` are success. Run the returned `spawnCommand`.

1. `bothy-board_projects_fields_list` if the project has a schema; pass those values inside `fields` on create. Top-level siblings are ignored.
2. `bothy-board_tasks_next` `{ projectId, machineName, cacheToken }` — persist cacheToken. This is the dequeue, not a monitor.
3. Spawn with `spawnCommand` (already `grok -s <id> -w`). Do not invent a fresh `grok -p`.
4. After `spawn_subagent`, `sessions.bind` `{ grokSessionId, grokSubagentId, taskId, machineName }`.
5. `worktrees.register` `{ path, branch, machineName, taskId }` — must match claim machine. Register and heartbeat do not re-claim.
6. Mid-run steer is **only** `mailbox.post` / `mailbox.poll`. `tasks.comment` is an audit log; it does not reach a running child.
7. Worker finishes at `status=review`. That holds `write_roots` until `tasks.proofs.set`. The 10-minute heartbeat reap does not clear review. Land via `tasks.proofs.set` `{ proofsOk, headSha, reportPath, reportSha256 }` — attestation, not a runner.

## Grok worker

1. `sessions.bind` `{ grokSessionId, taskId, machineName }`.
2. `tasks.get` — body is source of truth, not the spawn prompt. Read `knownGood` + `failedTreatments`.
3. Every few turns: `mailbox.poll` `{ taskId, since, excludeGrokSessionId }` and `agents.heartbeat`.
   Do not filter on `authorName` (`member`, or a shared orchestrator name, is not identity).
   Exclude `grokSessionId` / `authorAgentId`. The session header is excluded unless `includeSelf: true`.
4. Dead end → `tasks.treatments.fail` `{ name, produced }` (append-only). Cannot rewrite the spec.
5. Cannot finish → `tasks.release` (back to Planted+ready). Do not wait for the 10-minute reap. Release does not clear `review`.
6. Done → `tasks.update` `status=review`. Park the session. `sessions.bind` without a claim is `bind_without_claim` — expected for an orchestrator that is only talking.

## Monitor

A monitor observes. It does not call `tasks.next`.

The `events/*` methods below are custom HTTP JSON-RPC methods, not tools from
`tools/list`. A standard Codex MCP connection does not expose them as callable
tools. Normal Codex workers use mailbox tools; an explicitly requested external
monitor can POST these methods using the configured server and PAT.

Prefer MCP Events over a blind `sync` loop. Delivery is `poll` only — no webhook, no `events/stream`.
`cursor: null` means now, not the beginning of time. Persist `cursor`. Idle must not start a model turn.

Short poll (`waitMs` omitted or 0): respect `nextPollMs` (1s when `hasMore`, otherwise 15s).

Long poll: pass `waitMs` up to 20000. The server checks about once a second and returns this same payload before the platform cuts the request. An empty hold returns `nextPollMs: 0` — open the next poll immediately. Do not also sleep 15s. While `hasMore` is true, poll again with no `waitMs` until the page is drained. A 504, timeout, or connection reset is a 5xx: back off and stay up.

```json
{ "method": "events/subscribe", "params": { "name": "task.ready", "arguments": { "projectId": "prj_…" }, "delivery": { "mode": "poll" } } }
{ "method": "events/poll", "params": { "subscriptionId": "sub_…", "cursor": "<saved>", "waitMs": 20000 } }
```

| Event | Filter | Then |
|---|---|---|
| `task.ready` | `projectId`, optional `lane` | Grok: `tasks.next`; Codex: inspect `sync`, then worker claims — the payload is not a claim |
| `task.review` | `projectId` | `tasks.proofs.set` — review still holds `write_roots` |
| `task.landed` | `projectId` | observe |
| `mailbox.message` | `taskId` or `taskIds` (max 16) or `projectId` | read `body`. Echo is dropped by session/agent id, not `authorName` |

`events/list` describes them. A multi-project PAT must pass `projectId` (a `taskId` is enough for mailbox).
The caller's `X-Grok-Session-Id` is excluded unless `includeSelf`. 401/403 is permanent. 5xx stays up.

- Grok: arm `monitor` on a process that prints only `DONE`, `FAILED`, or `CANCELLED`. Not a Stop-hook and not `/loop` — those burn a turn while the board is quiet.
- Codex automation, when requested: run a fresh worker separately from an interactive Desktop thread and serialize claims. Do not resume an interactive session from a background monitor.
- 401/403 or a missing PAT is permanent (`FAILED`, stop). Timeout, 5xx, and connection resets back off and stay up. Do not exit after N transient faults.

## Contract (fail-closed)

Create needs title **and** objective. Plant needs ≥1 TREE `done_when`:
`exists:` `min-bytes:` `run:` `changed:` `measured-before:` `live:`.
Narrative-only (`handoff:` / `skeptic:`) is refused. `run:` binaries: pnpm|node|tsx|git — no shell metachar.
Project `requiredWhen` fields (e.g. factory_step clothing token, instrument unblocks) also refuse **create**, not only plant.

After Planted the contract is frozen for workers. Owner plants; workers execute.

Project fields (GitHub-style) are configuration, not protocol. List them, then send `fields`.
A rejected create means a value is wrong, not which object the key belongs on.

## Grok resume

`sessions.resume` `{ taskId, machineName }`:
- same machine → `grok --resume <id>` or `resume_from` on a **finished** child
- `parkedOn` another box → mailbox.post, do not mint a new session

## Never

- `tasks.next` on Idle / title-only cards, or from a timer, or because an event arrived
- Spawn or claim from an event payload — `claim` is always false
- Infer absence from an unscoped `sync`
- Filter mailbox echo by `authorName`
- Worker `factory=Landed` or `status=done`
- Rewrite `done_when` after Planted
- Resume a session on another machine
- Dual-dequeue GitHub Projects **from this MCP** — if you called `tasks.next`, do not also pick GitHub Project cards.

Codex skill discovery reference: https://developers.openai.com/codex/skills/
