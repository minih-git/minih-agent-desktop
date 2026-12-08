import assert from "node:assert/strict";
import { register } from "node:module";
import test from "node:test";

/*
 * The code a plugin reads when a host API call fails.
 *
 * Characterization test, derived from the pre-canonical implementation (verified
 * against `origin/main:apps/desktop/electron/main/plugin-runtime.ts`). The value
 * crosses the plugin boundary, so the Plugin SDK contract is backward
 * compatible by default: a numeric JSON-RPC slot stays a number, an empty
 * declared code stays the empty string, and the raw value is never typed or
 * normalized on the way out. That is decision 2026-12-08, ADR 0343 item P3.
 *
 * The proof is the comparison below: `legacyPluginCallErrorCode` is the
 * origin/main body, verbatim, and every case asserts both agree exactly
 * (`Object.is`, so `-32000` and `"-32000"` are different answers).
 */

register(new URL("./helpers/ts-import-hooks.mjs", import.meta.url));

const { pluginCallErrorCode } = await import("../electron/main/plugin-runtime.ts");

/** `origin/main` at 597510f6f, verbatim. Do not "fix" this: it is the baseline. */
function legacyPluginCallErrorCode(error) {
  const candidate = error;
  return (
    candidate?.data?.errorCode ??
    candidate?.errorCode ??
    candidate?.code ??
    "PLUGIN_API_FAILED"
  );
}

const CASES = [
  ["a nested declared code wins", { data: { errorCode: "CONFLICT" }, errorCode: "NOT_FOUND", code: "AGENT_BUSY" }],
  ["a flat declared code is next", { errorCode: "AGENT_BUSY", code: "PLUGIN_UNLOADED" }],
  ["a string code is next", { code: "PLUGIN_UNLOADED" }],
  ["a numeric slot stays a number", { code: -32000 }],
  ["the JSON-RPC application slot", { code: -32603 }],
  ["an empty nested code is returned as-is", { data: { errorCode: "" }, errorCode: "NOT_FOUND", code: "INVALID_PARAMS" }],
  ["an empty code with nothing else", { code: "" }],
  ["an empty string code", ""],
  ["nothing coded answers PLUGIN_API_FAILED", new Error("boom")],
  ["null answers PLUGIN_API_FAILED", null],
  ["undefined answers PLUGIN_API_FAILED", undefined],
  ["a plain scalar carries no code", "boom"],
];

for (const [label, error] of CASES) {
  test(`pluginCallErrorCode: ${label}`, () => {
    const actual = pluginCallErrorCode(error);
    const legacy = legacyPluginCallErrorCode(error);
    assert.ok(
      Object.is(actual, legacy),
      `output changed: plugin now sees ${JSON.stringify(actual)} (${typeof actual}), baseline was ${JSON.stringify(legacy)} (${typeof legacy})`,
    );
  });
}

test("the numeric slot is not stringified", () => {
  const code = pluginCallErrorCode({ code: -32000 });
  assert.equal(typeof code, "number");
  assert.equal(code, -32000);
});

test("an empty declared code wins over a real one, exactly as before", () => {
  const code = pluginCallErrorCode({ data: { errorCode: "" }, errorCode: "", code: "INVALID_PARAMS" });
  assert.equal(code, "");
});
