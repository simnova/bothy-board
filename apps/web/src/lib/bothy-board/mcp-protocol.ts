export type Rpc = {
  jsonrpc: "2.0";
  id?: string | number | null;
  method: string;
  params?: Record<string, unknown>;
};

/** Receive one Streamable HTTP message, acknowledging notifications without JSON. */
export async function receiveMcpMessage(
  request: Request,
  headers: Headers,
): Promise<Rpc | Response> {
  const reject = (code: number, message: string, status = 400) => {
    headers.set("Content-Type", "application/json");
    return new Response(JSON.stringify({ jsonrpc: "2.0", id: null, error: { code, message } }), {
      status,
      headers,
    });
  };
  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return reject(-32700, "Parse error");
  }
  if (Array.isArray(body)) {
    // Preserve the existing error envelope/status for clients that try batching.
    return reject(-32600, "JSON-RPC batching is not supported. Send one request.", 200);
  }
  if (!body || typeof body !== "object") return reject(-32600, "Invalid Request");
  const rpc = body as Record<string, unknown>;
  if (
    rpc["jsonrpc"] !== "2.0" ||
    typeof rpc["method"] !== "string" ||
    !rpc["method"] ||
    ("id" in rpc &&
      rpc["id"] !== null &&
      typeof rpc["id"] !== "string" &&
      typeof rpc["id"] !== "number") ||
    ("params" in rpc &&
      (!rpc["params"] || typeof rpc["params"] !== "object" || Array.isArray(rpc["params"])))
  ) {
    return reject(-32600, "Invalid Request");
  }
  // In particular, Codex awaits this acknowledgment for notifications/initialized
  // before listing tools. A 200 response with id:null fails its transport handshake.
  if (!("id" in rpc)) return new Response(null, { status: 202, headers });
  return rpc as Rpc;
}
