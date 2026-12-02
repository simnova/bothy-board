import assert from "node:assert/strict";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { createServer } from "vite";

test("Codex and Grok discover and call the existing MCP tools", async () => {
  const server = await createServer({
    configFile: false,
    root: fileURLToPath(new URL("../../../", import.meta.url)),
    server: { middlewareMode: true, watch: null, hmr: false, ws: false },
    appType: "custom",
    plugins: [
      {
        name: "test-actor",
        enforce: "pre",
        resolveId(id, importer) {
          if (id === "./actor" && importer?.includes("/lib/bothy-board/")) return "\0test-actor";
        },
        load(id) {
          if (id === "\0test-actor")
            return `
        export {actorUserId, hasScope, projectFilter} from '@bothy-board/core/actor';
        export async function resolveActor(request) {
          if (request.headers.get('authorization') !== 'Bearer test-pat') return null;
          return {type:'user', userId:'test-user', workspaceId:'test-workspace', workspaceName:'Test', revision:1};
        }
      `;
        },
      },
    ],
  });
  try {
    const { handleMcp } = await server.ssrLoadModule("/src/lib/bothy-board/mcp.ts");
    const post = (body, auth = true) =>
      handleMcp(
        new Request("https://bothy.test/api/mcp", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Accept: "application/json, text/event-stream",
            ...(auth ? { Authorization: "Bearer test-pat" } : {}),
          },
          body: JSON.stringify(body),
        }),
      );
    const init = await post({
      jsonrpc: "2.0",
      id: 0,
      method: "initialize",
      params: {
        protocolVersion: "2025-03-26",
        capabilities: {},
        clientInfo: { name: "codex", version: "test" },
      },
    });
    assert.equal(init.status, 200);
    assert.equal((await init.json()).result.protocolVersion, "2025-03-26");
    const ack = await post({ jsonrpc: "2.0", method: "notifications/initialized" });
    assert.equal(ack.status, 202);
    assert.equal(await ack.text(), "");
    const list = await post({ jsonrpc: "2.0", id: 1, method: "tools/list" });
    const tools = (await list.json()).result.tools;
    assert.ok(tools.length > 0);
    const called = await post({
      jsonrpc: "2.0",
      id: 2,
      method: "tools/call",
      params: { name: "bothy-board_mailbox_poll", arguments: {} },
    });
    assert.equal((await called.json()).result.isError, true);
    const unauthorized = await post({ jsonrpc: "2.0", id: 3, method: "tools/list" }, false);
    assert.equal(unauthorized.status, 401);
    const get = await handleMcp(
      new Request("https://bothy.test/api/mcp", { headers: { Accept: "text/event-stream" } }),
    );
    assert.equal(get.status, 405);
    const discovery = await handleMcp(new Request("https://bothy.test/api/mcp"));
    assert.equal(discovery.status, 200);
    assert.equal((await discovery.json()).tools.length, tools.length);
    // Grok's existing JSON-only requests, empty initialization params, dotted
    // aliases, session header, and public discovery must continue working.
    const grokPost = (body) =>
      handleMcp(
        new Request("https://bothy.test/api/mcp", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: "Bearer test-pat",
            "X-Grok-Session-Id": "grok-test-session",
          },
          body: JSON.stringify(body),
        }),
      );
    const grokInit = await grokPost({
      jsonrpc: "2.0",
      id: "grok-init",
      method: "initialize",
      params: {},
    });
    assert.equal(grokInit.status, 200);
    assert.equal((await grokInit.json()).id, "grok-init");
    const legacyInitialized = await grokPost({
      jsonrpc: "2.0",
      id: null,
      method: "notifications/initialized",
    });
    assert.equal(legacyInitialized.status, 200);
    assert.deepEqual((await legacyInitialized.json()).result, {});
    const grokList = await grokPost({ jsonrpc: "2.0", id: "grok-list", method: "tools/list" });
    assert.deepEqual((await grokList.json()).result.tools, tools);
    for (const name of ["bothy-board_mailbox_poll", "bothy-board.mailbox.poll"]) {
      const response = await grokPost({
        jsonrpc: "2.0",
        id: name,
        method: "tools/call",
        params: { name, arguments: {} },
      });
      const body = await response.json();
      assert.equal(response.status, 200);
      assert.equal(body.result.structuredContent.error, "taskId or taskIds required");
    }
    assert.ok(tools.some((t) => t.name === "bothy-board_sessions_mint"));
    assert.ok(tools.some((t) => t.name === "bothy-board_sessions_bind"));
    assert.ok(tools.some((t) => t.name === "bothy-board_sessions_resume"));
  } finally {
    await server.close();
  }
});
