import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

/*
 * The item ledger's boundaries (ADR bot-home-items-waits §5 and §6).
 *
 * Three surfaces must never reach `botItems.*`, and each of them is a different
 * way a model or a plugin could: the sidecar's host proxy (what a runtime may
 * call directly), a plugin's host API allowlist, and the desktop-operation and
 * MCP catalogs. A method that leaks into any of them is a rule that no longer has
 * a host.
 *
 * The fourth check is the inverse: the `Items` tool is declared for a bot's Home
 * Chat and nowhere else, so a task session or an ordinary conversation cannot
 * write to a ledger it does not own.
 */

const read = (path) => readFileSync(new URL(path, import.meta.url), "utf8");

test("the sidecar's host proxy does not forward botItems.*", () => {
  const source = read("../../../packages/host-runtime/src/agent-sidecar.ts");
  assert.match(source, /HOST_PROXY_ALLOWED/);
  assert.doesNotMatch(
    source,
    /"botItems\./,
    "a botItems method in the host proxy would let a runtime call the ledger directly, past the Items tool",
  );
  // The same file is where `botHome.*` is kept out; one rule, two surfaces.
  assert.doesNotMatch(source, /"botHome\./);
});

test("a plugin's host API allowlist does not include botItems.*", () => {
  const source = read("../electron/main/plugin-runtime.ts");
  assert.match(source, /HOST_API_ALLOWLIST/);
  assert.doesNotMatch(source, /"botItems\./, "a plugin may not read or write a bot's ledger");
  assert.doesNotMatch(source, /"botHome\./);
});

test("the desktop-operation, MCP and RACP catalogs do not name a ledger method", () => {
  // The desktop-operation catalog is the plugin host API's `desktop.invoke`
  // allowlist, which lives beside the API itself; the other two are their own
  // modules. All three are read from the worktree root so a moved file fails here
  // rather than silently checking nothing.
  const files = [
    "../electron/main/plugin-runtime.ts",
    "../electron/main/mcp-control.ts",
    "../../../packages/racp/src/index.ts",
  ];
  for (const file of files) {
    const source = read(file);
    assert.doesNotMatch(
      source,
      /botItems\.(list|get|add|set|comment|answer|link|close|needsYou|workerStarted|mail)/,
      `${file} names a botItems method`,
    );
  }
});

test("the Items tool is declared only for a bot's Home Chat", () => {
  const source = read("../../../packages/agent-runtime/src/bot-home-tools.ts");
  // It joins the home ceiling, which is the set a bot's chat is built from.
  assert.match(source, /ITEMS_TOOL_NAME\s*=\s*"Items"/);
  assert.match(source, /BOT_HOME_TOOL_CEILING: readonly string\[\] = \[[\s\S]*ITEMS_TOOL_NAME/);
  // And it is not part of any other catalog: not a core persona tool, not a task
  // session's extra set, not a scheduled tool.
  const others = [
    "../../../packages/agent-runtime/src/delegate-catalog.ts",
    "../../../packages/agent-runtime/src/session-tools.ts",
  ];
  for (const file of others) {
    assert.doesNotMatch(read(file), /"Items"/, `${file} declares Items`);
  }
});

test("the dispatch ceiling is the host's, and no copy of it survives in Main", () => {
  // The ceiling was computed here from a map nothing filled, and the host then
  // ignored the answer. It now lives in one place — the transaction that creates
  // the task session — so these assertions are about absence: a second copy is
  // what made the first one untrustworthy. The behaviour itself is pinned by
  // crates/host-core/src/rpc/bot_items_dispatch_tests.rs, which reads the task
  // session's own row.
  assert.doesNotMatch(read("../electron/main/services/bot-items-tools.ts"), /workerPermission/);
  assert.doesNotMatch(read("../electron/main/runtime/bot-items-wiring.ts"), /workerPermission/);
  assert.doesNotMatch(read("../electron/main/index.ts"), /pendingItemRoles|botProfiles/);
});
