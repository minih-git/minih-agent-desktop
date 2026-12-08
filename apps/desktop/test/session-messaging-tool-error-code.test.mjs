import assert from "node:assert/strict";
import { register } from "node:module";
import test from "node:test";

/*
 * What a refused local tool call reports to the model.
 *
 * What is being pinned: a failure that crossed a Host boundary carries its
 * declared code on `errorCode` / `data.errorCode` and a JSON-RPC slot on the
 * numeric `code`. Reading `errorCode ?? code` without checking the type made a
 * routine Host refusal reach the model as `-32000`, and the model then had
 * nothing to branch on. The declared code whoever wrote it wins; a failure with
 * no declared code still answers the documented `FAILED`.
 */

register(new URL("./helpers/ts-import-hooks.mjs", import.meta.url));

const { createSessionListTool } = await import(
  "../electron/main/services/session-messaging-tools.ts"
);

function listResult(rejection) {
  const tool = createSessionListTool({
    invokeBuiltin: async () => {
      throw rejection;
    },
  });
  return tool({ sessionId: "sender", turnId: "turn", args: {} });
}

test("a Host refusal reports its declared code, not the numeric slot", async () => {
  const result = await listResult(
    Object.assign(new Error("host is booting"), { code: -32000, errorCode: "HOST_UNAVAILABLE" }),
  );
  assert.equal(result.ok, false);
  assert.equal(result.errorCode, "HOST_UNAVAILABLE");
  assert.equal(result.content, "HOST_UNAVAILABLE: host is booting");
});

test("a slot-only failure reports FAILED, never the slot", async () => {
  const result = await listResult(Object.assign(new Error("failed"), { code: -32000 }));
  assert.equal(result.errorCode, "FAILED");
  assert.equal(result.content, "FAILED: failed");
});

test("a refusal nested under data reports the nested code", async () => {
  const result = await listResult(
    Object.assign(new Error("refused"), { code: -32000, data: { errorCode: "AGENT_BUSY" } }),
  );
  assert.equal(result.errorCode, "AGENT_BUSY");
});

test("an undeclared failure reports FAILED", async () => {
  const result = await listResult(new Error("unavailable"));
  assert.equal(result.errorCode, "FAILED");
});
