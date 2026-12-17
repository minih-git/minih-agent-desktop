/**
 * Minih Router Responses hand-off E2E: production sidecar, local SSE and Host bridge.
 * No real provider, credentials, user profile or running Desktop is involved.
 */
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { gunzipSync, zstdDecompressSync } from "node:zlib";
import { fixtureHost, OfflineSidecar } from "./e2e/hosted-search-sidecar.mjs";

const root = fileURLToPath(new URL("..", import.meta.url));
const bundle = join(root, "packages/agent-runtime/dist-bundle/sidecar.js");
const temporary = await mkdtemp(join(process.env.PI_SCRATCH_DIR ?? tmpdir(), "router-tools-e2e-"));
const reviewer = { name: "reviewer", description: "Review the task.", prompt: "Review only.", tools: ["Read"], source: "user" };

async function scenario(subagents) {
  const dir = join(temporary, subagents.length ? "role" : "no-role");
  const requests = [];
  const creations = [];
  let failure;
  const server = createServer(async (req, res) => {
    try {
      assert.equal(req.url, "/v1/responses");
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const encoded = Buffer.concat(chunks);
      const decoded = req.headers["content-encoding"] === "zstd" ? zstdDecompressSync(encoded)
        : req.headers["content-encoding"] === "gzip" ? gunzipSync(encoded) : encoded;
      const body = JSON.parse(decoded.toString("utf8"));
      requests.push(body);
      for (const tool of body.tools ?? []) {
        if (tool.type === "function") assert.equal(tool.strict, false, `${tool.name} must explicitly stay non-strict`);
      }
      const serial = requests.length;
      assert.ok(serial <= 3, "one search, one creation and one final answer");
      const create = body.tools.find((tool) => tool.name === "SessionCreate");
      if (serial === 1) {
        assert.equal(create, undefined, "creation remains on demand");
        for (const name of ["Read", "Bash"]) assert.ok(body.tools.some((tool) => tool.name === name));
      } else {
        assert.ok(create, "ToolSearch activates SessionCreate for the next request");
        assert.deepEqual(create.parameters.required, ["title"]);
        assert.equal(create.parameters.properties.model.type, "string");
        if (subagents.length) assert.deepEqual(create.parameters.properties.agent.anyOf.map((entry) => entry.const), ["reviewer"]);
        else assert.equal(Object.hasOwn(create.parameters.properties, "agent"), false);
      }
      const call = serial === 1 ? { name: "ToolSearch", args: { query: "SessionCreate" } }
        : serial === 2 ? { name: "SessionCreate", args: { title: "Fixture Review" } } : undefined;
      const item = call
        ? { type: "function_call", id: `fc_${serial}`, call_id: `call_${serial}`, name: call.name, arguments: JSON.stringify(call.args), status: "completed" }
        : { type: "message", id: "msg_done", role: "assistant", status: "completed", content: [{ type: "output_text", text: "The session is ready.", annotations: [] }] };
      const events = [
        { type: "response.created", response: { id: `resp_${serial}` } },
        { type: "response.output_item.done", output_index: 0, item },
        { type: "response.completed", response: { id: `resp_${serial}`, status: "completed", output: [item] } },
      ];
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.end(events.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(""));
    } catch (error) {
      failure = error;
      res.writeHead(400).end(String(error));
    }
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const fallback = fixtureHost();
  let sidecar;
  try {
    sidecar = await OfflineSidecar.start(bundle, dir, async (method, params) => {
      if (method === "tools.execute" && params.toolName === "SessionCreate") {
        creations.push(params);
        assert.deepEqual(params.args, { title: "Fixture Review" });
        assert.equal(params.mode, "agent");
        return { ok: true, content: { sessionId: "fixture-created" } };
      }
      return fallback(method, params);
    }, 15_000);
    await sidecar.prompt({
      sessionId: "router-contract",
      mode: "agent", thinkingLevel: "off", infiniteProviderRetry: false,
      scratchDir: dir, subagents, pluginTools: [], pluginSkills: [], trustedExtensions: [],
      commandShell: { id: "bash", label: "Bash", dialect: "posix", available: true, isDefault: true },
      provider: {
        id: "router-fixture", name: "Fixture router", vendorKey: "minih-router",
        apiStyle: "responses", baseUrl: `http://127.0.0.1:${server.address().port}/v1`,
        modelId: "fixture-model", apiKey: "fixture-key", supportsReasoning: false, supportedThinkingLevels: ["off"],
      },
    }, "Create a new session titled Fixture Review.");
    if (failure) throw failure;
    assert.equal(requests.length, 3);
    assert.equal(creations.length, 1);
    assert.ok([...sidecar.messages.values()].some((message) => message.role === "assistant" && message.content === "The session is ready."));
    console.log(`PASS E2E-PROVIDER-router-responses-tool-optionality (${subagents.length ? "enabled role" : "no roles"})`);
  } finally {
    await sidecar?.stop();
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
}

try {
  await scenario([]);
  await scenario([reviewer]);
} finally {
  await rm(temporary, { recursive: true, force: true });
}
