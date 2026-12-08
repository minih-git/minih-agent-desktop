import assert from "node:assert/strict";
import { register } from "node:module";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

/*
 * What an external agent reads when a control operation fails.
 *
 * What is being pinned: the failure envelope's `code` is a string — the declared
 * application code (`data.errorCode`, then `errorCode`, then the
 * renderer-shaped string `code`) or `INTERNAL`. It was built with
 * `String(... ?? "INTERNAL")`, so a Host refusal with a numeric JSON-RPC slot
 * reached the agent as `"-32000"`, a code no document lists and no caller can
 * branch on.
 */

register(new URL("./helpers/ts-import-hooks.mjs", import.meta.url));

const { McpControlServer } = await import("../electron/main/mcp-control.ts");

async function invokeWith(rejection, t) {
  const dataDir = mkdtempSync(join(tmpdir(), "pi-mcp-control-error-"));
  const server = new McpControlServer({
    dataDir,
    port: 0,
    version: "test",
    channels: { appGetVersion: "minih-agent-desktop/app/getVersion" },
    invoke: async () => {
      throw rejection;
    },
  });
  t.after(() => server.stop());
  const info = await server.start();

  const request = async (body, headers = {}) => {
    const response = await fetch(info.url, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${info.token}`,
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
        ...headers,
      },
      body: JSON.stringify(body),
    });
    const raw = await response.text();
    return { response, body: raw ? JSON.parse(raw) : null };
  };

  const initialized = await request({
    jsonrpc: "2.0",
    id: 1,
    method: "initialize",
    params: { protocolVersion: "2025-06-18" },
  });
  const sessionId = initialized.response.headers.get("mcp-session-id");
  assert.ok(sessionId);

  const answer = await request(
    {
      jsonrpc: "2.0",
      id: 2,
      method: "tools/call",
      params: { name: "minih_agent_invoke", arguments: { operation: "app/getVersion", args: [] } },
    },
    { "Mcp-Session-Id": sessionId },
  );
  return answer.body.result.structuredContent.error;
}

test("a Host refusal reports its declared code, not the numeric slot", async (t) => {
  const error = await invokeWith(
    Object.assign(new Error("host is booting"), { code: -32000, errorCode: "HOST_UNAVAILABLE" }),
    t,
  );
  assert.equal(error.code, "HOST_UNAVAILABLE");
  assert.equal(error.message, "host is booting");
});

test("a slot-only failure reports INTERNAL, never the slot", async (t) => {
  const error = await invokeWith(Object.assign(new Error("failed"), { code: -32000 }), t);
  assert.equal(error.code, "INTERNAL");
});

test("a refusal nested under data reports the nested code", async (t) => {
  const error = await invokeWith(
    Object.assign(new Error("refused"), { code: -32000, data: { errorCode: "INVALID_PARAMS" } }),
    t,
  );
  assert.equal(error.code, "INVALID_PARAMS");
});

test("a refusal with no code reports INTERNAL", async (t) => {
  const error = await invokeWith(new Error("unavailable"), t);
  assert.equal(error.code, "INTERNAL");
});
