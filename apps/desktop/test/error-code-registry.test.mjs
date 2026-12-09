import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { ErrorCodes } from "@minih-agent/shared";

/**
 * Keeps the three places an error code lives from drifting apart:
 * `ErrorCodes` (source of truth), the 08-error-codes spec, and the codes
 * host-core actually emits. A new code must land in all three at once.
 */

const root = join(dirname(fileURLToPath(import.meta.url)), "../../..");
const read = (relative) => readFileSync(join(root, relative), "utf8");

const errorCodesDoc = read("docs/spec/03-runtime/08-error-codes.md");
const documented = new Set(
  [...errorCodesDoc.matchAll(/`([A-Z][A-Z0-9_]{3,})`/g)].map((m) => m[1]),
);

/** Codes host-core emits as `errorCode` on JSON-RPC errors and tool results. */
function hostEmittedCodes() {
  const codes = new Set();
  const rpc = read("crates/host-core/src/rpc/mod.rs");
  // The dispatcher names a code either literally or through the canonical
  // constructor, which fixes the string; both forms are read here so the
  // one-table refactor cannot quietly shrink what this test covers.
  for (const m of rpc.matchAll(/host_error(?:_with_data)?\(\s*"([A-Z][A-Z0-9_]+)"/g)) {
    codes.add(m[1]);
  }
  const constructors = {
    invalid_params: "INVALID_PARAMS",
    invalid_argument: "INVALID_ARGUMENT",
    not_found: "NOT_FOUND",
    session_not_found: "SESSION_NOT_FOUND",
    conflict: "CONFLICT",
    internal: "INTERNAL",
    unauthorized: "UNAUTHORIZED",
    unsupported: "UNSUPPORTED",
  };
  for (const [constructor, code] of Object.entries(constructors)) {
    if (new RegExp(`\\b${constructor}\\(`).test(rpc)) codes.add(code);
  }
  for (const m of rpc.matchAll(/plan_rpc_err\("([A-Z][A-Z0-9_]+)/g)) codes.add(m[1]);
  const tools = read("crates/host-core/src/tools/mod.rs");
  for (const m of tools.matchAll(/\(\s*"([A-Z][A-Z0-9_]+)"\.into\(\)\s*,/g)) codes.add(m[1]);
  for (const m of tools.matchAll(/ToolError::new\(\s*"([A-Z][A-Z0-9_]+)"/g)) codes.add(m[1]);
  const ignore = read("crates/host-core/src/tools/ignore_rules.rs");
  for (const m of ignore.matchAll(/DENIED_CODE: &str = "([A-Z][A-Z0-9_]+)"/g)) codes.add(m[1]);
  return codes;
}

test("every registered error code is documented in 08-error-codes.md", () => {
  const missing = Object.keys(ErrorCodes).filter((code) => !documented.has(code));
  assert.deepEqual(missing, []);
});

test("every code host-core emits is registered in ErrorCodes", () => {
  const registry = new Set(Object.values(ErrorCodes));
  const missing = [...hostEmittedCodes()].filter((code) => !registry.has(code)).sort();
  assert.deepEqual(missing, []);
});
