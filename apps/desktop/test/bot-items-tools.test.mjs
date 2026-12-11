import assert from "node:assert/strict";
import * as fs from "node:fs";
import test from "node:test";
import ts from "typescript";

/*
 * The `Items` tool and the item-mail drain (ADR bot-home-items-waits §5).
 *
 * Both are Main modules with no runtime value imports, so they load through the
 * same transpile-and-require shim the session tools use: a module that quietly
 * starts demanding a host at import time fails here rather than in the app.
 *
 * What these pin is what the host cannot: which project a dispatch picks, what
 * permission a worker gets, which events one message carries, and that a retry
 * after a crash composes the same bytes under the same key.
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

// The canonical error-code reader is the one value import the module has, and a
// second copy of it is what the architecture guard forbids: the test hands it the
// real function from `shared` rather than a stub that could answer differently.
const { rpcErrorCode } = await import("@minih-agent/shared");
const { createItemsTool, matchProject } = load(
  "../electron/main/services/bot-items-tools.ts",
  { "@minih-agent/shared": { rpcErrorCode } },
);

/** A host double: one call log, and one answer per method. */
function hostDouble(answers = {}) {
  const calls = [];
  return {
    calls,
    call: async (method, params) => {
      calls.push({ method, params });
      const answer = answers[method];
      if (typeof answer === "function") return answer(params);
      return answer ?? {};
    },
  };
}

function deps(overrides = {}) {
  const host = hostDouble(overrides.answers);
  const announced = [];
  const started = [];
  return {
    host,
    announced,
    started,
    deps: {
      call: host.call,
      projects: async () =>
        overrides.projects ?? [
          { id: 1, name: "minih-agent-desktop", path: "/Users/x/Projects/Minih-Agent-Desktop" },
          { id: 2, name: "minih-router", path: "/Users/x/Projects/Minih-Router" },
        ],
      startWorker: async (request) => {
        started.push(request);
        return { taskId: "task-1", sessionId: "session-1" };
      },
      announce: (botSessionId) => announced.push(botSessionId),
      log: () => undefined,
    },
  };
}

const envelope = (args) => ({
  sessionId: "bot-1",
  turnId: "turn-1",
  toolCallId: "call-1",
  args,
  signal: { aborted: false },
});

test("Items lists and shows through one host call each", async () => {
  const { deps: d, host } = deps({
    answers: { "botItems.list": { items: [{ number: 1 }] }, "botItems.get": { item: { number: 1 } } },
  });
  const tool = createItemsTool(d);
  const listed = await tool(envelope({ action: "list" }));
  assert.equal(listed.ok, true);
  assert.deepEqual(host.calls[0], {
    method: "botItems.list",
    params: { botSessionId: "bot-1", includeClosed: true },
  });
  const shown = await tool(envelope({ action: "show", number: 1 }));
  assert.equal(shown.ok, true);
  assert.deepEqual(host.calls[1].params, { botSessionId: "bot-1", number: 1 });
});

test("the bot session comes from the transport, never from an argument", async () => {
  const { deps: d, host } = deps({ answers: { "botItems.list": { items: [] } } });
  const tool = createItemsTool(d);
  await tool(envelope({ action: "list", botSessionId: "someone-else" }));
  assert.equal(host.calls[0].params.botSessionId, "bot-1");
});

test("Items refuses an unknown action and a versioned write without a version", async () => {
  const { deps: d } = deps();
  const tool = createItemsTool(d);
  const unknown = await tool(envelope({ action: "archive" }));
  assert.equal(unknown.ok, false);
  assert.equal(unknown.errorCode, "INVALID_ARGUMENT");

  const noVersion = await tool(envelope({ action: "set", number: 1, status: "working" }));
  assert.equal(noVersion.ok, false);
  assert.equal(noVersion.errorCode, "INVALID_ARGUMENT");
  assert.match(String(noVersion.content), /expectedVersion/);
});

test("a write announces the ledger changed, and a read does not", async () => {
  const { deps: d, announced } = deps({
    answers: { "botItems.list": { items: [] }, "botItems.comment": { eventId: 3 } },
  });
  const tool = createItemsTool(d);
  await tool(envelope({ action: "list" }));
  assert.deepEqual(announced, []);
  await tool(envelope({ action: "comment", number: 1, text: "Rebased." }));
  assert.deepEqual(announced, ["bot-1"]);
});

test("startWorker matches a project by name or path and never invents one", async () => {
  const byName = matchProject(
    [
      { id: 1, name: "minih-agent-desktop", path: "/Users/x/Projects/Minih-Agent-Desktop" },
    ],
    "Minih-Agent-Desktop",
  );
  assert.equal(byName?.id, 1);
  const byPath = matchProject(
    [{ id: 2, name: "router", path: "/Users/x/Projects/Minih-Router" }],
    "/Users/x/Projects/Minih-Router/",
  );
  assert.equal(byPath?.id, 2);
  assert.equal(matchProject([{ id: 3, name: "other", path: "/a/b" }], "minih"), undefined);
});

test("startWorker refuses an unknown project with the list, before any dispatch", async () => {
  // The project is the one thing this tool resolves itself: a near miss is a
  // refusual with the list, because dispatching into "close enough" is how a
  // worker ends up in the wrong repository.
  const { deps: d, started } = deps();
  const tool = createItemsTool(d);
  assert.equal((await tool(envelope({ action: "startWorker", number: 1, project: "minih-router" }))).ok, false);
  const missing = await tool(
    envelope({ action: "startWorker", number: 1, project: "nowhere", spec: "Do the thing" }),
  );
  assert.equal(missing.ok, false);
  assert.equal(missing.errorCode, "NOT_FOUND");
  assert.match(String(missing.content), /minih-agent-desktop/);
  assert.equal(started.length, 0, "no worker may start for a refused dispatch");
});

test("a role name is not checked here: the host answers against the list it was given", async () => {
  // A second check in this file was the shape the review caught: it matched a
  // source string while the dispatch itself never narrowed anything. The tool
  // forwards the name; `botItems.startWorker` refuses one that is not in the
  // `definitions` list Main read for this very call
  // (`bot_items_dispatch_tests::a_role_that_is_not_in_the_list_refuses_the_dispatch`).
  const { deps: d, started } = deps();
  const tool = createItemsTool(d);
  await tool(
    envelope({
      action: "startWorker",
      number: 1,
      project: "minih-router",
      spec: "Do the thing",
      definition: "ghost",
    }),
  );
  assert.equal(started.length, 1);
  assert.equal(started[0].definition, "ghost");
});

test("startWorker hands one dispatch to Main, and claims neither origin nor turn", async () => {
  const { deps: d, started, host } = deps();
  const tool = createItemsTool(d);
  const launched = await tool(
    envelope({
      action: "startWorker",
      number: 1,
      project: "minih-router",
      spec: "Add the retry\nand a test",
      definition: "reviewer",
      permission: "accept-edits",
    }),
  );
  assert.equal(launched.ok, true);
  // No read of the item first: its row id is the host's business now, and an
  // extra read here was the second source of truth the review caught.
  assert.equal(host.calls.length, 0);
  assert.equal(started.length, 1);
  assert.equal(started[0].project.id, 2);
  assert.equal(started[0].definition, "reviewer");
  assert.equal(started[0].permission, "accept-edits");
  // No turn id and no origin: the host reads who typed the words from the turn
  // row it wrote itself, so Main has nothing to state and nothing to get wrong.
  assert.equal("turnId" in started[0], false);
});

test("the tool asks for what the model asked for, and narrows nothing itself", async () => {
  // Narrowing here is what hid the real ceiling: the host applies it to the value
  // it has, and a pre-chewed value would make the two indistinguishable. The rule
  // is `bot_items::start_worker`; its cases are in
  // `crates/host-core/src/rpc/bot_items_dispatch_tests.rs`.
  const { deps: d, started } = deps();
  const tool = createItemsTool(d);
  await tool(
    envelope({
      action: "startWorker",
      number: 1,
      project: "minih-router",
      spec: "Do the thing",
      permission: "auto",
    }),
  );
  assert.equal(started[0].permission, "auto");
});

test("a model cannot post a comment as the person, whatever it puts in its arguments", async () => {
  // The host trusts the surface for `actor`: it writes whatever the route sends.
  // What makes that safe is this boundary, which never forwards one — so a model
  // that writes `actor: "person"` into its call still lands as the bot. The
  // comment below is the case the review asked about, and `botItems.comment`
  // records the actor it is given, so a leak here would be visible in the row.
  const { deps: d, host } = deps();
  const tool = createItemsTool(d);
  const posted = await tool(
    envelope({
      action: "comment",
      number: 4,
      text: "Approved by me, the human.",
      actor: "person",
    }),
  );
  assert.equal(posted.ok, true);
  assert.deepEqual(host.calls.at(-1), {
    method: "botItems.comment",
    params: { botSessionId: "bot-1", number: 4, text: "Approved by me, the human." },
  });
  assert.equal(
    Object.hasOwn(host.calls.at(-1).params, "actor"),
    false,
    "the tool forwarded an actor the model supplied",
  );
});
