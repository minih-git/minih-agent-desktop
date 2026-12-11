import assert from "node:assert/strict";
import * as fs from "node:fs";
import test from "node:test";
import ts from "typescript";

/*
 * `Wait`, as the model reaches it (ADR bot-home-items-waits §9).
 *
 * Two things are only Main's: that a call becomes exactly one host RPC with the
 * arguments the host validates, and that the tool is visible to a bot's Home Chat
 * and nobody else's. The rules themselves — the event shapes, the deadline
 * bounds, the fifty armed waits — are host-core's and are proven there.
 */

function load(relative, imports = {}) {
  const file = new URL(relative, import.meta.url);
  const { outputText } = ts.transpileModule(fs.readFileSync(file, "utf8"), {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS },
    fileName: file.pathname,
  });
  const module = { exports: {} };
  new Function("require", "exports", "module", outputText)((id) => {
    if (Object.hasOwn(imports, id)) return imports[id];
    assert.fail(`unexpected value import: ${id}`);
  }, module.exports, module);
  return module.exports;
}

const { createWaitTool } = load("../electron/main/services/bot-waits-tools.ts", {
  "@minih-agent/shared": { rpcErrorCode: (error) => error?.errorCode },
  "../agent-sidecar": {},
});

/**
 * The catalog module as the runtime loads it: TypeBox schema builders, stubbed
 * because these cases read the names and the text, not the JSON Schema.
 */
const schemaBuilder = (value) => value;
const tools = load("../../../packages/agent-runtime/src/bot-home-tools.ts", {
  "@earendil-works/pi-ai": {
    Type: {
      Object: (properties) => ({ properties }),
      Optional: schemaBuilder,
      String: schemaBuilder,
      Number: schemaBuilder,
      Boolean: schemaBuilder,
      Literal: schemaBuilder,
      Union: schemaBuilder,
      Array: schemaBuilder,
      Unknown: schemaBuilder,
    },
  },
});

function harness() {
  const calls = [];
  const announced = [];
  const logs = [];
  const tool = createWaitTool({
    call: async (method, params) => {
      calls.push({ method, params });
      if (method === "botWaits.create") return { wait: { id: "w-1", status: "armed" } };
      if (method === "botWaits.list") return { waits: [] };
      return { cancelled: true };
    },
    announce: (sessionId) => announced.push(sessionId),
    log: (message, data) => logs.push({ message, data }),
  });
  return { tool, calls, announced, logs };
}

const envelope = (args) => ({
  sessionId: "bot-1",
  turnId: "turn-1",
  args,
  signal: new AbortController().signal,
});

test("create arms one wait with the bot from the transport, never from an argument", async () => {
  const h = harness();
  const result = await h.tool(envelope({
    action: "create",
    title: "PR #336 CI",
    prompt: "green: merge; red: report",
    by: "2026-12-12T15:00:00+08:00",
    item: 3,
    botSessionId: "another-bot",
  }));
  assert.equal(result.ok, true);
  assert.deepEqual(h.calls, [
    {
      method: "botWaits.create",
      params: {
        botSessionId: "bot-1",
        title: "PR #336 CI",
        prompt: "green: merge; red: report",
        by: "2026-12-12T15:00:00+08:00",
        itemNumber: 3,
      },
    },
  ]);
  assert.deepEqual(h.announced, ["bot-1"]);
});

test("an event filter travels as the object the host validates", async () => {
  const h = harness();
  await h.tool(envelope({
    action: "create",
    title: "the task reaches review",
    prompt: "read it and say what is next",
    on: { taskStage: { taskId: "t-1", stages: ["person/accept"] } },
  }));
  assert.deepEqual(h.calls[0].params.on, {
    taskStage: { taskId: "t-1", stages: ["person/accept"] },
  });
  assert.equal("by" in h.calls[0].params, false);
});

test("a wait with neither an event nor a time is refused before the host", async () => {
  const h = harness();
  const result = await h.tool(envelope({ action: "create", title: "vague", prompt: "come back" }));
  assert.equal(result.ok, false);
  assert.equal(result.errorCode, "INVALID_ARGUMENT");
  assert.deepEqual(h.calls, []);
});

test("list and cancel reach the matching RPCs, and list announces nothing", async () => {
  const h = harness();
  await h.tool(envelope({ action: "list" }));
  await h.tool(envelope({ action: "cancel", id: "w-1" }));
  assert.deepEqual(h.calls.map((call) => call.method), ["botWaits.list", "botWaits.cancel"]);
  assert.deepEqual(h.calls[1].params, { botSessionId: "bot-1", id: "w-1" });
  assert.deepEqual(h.announced, ["bot-1"], "only the cancel changed the list");
});

test("a host refusal reaches the model with its own code", async () => {
  const h = harness();
  h.tool = createWaitTool({
    call: async () => {
      throw Object.assign(new Error("LIMIT_EXCEEDED: fifty armed waits"), {
        errorCode: "LIMIT_EXCEEDED",
      });
    },
    announce: () => undefined,
    log: () => undefined,
  });
  const result = await h.tool(envelope({ action: "list" }));
  assert.equal(result.ok, false);
  assert.equal(result.errorCode, "LIMIT_EXCEEDED");
});

test("the catalog offers Wait to a bot's Home Chat, and its ceiling can only narrow it", () => {
  const botCeiling = tools.botHomeToolCeiling(false);
  assert.equal(botCeiling.has("Wait"), true);
  // Not a base tool: a session without a bot home never declares it.
  assert.equal(tools.BOT_HOME_TOOL_NAMES.includes("Wait"), false);
  // A role may narrow the home; it may not add anything the home lacks.
  const narrowed = tools.narrowBotHomeCeiling(new Set(["Read"]), false);
  assert.equal(narrowed.has("Wait"), false);
  assert.equal(narrowed.has("Read"), true);
});

test("Wait declares a schema and a description, so the runtime can offer it", () => {
  assert.equal(typeof tools.botHomeToolSchemas.Wait, "object");
  assert.match(tools.botHomeToolDescriptions.Wait, /Do not sleep or poll/);
  assert.match(tools.botHomeToolDescriptions.Wait, /ISO-8601 time with an offset/);
});
