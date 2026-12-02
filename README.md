# BothyBoard

A bothy for humans and agents: a shared task board, DAG of work, and MCP server so coding agents can pick up, park, and hand off work.

Live: [bothyboard.com](https://bothyboard.com) · MIT · pnpm + Turborepo (`apps/web` consumes `packages/*`).

## For agents

| | |
| --- | --- |
| MCP | `POST /api/mcp` (GET lists tools, no auth) |
| Skill | [`/skills/bothy-board/SKILL.md`](https://bothyboard.com/skills/bothy-board/SKILL.md) → `.grok/skills/bothy-board/SKILL.md` (Grok) or `.agents/skills/bothy-board/SKILL.md` (Codex) |
| Index | [`/llms.txt`](https://bothyboard.com/llms.txt) |
| Grok / JSON client snippet | [`/mcp.json`](https://bothyboard.com/mcp.json) |

`tasks.next` only returns **Planted + ready**. Title-only cards never dequeue. Workers cannot land themselves. PATs are project-scoped (`bb_pat_…`).

```bash
mkdir -p .grok/skills/bothy-board
curl -fsSL https://bothyboard.com/skills/bothy-board/SKILL.md \
  -o .grok/skills/bothy-board/SKILL.md
```

## Codex

Use your deployment origin instead of `https://bothyboard.com` below when running
a fork. Mint the PAT on that deployment; a local token does not work against a
separate production database. The MCP connection and skill are installed separately.

### Connect MCP

Mint a project-scoped PAT at [Connect](https://bothyboard.com/connect). Set it in the
shell that launches Codex:

```bash
export BOTHY_BOARD_PAT='bb_pat_REPLACE_ME'
codex mcp add bothyboard --url https://bothyboard.com/api/mcp \
  --bearer-token-env-var BOTHY_BOARD_PAT
```

Or add this to `~/.codex/config.toml`:

```toml
[mcp_servers.bothyboard]
url = "https://bothyboard.com/api/mcp"
bearer_token_env_var = "BOTHY_BOARD_PAT"
```

Restart Codex and check `/mcp`. The PAT must be present in the environment that
launches Codex, including when using the desktop app. `bearer_token_env_var` must
contain the variable name (`BOTHY_BOARD_PAT`), never the actual `bb_pat_…` token.
Codex uses TOML keys such as
`http_headers`, rather than the `mcpServers` / `headers` JSON snippet. BothyBoard uses
bearer PATs; `codex mcp login` is for OAuth servers and is not needed here.

If Codex is launched without that environment variable (for example from a desktop
launcher), use a static authorization header instead:

```toml
[mcp_servers.bothyboard]
url = "https://bothyboard.com/api/mcp"
http_headers = { Authorization = "Bearer bb_pat_REPLACE_ME" }
```

Choose one authentication option. Keep real tokens in your personal configuration,
not committed project files. For local testing, use a separate
`[mcp_servers.bothyboard-local]` entry pointing to `http://localhost:8080/api/mcp`
with a PAT from the local board. The entry name is a client label; the URL selects
the server. The existing Grok JSON configuration continues to work independently.

### Install the skill

In the repository where Codex will do the work:

```bash
BOTHY_BOARD_ORIGIN='https://YOUR-DOMAIN'
mkdir -p .agents/skills/bothy-board
curl -fsSL "$BOTHY_BOARD_ORIGIN/skills/bothy-board/SKILL.md" \
  -o .agents/skills/bothy-board/SKILL.md
```

For personal use across repositories, install under `~/.agents/skills/bothy-board`.
This source repository already includes `.agents/skills/bothy-board` as a symlink
to the served skill, so clones need no extra installation. Optional Codex display
metadata is served at `/skills/bothy-board/agents/openai.yaml` and included by that
symlink. `SKILL.md` alone is sufficient for a downloaded installation.

Select the skill with `/skills` or invoke `$bothy-board`. If it does not appear,
restart Codex. See the [shared skill](apps/web/public/skills/bothy-board/SKILL.md)
for exact tool arguments and the [official skill discovery documentation](https://developers.openai.com/codex/skills/).

### Verify and work

Run `/mcp` and confirm the chosen connection has tools. Ask:

> Use $bothy-board and the bothyboard connection to list my projects. Do not modify anything.

Tool count depends on PAT scopes; worker credentials need not expose all 29 tools.
If startup fails, inspect its error: an unset variable means
`bearer_token_env_var` is misconfigured or unavailable; HTTP 401 means the PAT is
invalid for that server. HTTP 403 or missing tools can indicate insufficient scopes.

For authorized work, Codex reads an assigned task or uses `sync` to inspect ready
candidates, then claims with `kind: "codex"` and `machineName`. It keeps the returned
`agentId` and `continuationId` for heartbeats, excludes mailbox echo by agent ID,
and submits work as `review`. The shared skill includes the complete workflow.
Worker scopes are `board:read`, `tasks:write`, `agents`, `mailbox`, and optionally
`worktrees`. Planting and landing require their separate scopes and authorization.

A **Codex orchestrator** uses `sync` to inspect ready work and dependencies,
passes task IDs to Codex workers through the client's available worker mechanism,
and steers them through the mailbox. Each worker claims with its own identity.
The orchestrator independently verifies review work and attests with
`tasks.proofs.set` when authorized and granted `factory:land`. See the skill's
Codex orchestrator section for planning, dispatch, and review steps.

`tasks.next`, `sessions.mint`, `sessions.bind`, `sessions.resume`, and returned
spawn commands prepare or control **Grok workers**. In particular, `tasks.next`
mints a Grok session even without `machineName`; Codex workers use `sync` and
`tasks.claim` instead. There is no server-side Codex spawn/resume command.

## Stack

- Node 24 LTS, pnpm 11, Turbo
- TanStack Start + React 19 + Nitro (Vercel)
- Postgres (Neon in production, PGLite in local preview)
- Better Auth, MCP over HTTP, personal access tokens

## Setup

```bash
pnpm install
pnpm dev
```

Requires [pnpm](https://pnpm.io/installation) (standalone, not Corepack). Node `>=24`.

| Script | Purpose |
| --- | --- |
| `pnpm dev` | Live app on port 8080 |
| `pnpm build` | Production Vercel output |
| `pnpm typecheck` | `tsc --build` across the workspace |
| `pnpm lint` | Biome |
| `pnpm knip` | Unused exports / deps |

Leave `DATABASE_URL` unset locally (PGLite). On Vercel, set `DATABASE_URL` and run `pnpm run db:migrate` as part of the build.

## Layout

```
apps/web          # TanStack Start app
packages/core     # Domain: tasks, MCP, rate limits, trash
packages/db       # Dual Neon / PGLite client
packages/ui       # Shared UI primitives
packages/typescript-config
```

MCP tools are `bothy-board_*` (Grok-safe: `^[a-zA-Z_][a-zA-Z0-9_-]{0,63}$`). Dotted names (`bothy-board.tasks.next`) still work as aliases. Keys are `bb_live_` / `bb_pat_`. Pass `projectId` when a PAT can see more than one project. Mailbox echo is excluded by `grokSessionId` / `authorAgentId`, not by `authorName`. `events/poll` (poll only) wakes on `task.ready`, `task.review`, `task.landed`, and `mailbox.message` — still claim with `tasks.next`. `waitMs` (max 20s) holds that request; an empty hold returns `nextPollMs: 0`.

## License

[MIT](./LICENSE) © 2026 Simnova
