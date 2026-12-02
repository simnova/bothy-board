import assert from "node:assert/strict";
import { test } from "node:test";
import { receiveMcpMessage } from "./mcp-protocol.ts";

function receive(body: unknown) {
  return receiveMcpMessage(
    new Request("https://bothyboard.test/api/mcp", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
      },
      body: JSON.stringify(body),
    }),
    new Headers({ "Access-Control-Allow-Origin": "*" }),
  );
}

test("Codex handshake: initialize, empty initialized acknowledgment, then tools/list", async () => {
  const init = {
    jsonrpc: "2.0",
    id: 0,
    method: "initialize",
    params: { protocolVersion: "2025-03-26" },
  };
  assert.deepEqual(await receive(init), init);
  const initialized = await receive({ jsonrpc: "2.0", method: "notifications/initialized" });
  assert.ok(initialized instanceof Response);
  assert.equal(initialized.status, 202);
  assert.equal(await initialized.text(), "");
  assert.equal(initialized.headers.get("Content-Type"), null);
  assert.equal(initialized.headers.get("Access-Control-Allow-Origin"), "*");
  const list = { jsonrpc: "2.0", id: 1, method: "tools/list", params: {} };
  assert.deepEqual(await receive(list), list);
});

test("all notifications are acknowledged without a JSON-RPC response", async () => {
  for (const method of [
    "notifications/cancelled",
    "notifications/progress",
    "custom/notification",
  ]) {
    const result = await receive({ jsonrpc: "2.0", method });
    assert.ok(result instanceof Response);
    assert.equal(result.status, 202);
    assert.equal(await result.text(), "");
  }
});

test("requests with IDs still dispatch, including ping and empty string IDs", async () => {
  for (const id of [0, "", "ping-1", null]) {
    const rpc = { jsonrpc: "2.0", id, method: "ping" };
    assert.deepEqual(await receive(rpc), rpc);
  }
});

test("malformed envelopes return Invalid Request instead of crashing or acknowledging", async () => {
  for (const body of [
    null,
    [],
    1,
    {},
    { method: "ping" },
    { jsonrpc: "2.0", method: 1 },
    { jsonrpc: "2.0", method: "ping", id: {} },
    { jsonrpc: "2.0", method: "ping", params: [] },
  ]) {
    const result = await receive(body);
    assert.ok(result instanceof Response);
    assert.equal(result.status, Array.isArray(body) ? 200 : 400);
    assert.equal((await result.json()).error.code, -32600);
  }
});

test("invalid JSON returns Parse error", async () => {
  const result = await receiveMcpMessage(
    new Request("https://bothyboard.test/api/mcp", {
      method: "POST",
      body: "{",
    }),
    new Headers(),
  );
  assert.ok(result instanceof Response);
  assert.equal(result.status, 400);
  assert.equal((await result.json()).error.code, -32700);
});
