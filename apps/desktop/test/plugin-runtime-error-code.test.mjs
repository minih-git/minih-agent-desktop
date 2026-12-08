import assert from "node:assert/strict";
import { register } from "node:module";
import test from "node:test";

/*
 * The code a plugin reads when a host API call fails.
 *
 * This is a characterization test, not a design test. The output of
 * `pluginCallErrorCode` is part of the Plugin SDK's observable contract, so it
 * is frozen by decision 2026-12-08 (docs/adr/0343): the declared string code
 * wins, a string `code` is next, and a numeric JSON-RPC slot is still passed
 * through as text because a plugin may already branch on it. Changing any row
 * below is a Plugin SDK contract change and needs its own decision.
 */

register(new URL("./helpers/ts-import-hooks.mjs", import.meta.url));

const { pluginCallErrorCode } = await import("../electron/main/plugin-runtime.ts");

const CASES = [
  ["a nested declared code wins", { data: { errorCode: "CONFLICT" }, errorCode: "NOT_FOUND", code: "AGENT_BUSY" }, "CONFLICT"],
  ["a flat declared code is next", { errorCode: "AGENT_BUSY", code: "PLUGIN_UNLOADED" }, "AGENT_BUSY"],
  ["a string code is next", { code: "PLUGIN_UNLOADED" }, "PLUGIN_UNLOADED"],
  ["a numeric slot is stringified", { code: -32000 }, "-32000"],
  ["an empty declared code falls through", { data: { errorCode: "" }, errorCode: "", code: "INVALID_PARAMS" }, "INVALID_PARAMS"],
  ["nothing coded answers PLUGIN_API_FAILED", new Error("boom"), "PLUGIN_API_FAILED"],
  ["null answers PLUGIN_API_FAILED", null, "PLUGIN_API_FAILED"],
];

for (const [label, error, expected] of CASES) {
  test(`pluginCallErrorCode: ${label}`, () => {
    assert.equal(pluginCallErrorCode(error), expected);
  });
}
