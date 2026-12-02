import { assertTaskAccess, resolveWriteProject } from "@bothy-board/core/access";
import { resolveProjectScope } from "@bothy-board/core/actor";
import { isBoardError } from "@bothy-board/core/errors";
import type { WriterKind } from "@bothy-board/core/factory";
import { corsHeaders, json } from "@bothy-board/core/http";
import { MCP_EVENTS_MAX_WAIT_MS } from "@bothy-board/core/mcp-events";
import {
  addComment,
  claimTask,
  createTask,
  decomposeTask,
  failTreatment,
  getTaskDetail,
  heartbeat,
  importTasks,
  loadSnapshot,
  nextReady,
  plantTask,
  registerWorktree,
  releaseTask,
  setProofs,
  updateTask,
} from "@bothy-board/core/queries";
import {
  enforceActorLimit,
  enforceIpLimit,
  isRateLimited,
  mcpKind,
  rateLimitedResponse,
} from "@bothy-board/core/rate-limit";
import { canonicalToolName, scopeForTool } from "@bothy-board/core/scopes";
import {
  bindSession,
  mintSession,
  pollMailbox,
  pollMailboxes,
  postMailbox,
  resumeSession,
} from "@bothy-board/core/sessions";
import { listMembers } from "@bothy-board/core/team";
import type { AgentKind, TaskKind, TaskStatus } from "@bothy-board/core/types";
import { type Actor, actorUserId, hasScope, projectFilter, resolveActor } from "./actor";
import { handleMcpEvents } from "./mcp-events-rpc";
import { type Rpc, receiveMcpMessage } from "./mcp-protocol";

const PROTOCOL = "2025-03-26";
const SERVER_VERSION = "0.7.1";

const INSTRUCTIONS = `BothyBoard is the shared shelter — a logbook for humans and coding agents.

Install the skill: GET /skills/bothy-board/SKILL.md → .grok/skills/bothy-board/SKILL.md (Grok) or .agents/skills/bothy-board/SKILL.md (Codex).
Codex workers: read an assigned task or inspect sync { projectId } readyIds, then tasks.claim { taskId, name, kind: codex, machineName }. Save agentId and continuationId; reuse them on agents.heartbeat { currentTaskId, kind: codex, name, machineName }. mailbox.poll uses excludeAuthorAgentId; mailbox.post uses authorAgentId. Save nextSince. Submit tasks.update to review. Omit Grok session IDs. tasks.next always prepares a Grok session, so Codex workers use sync + claim; session mint/bind/resume and spawnCommand launch Grok workers. Select the skill with /skills or $bothy-board.
Discovery: GET /api/mcp (no auth), /llms.txt, /mcp.json. Resource bothy://skill is the same markdown.

Codex orchestrator: projects.list then sync { projectId, cacheToken } to inspect readyIds, dependencies, write_roots, in-flight work, and review cards. When authorized to plan work, list projects.fields.list, create/decompose cards with the required contract, then tasks.plant with factory:plant. Dispatch task IDs through the available Codex worker mechanism; each worker calls tasks.claim with kind: codex, its own identity and machineName, then keeps its returned agentId + continuationId. Do not claim all workers' tasks under one orchestrator identity. Use mailbox.post/poll for steering. Re-read tasks.get for review, independently run the card's TREE proofs, then tasks.proofs.set only with factory:land and the authorized reviewer role. This server does not launch or resume Codex processes. Do not use tasks.next or Grok sessions for Codex dispatch.

Grok orchestrator: tasks.next { projectId, machineName, cacheToken } returns spawnCommand — run that, do not invent grok -p. {task:null} and unchanged:true are success. A token that sees several projects must pass projectId. Land only via tasks.proofs.set (attestation). Workers set review, never done. review holds write_roots until land; the heartbeat TTL does not clear it.

Grok worker: bind GROK_SESSION_ID, tasks.get, mailbox.poll { taskId or taskIds, since, excludeGrokSessionId } (the only mid-run steer — comments are an audit log). Do not filter on authorName. heartbeat. Dead end: treatments.fail. Cannot continue: tasks.release. JSON-RPC batching is not supported.

Events: events/list, events/subscribe { delivery.mode: poll }, events/poll. task.ready / task.review / task.landed / mailbox.message are wakes. They are not claims — Grok orchestration uses tasks.next, Codex workers use sync + tasks.claim, and authorized reviewers use tasks.proofs.set. events/* are custom HTTP RPC methods, not tools exposed by a standard Codex MCP connection. Webhook and events/stream are not supported. cursor null means now. events/poll waitMs (max 20000) holds the request; an empty hold returns nextPollMs 0 — open the next poll, do not also sleep 15s. 504 and connection resets are transient.

Owner plants with tasks.plant after TREE done_when. Create refuses title-only. tasks.import is Idle-only, no auto-plant.`;

const SKILL_PATH = "/skills/bothy-board/SKILL.md";

const RESOURCES = [
  {
    uri: "bothy://skill",
    name: "bothy-board skill",
    mimeType: "text/markdown",
    description:
      "Install as .grok/skills/bothy-board/SKILL.md (Grok) or .agents/skills/bothy-board/SKILL.md (Codex)",
  },
  {
    uri: "bothy://llms",
    name: "llms.txt",
    mimeType: "text/plain",
    description: "Agent index of MCP, skill, and protocol",
  },
];

async function readPublic(request: Request, path: string): Promise<string> {
  const url = new URL(path, request.url);
  const res = await fetch(url.href);
  if (!res.ok) return INSTRUCTIONS;
  return res.text();
}

const TOOLS = [
  {
    name: "bothy-board_sync",
    description:
      "Compact workspace snapshot. Pass projectId when the PAT can see more than one project — an unscoped read is not a roster. Pass cacheToken to skip unchanged payloads.",
    inputSchema: {
      type: "object",
      properties: { projectId: { type: "string" }, cacheToken: { type: "string" } },
    },
  },
  {
    name: "bothy-board_tasks_next",
    description:
      "Grok orchestration: prepares a Grok session and spawnCommand. Codex workers use sync + tasks.claim instead. Next Planted+ready leaf in one project whose write_roots do not overlap in-flight work. Pass projectId when the PAT sees more than one project. Pass machineName (mints spawnCommand) and cacheToken. { task:null } and unchanged:true are success. Run spawnCommand — do not invent grok -p. Not a monitor.",
    inputSchema: {
      type: "object",
      properties: {
        projectId: { type: "string" },
        machineName: { type: "string" },
        cacheToken: { type: "string" },
      },
    },
  },
  {
    name: "bothy-board_tasks_get",
    description:
      "Full task with comments, children, grokSessionId, grokSubagentId, affinity, worktree.",
    inputSchema: {
      type: "object",
      properties: { taskId: { type: "string" } },
      required: ["taskId"],
    },
  },
  {
    name: "bothy-board_tasks_create",
    description:
      "Create an Idle+backlog card. Requires title + objective. Title-only is refused. Does not Plant. Project fields go in fields — a sibling key is ignored, and a refusal does not say which object the key belongs on. List the schema with projects.fields.list first.",
    inputSchema: {
      type: "object",
      properties: {
        title: { type: "string" },
        body: { type: "string" },
        objective: { type: "string" },
        doneWhen: { type: "array", items: { type: "string" } },
        writeRoots: { type: "array", items: { type: "string" } },
        lane: { type: "string" },
        knownGood: { type: "string" },
        outOfScope: { type: "string" },
        notTested: { type: "string" },
        priority: { type: "string", description: "0–9 or P0/P1/P2. P0 is highest." },
        kind: { type: "string" },
        parentId: { type: "string" },
        projectId: {
          type: "string",
          description: "Required if the token covers more than one project.",
        },
        depIds: { type: "array", items: { type: "string" } },
        fields: {
          type: "object",
          additionalProperties: true,
          description: "Project-configured field values (see projects.fields.list).",
        },
      },
      required: ["title"],
    },
  },
  {
    name: "bothy-board_sessions_mint",
    description:
      "Mint a Grok Build session UUID onto a task BEFORE spawn. Returns spawnCommand (grok -s <uuid> -w). Idempotent if already minted.",
    inputSchema: {
      type: "object",
      properties: {
        taskId: { type: "string" },
        machineName: { type: "string" },
      },
      required: ["taskId", "machineName"],
    },
  },
  {
    name: "bothy-board_sessions_bind",
    description:
      "Bind GROK_SESSION_ID (and optional grokSubagentId) to a task after spawn. Call from the worker; pass the env session id.",
    inputSchema: {
      type: "object",
      properties: {
        grokSessionId: { type: "string" },
        taskId: { type: "string" },
        grokSubagentId: { type: "string" },
        machineName: { type: "string" },
        name: { type: "string" },
        kind: { type: "string" },
        agentId: { type: "string" },
      },
      required: ["grokSessionId", "taskId"],
    },
  },
  {
    name: "bothy-board_sessions_resume",
    description:
      "Check whether THIS machine may resume a parked Grok session. Returns resumeCommand / resume_from hint, or parkedOn if affinity fails.",
    inputSchema: {
      type: "object",
      properties: {
        taskId: { type: "string" },
        machineName: { type: "string" },
        grokSessionId: { type: "string" },
      },
      required: ["taskId"],
    },
  },
  {
    name: "bothy-board_mailbox_poll",
    description:
      "Agent-to-agent mailbox. Pass since (ISO, newest createdAt already seen) or you redownload the thread. taskIds (max 16) polls several cards in one call. Comments include authorAgentId and grokSessionId. Pass excludeGrokSessionId / excludeAuthorAgentId — do not filter on authorName. The caller's X-Grok-Session-Id is excluded unless includeSelf is true. nextSince advances past excluded notes.",
    inputSchema: {
      type: "object",
      properties: {
        taskId: { type: "string" },
        taskIds: { type: "array", items: { type: "string" }, maxItems: 16 },
        since: { type: "string" },
        sinceByTaskId: { type: "object", additionalProperties: { type: "string" } },
        excludeGrokSessionId: { type: "string" },
        excludeAuthorAgentId: { type: "string" },
        includeSelf: { type: "boolean" },
      },
    },
  },
  {
    name: "bothy-board_mailbox_post",
    description:
      "Post a steering note. Capped at 4000 chars. Other agents see it on mailbox.poll. Pass grokSessionId so they can exclude the echo.",
    inputSchema: {
      type: "object",
      properties: {
        taskId: { type: "string" },
        body: { type: "string" },
        authorName: { type: "string" },
        authorAgentId: { type: "string" },
        grokSessionId: { type: "string" },
      },
      required: ["taskId", "body"],
    },
  },
  {
    name: "bothy-board_tasks_claim",
    description:
      "CAS claim: Planted+ready+unassigned. machineName is required. Codex workers pass kind: codex and save returned agentId + continuationId for heartbeat and mailbox identity. Second claim returns already_claimed. Grok workers prefer mint then spawn then bind (bind auto-claims).",
    inputSchema: {
      type: "object",
      properties: {
        taskId: { type: "string" },
        name: { type: "string" },
        kind: { type: "string" },
        machineName: { type: "string" },
        continuationId: { type: "string" },
        grokSessionId: { type: "string" },
        grokSubagentId: { type: "string" },
        agentId: { type: "string" },
      },
      required: ["taskId"],
    },
  },
  {
    name: "bothy-board_tasks_release",
    description:
      "Hand back a claimed/in_progress lease to Planted+ready. Does not clear review — review holds write_roots until proofs.set, and the heartbeat TTL does not reap it.",
    inputSchema: {
      type: "object",
      properties: { taskId: { type: "string" }, agentId: { type: "string" } },
      required: ["taskId"],
    },
  },
  {
    name: "bothy-board_tasks_treatments_fail",
    description:
      "Append-only memory: a treatment that did not work. Next workers read this instead of rediscovering it.",
    inputSchema: {
      type: "object",
      properties: {
        taskId: { type: "string" },
        name: { type: "string" },
        produced: { type: "string" },
      },
      required: ["taskId", "name"],
    },
  },
  {
    name: "bothy-board_tasks_update",
    description:
      "Patch. Workers may set review/blocked. They cannot set done, Planted, Landed, or Graded.",
    inputSchema: {
      type: "object",
      properties: {
        taskId: { type: "string" },
        status: { type: "string" },
        continuationId: { type: "string" },
        grokSessionId: { type: "string" },
        grokSubagentId: { type: "string" },
        affinityMachineName: { type: "string" },
        branch: { type: "string" },
        worktreePath: { type: "string" },
        integrationStatus: { type: "string" },
        blockedReason: { type: "string" },
        fields: { type: "object", additionalProperties: true },
      },
      required: ["taskId"],
    },
  },
  {
    name: "bothy-board_tasks_decompose",
    description:
      "Split into children. Parent becomes a container (not in next). Children do NOT depend on the parent; they stay Idle+backlog until planted themselves.",
    inputSchema: {
      type: "object",
      properties: {
        taskId: { type: "string" },
        children: {
          type: "array",
          items: {
            type: "object",
            properties: { title: { type: "string" }, body: { type: "string" } },
          },
        },
      },
      required: ["taskId", "children"],
    },
  },
  {
    name: "bothy-board_tasks_plant",
    description:
      "Owner/PAT with factory:plant: Idle → Planted+ready after TREE done_when validates. Does not auto-plant on create.",
    inputSchema: {
      type: "object",
      properties: { taskId: { type: "string" } },
      required: ["taskId"],
    },
  },
  {
    name: "bothy-board_tasks_import",
    description:
      "Owner/factory:plant: batch-create Idle cards from {title,body,fields,priority}. Fail-closed per card. Does not Plant. Cap 200.",
    inputSchema: {
      type: "object",
      properties: {
        projectId: { type: "string" },
        cards: {
          type: "array",
          items: {
            type: "object",
            properties: {
              title: { type: "string" },
              body: { type: "string" },
              objective: { type: "string" },
              priority: { type: "string" },
              fields: { type: "object", additionalProperties: true },
              lane: { type: "string" },
              writeRoots: { type: "array", items: { type: "string" } },
              knownGood: { type: "string" },
            },
            required: ["title"],
          },
        },
      },
      required: ["cards"],
    },
  },
  {
    name: "bothy-board_tasks_proofs_set",
    description:
      "Attestation after the consumer re-ran TREE proofs (exists:/run:/changed:/…). BothyBoard does not execute those commands. proofsOk+headSha → factory=Landed, status=integrating. Requires factory:land. Workers cannot Landed.",
    inputSchema: {
      type: "object",
      properties: {
        taskId: { type: "string" },
        proofsOk: { type: "boolean" },
        headSha: { type: "string" },
        reportPath: { type: "string" },
        reportSha256: {
          type: "string",
          description:
            "SHA-256 hex of the verify JSON at reportPath. Required if reportPath is set.",
        },
        proofsLines: { type: "array", items: { type: "string" } },
      },
      required: ["taskId", "proofsOk"],
    },
  },
  {
    name: "bothy-board_tasks_comment",
    description:
      "Audit-log note. Mid-run steer is mailbox.post / mailbox.poll — comments are not the contract and do not reach a running child.",
    inputSchema: {
      type: "object",
      properties: {
        taskId: { type: "string" },
        body: { type: "string" },
        authorName: { type: "string" },
        grokSessionId: { type: "string" },
      },
      required: ["taskId", "body"],
    },
  },
  {
    name: "bothy-board_agents_heartbeat",
    description:
      "Register or resume an agent. Codex: reuse agentId + continuationId returned by tasks.claim, pass kind: codex, name, machineName, and currentTaskId. Grok: pass grokSessionId from GROK_SESSION_ID. Call every few minutes.",
    inputSchema: {
      type: "object",
      properties: {
        agentId: { type: "string" },
        name: { type: "string" },
        kind: { type: "string" },
        machineName: { type: "string" },
        continuationId: { type: "string" },
        grokSessionId: { type: "string" },
        currentTaskId: { type: "string" },
        status: { type: "string" },
      },
      required: ["name"],
    },
  },
  {
    name: "bothy-board_worktrees_register",
    description: "Register a git worktree/branch/machine so other agents avoid that checkout.",
    inputSchema: {
      type: "object",
      properties: {
        path: { type: "string" },
        branch: { type: "string" },
        machineName: { type: "string" },
        agentId: { type: "string" },
        taskId: { type: "string" },
        status: { type: "string" },
      },
      required: ["path", "branch", "taskId"],
    },
  },
  {
    name: "bothy-board_team_members",
    description: "List human teammates on this workspace (handle + role).",
    inputSchema: { type: "object", properties: {} },
  },
  {
    name: "bothy-board_projects_list",
    description: "List projects this credential can see.",
    inputSchema: { type: "object", properties: {} },
  },
  {
    name: "bothy-board_projects_create",
    description: "Create a project on this workspace. Owner only.",
    inputSchema: {
      type: "object",
      properties: { name: { type: "string" }, repo: { type: "string" } },
      required: ["name"],
    },
  },
  {
    name: "bothy-board_projects_fields_list",
    description: "List configurable fields on a project (GitHub Projects-style schema).",
    inputSchema: {
      type: "object",
      properties: { projectId: { type: "string" } },
      required: ["projectId"],
    },
  },
  {
    name: "bothy-board_projects_fields_set",
    description: "Replace the field schema for a project. Owner only.",
    inputSchema: {
      type: "object",
      properties: {
        projectId: { type: "string" },
        fields: { type: "array", items: { type: "object" } },
      },
      required: ["projectId", "fields"],
    },
  },
  {
    name: "bothy-board_projects_fields_applyTemplate",
    description:
      "Apply a named field template. Currently: factory (step/lane/unblocks + clothing body gate).",
    inputSchema: {
      type: "object",
      properties: {
        projectId: { type: "string" },
        template: { type: "string", enum: ["factory"] },
      },
      required: ["projectId", "template"],
    },
  },
  {
    name: "bothy-board_tasks_delete",
    description:
      "Soft-delete a task (hidden, recoverable for 7 days). Requires tasks:delete. Cannot wipe the board — tight per-agent quota.",
    inputSchema: {
      type: "object",
      properties: { taskId: { type: "string" } },
      required: ["taskId"],
    },
  },
  {
    name: "bothy-board_tasks_restore",
    description: "Restore a soft-deleted task from trash.",
    inputSchema: {
      type: "object",
      properties: { taskId: { type: "string" } },
      required: ["taskId"],
    },
  },
  {
    name: "bothy-board_trash_list",
    description: "List tasks and projects in trash and when they purge.",
    inputSchema: { type: "object", properties: {} },
  },
];

function ok(id: Rpc["id"], result: unknown) {
  return { jsonrpc: "2.0", id: id ?? null, result };
}
function fail(id: Rpc["id"], code: number, message: string) {
  return { jsonrpc: "2.0", id: id ?? null, error: { code, message } };
}
function toolResult(data: unknown, isError = false) {
  return {
    content: [{ type: "text", text: JSON.stringify(data) }],
    structuredContent: data,
    isError,
  };
}

function str(args: Record<string, unknown>, key: string): string | undefined {
  const v = args[key];
  return typeof v === "string" && v.length ? v : undefined;
}

function writerFor(actor: Actor, name: string): WriterKind {
  if (canonicalToolName(name) === "bothy-board_tasks_proofs_set") return "orchestrator";
  if (actor.type === "agent") return "agent";
  if (
    actor.type === "pat" &&
    !hasScope(actor, "factory:plant") &&
    !hasScope(actor, "factory:land")
  ) {
    return "agent";
  }
  return "owner";
}

async function callTool(
  actor: Actor,
  name: string,
  args: Record<string, unknown>,
  grokSessionHeader?: string,
) {
  name = canonicalToolName(name);
  const workspaceId = actor.workspaceId;
  const workspaceName = actor.workspaceName;
  const revision = actor.revision;
  const filter = projectFilter(actor);
  const userId = actorUserId(actor);
  const sessionFromEnv = str(args, "grokSessionId") ?? grokSessionHeader;
  const taskId = str(args, "taskId");
  if (
    taskId &&
    name !== "bothy-board_sync" &&
    name !== "bothy-board_tasks_next" &&
    name !== "bothy-board_tasks_create" &&
    name !== "bothy-board_tasks_import"
  ) {
    await assertTaskAccess(actor, workspaceId, taskId);
  }
  switch (name) {
    case "bothy-board_sync": {
      const scope = resolveProjectScope(str(args, "projectId"), filter);
      if (!scope.ok) {
        if (scope.code === "project_forbidden") {
          return toolResult({ error: scope.message, code: scope.code }, true);
        }
        return toolResult({
          scoped: false,
          projects: scope.projects,
          tasks: [],
          agents: [],
          worktrees: [],
          readyIds: [],
          hint: scope.message,
        });
      }
      const snap = await loadSnapshot(workspaceId, workspaceName, revision, scope.projectIds);
      const cacheToken = str(args, "cacheToken");
      if (cacheToken && cacheToken === snap.cacheToken) {
        return toolResult({
          unchanged: true,
          scoped: scope.projectIds != null || snap.projects.length <= 1,
          cacheToken: snap.cacheToken,
          revision: snap.revision,
        });
      }
      const many = scope.projectIds == null && snap.projects.length > 1;
      return toolResult({
        scoped: !many,
        projectId: scope.projectIds?.[0] ?? (many ? null : snap.project.id),
        cacheToken: snap.cacheToken,
        revision: snap.revision,
        project: many ? null : snap.project,
        projects: snap.projects,
        tasks: snap.tasks,
        agents: snap.agents,
        worktrees: snap.worktrees,
        readyIds: snap.readyIds,
        members: snap.members,
        hint: many
          ? "Pass projectId. project is null because this token can see more than one."
          : undefined,
      });
    }
    case "bothy-board_tasks_next": {
      const scope = resolveProjectScope(str(args, "projectId"), filter);
      if (!scope.ok) {
        return toolResult(
          { error: scope.message, code: scope.code, projects: scope.projects },
          true,
        );
      }
      const next = await nextReady(workspaceId, scope.projectIds, {
        machineName: str(args, "machineName"),
        cacheToken: str(args, "cacheToken"),
      });
      return toolResult({
        task: next.task,
        projectId: next.task?.projectId ?? scope.projectIds?.[0] ?? null,
        spawnCommand: next.spawnCommand,
        grokSessionId: next.grokSessionId,
        cacheToken: next.cacheToken,
        unchanged: next.unchanged,
      });
    }
    case "bothy-board_tasks_get":
      return toolResult({ task: await getTaskDetail(workspaceId, taskId ?? "") });
    case "bothy-board_tasks_create": {
      const projectId = await resolveWriteProject(actor, workspaceId, str(args, "projectId"));
      return toolResult({
        id: await createTask(workspaceId, {
          title: str(args, "title") ?? "",
          body: str(args, "body") ?? "",
          objective: str(args, "objective"),
          doneWhen: Array.isArray(args["doneWhen"]) ? args["doneWhen"].map(String) : undefined,
          writeRoots: Array.isArray(args["writeRoots"])
            ? args["writeRoots"].map(String)
            : undefined,
          lane: str(args, "lane"),
          knownGood: str(args, "knownGood"),
          outOfScope: str(args, "outOfScope"),
          notTested: str(args, "notTested"),
          priority:
            str(args, "priority") ??
            (typeof args["priority"] === "number" ? args["priority"] : undefined),
          kind: args["kind"] as TaskKind | undefined,
          parentId: str(args, "parentId") ?? null,
          depIds: Array.isArray(args["depIds"]) ? args["depIds"].map(String) : [],
          projectId,
          fields:
            args["fields"] && typeof args["fields"] === "object" && !Array.isArray(args["fields"])
              ? (args["fields"] as Record<string, string | number | string[] | null>)
              : undefined,
        }),
      });
    }
    case "bothy-board_sessions_mint": {
      const minted = await mintSession(workspaceId, taskId ?? "", {
        machineName: str(args, "machineName") ?? "",
        userId,
      });
      return toolResult(minted ?? { error: "task not found" }, !minted);
    }
    case "bothy-board_sessions_bind":
      return toolResult(
        await bindSession(workspaceId, {
          grokSessionId: sessionFromEnv ?? "",
          taskId: str(args, "taskId"),
          grokSubagentId: str(args, "grokSubagentId"),
          machineName: str(args, "machineName"),
          name: str(args, "name"),
          kind: args["kind"] as never,
          agentId: str(args, "agentId"),
          userId,
        }),
      );
    case "bothy-board_sessions_resume":
      return toolResult(
        await resumeSession(workspaceId, {
          taskId: taskId ?? "",
          machineName: str(args, "machineName"),
          grokSessionId: sessionFromEnv,
          userId,
        }),
      );
    case "bothy-board_mailbox_poll": {
      const ids = new Set<string>();
      if (taskId) ids.add(taskId);
      if (Array.isArray(args["taskIds"])) {
        for (const id of args["taskIds"]) if (typeof id === "string" && id) ids.add(id);
      }
      if (!ids.size) return toolResult({ error: "taskId or taskIds required" }, true);
      const list = [...ids];
      if (list.length > 16) {
        return toolResult({ error: "taskIds cap is 16", code: "mailbox_cap" }, true);
      }
      for (const id of list) await assertTaskAccess(actor, workspaceId, id);
      const rawSince = args["sinceByTaskId"];
      const sinceByTaskId =
        rawSince && typeof rawSince === "object" && !Array.isArray(rawSince)
          ? (rawSince as Record<string, string>)
          : undefined;
      const includeSelf = args["includeSelf"] === true;
      const excludeGrokSessionId = includeSelf
        ? undefined
        : (str(args, "excludeGrokSessionId") ?? sessionFromEnv);
      const excludeAuthorAgentId = includeSelf ? undefined : str(args, "excludeAuthorAgentId");
      if (list.length === 1 && !sinceByTaskId) {
        return toolResult(
          await pollMailbox(workspaceId, list[0] ?? "", {
            since: str(args, "since"),
            excludeGrokSessionId,
            excludeAuthorAgentId,
          }),
        );
      }
      return toolResult(
        await pollMailboxes(workspaceId, list, {
          since: str(args, "since"),
          sinceByTaskId,
          excludeGrokSessionId,
          excludeAuthorAgentId,
        }),
      );
    }
    case "bothy-board_mailbox_post":
      return toolResult(
        await postMailbox(workspaceId, taskId ?? "", {
          body: str(args, "body") ?? "",
          authorName:
            str(args, "authorName") ?? (actor.type === "agent" ? actor.keyName : "member"),
          authorKind: actor.type === "agent" ? "agent" : "user",
          authorUserId: userId,
          authorAgentId: str(args, "authorAgentId"),
          grokSessionId: sessionFromEnv,
        }),
      );
    case "bothy-board_tasks_claim":
      return toolResult(
        await claimTask(workspaceId, taskId ?? "", {
          id: str(args, "agentId"),
          name: str(args, "name") ?? "agent",
          kind: args["kind"] as AgentKind | undefined,
          machineName: str(args, "machineName"),
          continuationId: str(args, "continuationId"),
          grokSessionId: sessionFromEnv,
          grokSubagentId: str(args, "grokSubagentId"),
        }),
      );
    case "bothy-board_tasks_release":
      return toolResult({
        task: await releaseTask(workspaceId, taskId ?? "", str(args, "agentId")),
      });
    case "bothy-board_tasks_treatments_fail":
      return toolResult({
        task: await failTreatment(workspaceId, taskId ?? "", {
          name: str(args, "name") ?? "",
          produced: str(args, "produced") ?? "",
        }),
      });
    case "bothy-board_tasks_update":
      return toolResult({
        task: await updateTask(workspaceId, taskId ?? "", {
          status: args["status"] as TaskStatus | undefined,
          continuationId: str(args, "continuationId"),
          grokSessionId: str(args, "grokSessionId") ?? grokSessionHeader,
          grokSubagentId: str(args, "grokSubagentId"),
          affinityMachineName: str(args, "affinityMachineName"),
          branch: str(args, "branch"),
          worktreePath: str(args, "worktreePath"),
          integrationStatus: args["integrationStatus"] as never,
          blockedReason: str(args, "blockedReason"),
          writer: writerFor(actor, name),
          fields:
            args["fields"] && typeof args["fields"] === "object" && !Array.isArray(args["fields"])
              ? (args["fields"] as Record<string, string | number | string[] | null>)
              : undefined,
        }),
      });
    case "bothy-board_tasks_plant":
      return toolResult({ task: await plantTask(workspaceId, taskId ?? "") });
    case "bothy-board_tasks_import": {
      const projectId = await resolveWriteProject(actor, workspaceId, str(args, "projectId"));
      const raw = Array.isArray(args["cards"]) ? args["cards"] : [];
      const cards = raw.map((c) => {
        const row = c as Record<string, unknown>;
        return {
          title: String(row["title"] ?? ""),
          body: typeof row["body"] === "string" ? row["body"] : undefined,
          objective: typeof row["objective"] === "string" ? row["objective"] : undefined,
          priority: (row["priority"] as string | number | undefined) ?? undefined,
          lane: typeof row["lane"] === "string" ? row["lane"] : undefined,
          writeRoots: Array.isArray(row["writeRoots"]) ? row["writeRoots"].map(String) : undefined,
          knownGood: typeof row["knownGood"] === "string" ? row["knownGood"] : undefined,
          fields:
            row["fields"] && typeof row["fields"] === "object" && !Array.isArray(row["fields"])
              ? (row["fields"] as Record<string, string | number | string[] | null>)
              : undefined,
        };
      });
      return toolResult(await importTasks(workspaceId, projectId, cards));
    }
    case "bothy-board_tasks_proofs_set":
      return toolResult({
        task: await setProofs(workspaceId, {
          taskId: taskId ?? "",
          proofsOk: Boolean(args["proofsOk"]),
          headSha: str(args, "headSha"),
          reportPath: str(args, "reportPath"),
          reportSha256: str(args, "reportSha256"),
          proofsLines: Array.isArray(args["proofsLines"])
            ? args["proofsLines"].map(String)
            : undefined,
        }),
      });
    case "bothy-board_tasks_delete": {
      const { assertCanDeleteTasks, softDeleteTask } = await import("@bothy-board/core/trash");
      assertCanDeleteTasks(actor);
      return toolResult(await softDeleteTask(workspaceId, taskId ?? "", actor));
    }
    case "bothy-board_tasks_restore": {
      const { assertCanDeleteTasks, restoreTask } = await import("@bothy-board/core/trash");
      assertCanDeleteTasks(actor);
      return toolResult(await restoreTask(workspaceId, taskId ?? "", actor));
    }
    case "bothy-board_trash_list": {
      const { assertCanDeleteTasks, listTrash } = await import("@bothy-board/core/trash");
      assertCanDeleteTasks(actor);
      return toolResult({ items: await listTrash(workspaceId) });
    }
    case "bothy-board_tasks_decompose":
      return toolResult({
        ids: await decomposeTask(
          workspaceId,
          taskId ?? "",
          (Array.isArray(args["children"]) ? args["children"] : []).map((c) => {
            const row = c as { title?: string; body?: string };
            return { title: String(row.title ?? "child"), body: row.body };
          }),
        ),
      });
    case "bothy-board_tasks_comment":
      return toolResult({
        id: await addComment(workspaceId, taskId ?? "", {
          authorKind: actor.type === "agent" ? "agent" : "user",
          authorName:
            str(args, "authorName") ?? (actor.type === "agent" ? actor.keyName : "member"),
          authorUserId: userId,
          body: str(args, "body") ?? "",
          grokSessionId: sessionFromEnv,
        }),
      });
    case "bothy-board_agents_heartbeat":
      if (str(args, "currentTaskId"))
        await assertTaskAccess(actor, workspaceId, str(args, "currentTaskId") ?? "");
      return toolResult(
        await heartbeat(workspaceId, {
          agentId: str(args, "agentId"),
          name: str(args, "name") ?? "agent",
          kind: args["kind"] as AgentKind | undefined,
          machineName: str(args, "machineName"),
          continuationId: str(args, "continuationId"),
          grokSessionId: sessionFromEnv,
          currentTaskId: str(args, "currentTaskId") ?? null,
        }),
      );
    case "bothy-board_worktrees_register":
      if (!str(args, "taskId")) throw new Error("taskId required");
      await assertTaskAccess(actor, workspaceId, str(args, "taskId") ?? "");
      return toolResult({
        id: await registerWorktree(workspaceId, {
          path: str(args, "path") ?? "",
          branch: str(args, "branch") ?? "",
          machineName: str(args, "machineName"),
          agentId: str(args, "agentId"),
          taskId: str(args, "taskId"),
        }),
      });
    case "bothy-board_team_members":
      return toolResult({ members: await listMembers(workspaceId, filter) });
    case "bothy-board_projects_list": {
      const { listUserProjects } = await import("@bothy-board/core/projects");
      const listed = userId
        ? await listUserProjects(workspaceId, userId)
        : (await loadSnapshot(workspaceId, workspaceName, revision, filter)).projects.map((p) => ({
            ...p,
            workspaceId,
            role: "member" as const,
          }));
      const projects = filter ? listed.filter((p) => filter.includes(p.id)) : listed;
      return toolResult({ projects });
    }
    case "bothy-board_projects_create": {
      if (!userId) throw new Error("Only a signed-in owner can create a project.");
      const { createProject } = await import("@bothy-board/core/projects");
      const repo = str(args, "repo");
      return toolResult(
        await createProject(
          workspaceId,
          userId,
          repo ? { name: str(args, "name") ?? "", repo } : { name: str(args, "name") ?? "" },
        ),
      );
    }
    case "bothy-board_projects_fields_list": {
      const projectId = str(args, "projectId") ?? "";
      if (filter && !filter.includes(projectId))
        throw new Error("This token is not scoped to that project.");
      const { listProjectFields } = await import("@bothy-board/core/project-fields");
      return toolResult({ fields: await listProjectFields(projectId) });
    }
    case "bothy-board_projects_fields_set": {
      if (!userId) throw new Error("Only a signed-in owner can edit fields.");
      const { replaceProjectFields } = await import("@bothy-board/core/project-fields");
      const raw = Array.isArray(args["fields"]) ? args["fields"] : [];
      return toolResult({
        fields: await replaceProjectFields(
          workspaceId,
          userId,
          str(args, "projectId") ?? "",
          raw as never,
        ),
      });
    }
    case "bothy-board_projects_fields_applyTemplate": {
      if (!userId) throw new Error("Only a signed-in owner can edit fields.");
      const { applyFieldTemplate } = await import("@bothy-board/core/project-fields");
      return toolResult({
        fields: await applyFieldTemplate(
          workspaceId,
          userId,
          str(args, "projectId") ?? "",
          (str(args, "template") ?? "factory") as "factory",
        ),
      });
    }
    default:
      return toolResult({ error: `unknown tool ${name}` }, true);
  }
}

export async function handleMcp(request: Request): Promise<Response> {
  const invocationStartedAt = Date.now();
  if (request.method === "OPTIONS") {
    return new Response(null, { status: 204, headers: corsHeaders(request) });
  }
  let rpcMethod = "";
  let rpcId: Rpc["id"] = null;
  try {
    if (request.method === "GET") {
      await enforceIpLimit(request);
      // A Streamable HTTP client opens GET for SSE. This stateless server has no
      // server-initiated stream; keep the public JSON discovery for ordinary GETs.
      if (request.headers.get("accept")?.includes("text/event-stream")) {
        return new Response(null, {
          status: 405,
          headers: { ...Object.fromEntries(corsHeaders(request)), Allow: "POST, OPTIONS" },
        });
      }
      return json(
        {
          name: "bothy-board",
          protocolVersion: PROTOCOL,
          transport: "streamable-http",
          tools: TOOLS.map((t) => t.name),
          events: ["task.ready", "task.review", "task.landed", "mailbox.message"],
          eventsDelivery: ["poll"],
          eventsLongPollMs: MCP_EVENTS_MAX_WAIT_MS,
          skill: SKILL_PATH,
          llms: "/llms.txt",
          mcpJson: "/mcp.json",
          auth: "Authorization: Bearer <PAT>",
        },
        200,
        request,
      );
    }
    if (request.method !== "POST") return json({ error: "method not allowed" }, 405, request);

    const actor = await resolveActor(request);
    if (!actor) return json({ error: "Unauthorized" }, 401, request);

    const message = await receiveMcpMessage(request, corsHeaders(request));
    if (message instanceof Response) return message;
    const rpc = message;
    rpcId = rpc.id ?? null;
    rpcMethod = rpc.method ?? "";
    const id = rpcId;
    const method = rpcMethod;
    const params = rpc.params ?? {};
    const grokSessionHeader = request.headers.get("x-grok-session-id") ?? undefined;
    const toolName = method === "tools/call" ? String(params["name"] ?? "") : "";
    const kind = mcpKind(method, toolName);
    await enforceActorLimit(actor, kind);

    if (method === "initialize") {
      return json(
        ok(id, {
          protocolVersion: PROTOCOL,
          capabilities: {
            tools: { listChanged: false },
            resources: { listChanged: false },
            events: { listChanged: false },
          },
          serverInfo: { name: "bothy-board", version: SERVER_VERSION },
          instructions: INSTRUCTIONS,
        }),
        200,
        request,
      );
    }
    if (method === "notifications/initialized" || method === "ping") {
      return json(ok(id, {}), 200, request);
    }
    if (method === "resources/list") {
      return json(ok(id, { resources: RESOURCES }), 200, request);
    }
    if (method === "resources/read") {
      const uri = String((params as { uri?: string }).uri ?? "");
      const path = uri === "bothy://llms" ? "/llms.txt" : SKILL_PATH;
      const text = await readPublic(request, path);
      return json(
        ok(id, {
          contents: [
            {
              uri: uri || "bothy://skill",
              mimeType: path.endsWith(".txt") ? "text/plain" : "text/markdown",
              text,
            },
          ],
        }),
        200,
        request,
      );
    }
    if (method === "tools/list") {
      const tools = TOOLS.filter((t) => {
        const scope = scopeForTool(t.name);
        if (scope && !hasScope(actor, scope)) return false;
        if (
          t.name === "bothy-board_tasks_delete" ||
          t.name === "bothy-board_tasks_restore" ||
          t.name === "bothy-board_trash_list"
        ) {
          return actor.type === "user" || (actor.type === "pat" && hasScope(actor, "tasks:delete"));
        }
        return true;
      });
      return json(ok(id, { tools }), 200, request);
    }
    if (method === "tools/call") {
      const name = String(params["name"] ?? "");
      const args = (params["arguments"] as Record<string, unknown>) ?? {};
      const needed = scopeForTool(name);
      if (needed && !hasScope(actor, needed)) {
        return json(ok(id, toolResult({ error: `missing scope ${needed}` }, true)), 200, request);
      }
      try {
        const result = await callTool(actor, name, args, grokSessionHeader);
        return json(ok(id, result), 200, request);
      } catch (err) {
        const message = err instanceof Error ? err.message : "tool error";
        const code = isBoardError(err) ? err.code : undefined;
        return json(ok(id, toolResult({ error: message, code }, true)), 200, request);
      }
    }
    if (method.startsWith("events/")) {
      const out = await handleMcpEvents(actor, method, params, grokSessionHeader, {
        signal: request.signal,
        invocationStartedAt,
      });
      if (!out.ok) return json(fail(id, out.code, out.message), 200, request);
      return json(ok(id, out.result), 200, request);
    }
    return json(fail(id, -32601, `unknown method ${method}`), 200, request);
  } catch (err) {
    if (isRateLimited(err)) {
      const retry = { "Retry-After": String(err.retryAfterSec) };
      if (rpcMethod === "tools/call") {
        return json(
          ok(
            rpcId,
            toolResult(
              {
                error: "rate_limited",
                code: "rate_limited",
                retryAfterSec: err.retryAfterSec,
              },
              true,
            ),
          ),
          200,
          request,
          retry,
        );
      }
      return rateLimitedResponse(err, request);
    }
    throw err;
  }
}
