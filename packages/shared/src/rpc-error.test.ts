import { expect, it } from "vitest";
import { errorCodeOf, rpcErrorCode, rpcErrorFromWire, rpcErrorToWire } from "./rpc-error.js";

it("retains stable codes and existing metadata without copying private properties", () => {
  const wire = rpcErrorToWire(Object.assign(new Error("Denied"), {
    code: -32602, errorCode: "PERMISSION_DENIED", data: { retryable: false },
    apiKey: "private-test-key",
  }));
  expect(wire).toEqual({ code: -32602, message: "Denied", data: { retryable: false, errorCode: "PERMISSION_DENIED" } });
  expect(JSON.stringify(wire)).not.toContain("private-test-key");
  expect(rpcErrorFromWire(wire)).toMatchObject({ code: -32602, errorCode: "PERMISSION_DENIED", data: wire.data });
});

it("keeps an existing nested code authoritative and preserves legacy data", () => {
  const existing = { errorCode: "HOST_OVERLOADED", retryAfterMs: 100 };
  expect(rpcErrorToWire(Object.assign(new Error("busy"), { errorCode: "GENERIC", data: existing })).data).toEqual(existing);
  for (const data of [null, "legacy", [1, 2]]) {
    const wire = rpcErrorToWire(Object.assign(new Error("failed"), { data, errorCode: "IMAGE_FAILED" }));
    expect(wire.data).toEqual(data);
    expect(rpcErrorFromWire(wire).errorCode).toBe("IMAGE_FAILED");
  }
  expect(rpcErrorToWire(new Error("ordinary"))).toEqual({ code: -32000, message: "ordinary", data: undefined });
});

/**
 * The precedence table both readers are defined by. A failure can carry a
 * nested declared code, a flat one, a renderer string `code` and a numeric
 * slot at once; the order below is what every boundary in the app reads.
 */
const PRECEDENCE = [
  {
    label: "nested data.errorCode wins over the flat one",
    error: { data: { errorCode: "CONFLICT" }, errorCode: "NOT_FOUND" },
    rpc: "CONFLICT",
    any: "CONFLICT",
  },
  {
    label: "flat errorCode is read when there is no nested one",
    error: { errorCode: "HOST_UNAVAILABLE" },
    rpc: "HOST_UNAVAILABLE",
    any: "HOST_UNAVAILABLE",
  },
  {
    label: "nested wins over a renderer string code",
    error: { data: { errorCode: "CONFLICT" }, code: "AGENT_BUSY" },
    rpc: "CONFLICT",
    any: "CONFLICT",
  },
  {
    label: "a renderer string code is a code",
    error: { message: "moved", code: "MEMORY_REVISION_CONFLICT" },
    rpc: undefined,
    any: "MEMORY_REVISION_CONFLICT",
  },
  {
    label: "a numeric slot is never a code",
    error: Object.assign(new Error("failed"), { code: -32000 }),
    rpc: undefined,
    any: undefined,
  },
  {
    label: "an errno is a string but not a declared code",
    error: Object.assign(new Error("missing"), { code: "ENOENT" }),
    rpc: undefined,
    any: "ENOENT",
  },
  {
    label: "a flat code wins over a numeric slot",
    error: { code: -32000, errorCode: "IMAGE_FAILED" },
    rpc: "IMAGE_FAILED",
    any: "IMAGE_FAILED",
  },
  {
    label: "an empty string is not a code",
    error: { data: { errorCode: "" }, errorCode: "", code: "" },
    rpc: undefined,
    any: undefined,
  },
  {
    label: "an empty nested code does not shadow a real flat one",
    error: { data: { errorCode: "" }, errorCode: "HOST_UNAVAILABLE" },
    rpc: "HOST_UNAVAILABLE",
    any: "HOST_UNAVAILABLE",
  },
  {
    label: "an empty nested code falls through to a string code",
    error: { data: { errorCode: "" }, code: "CONFLICT" },
    rpc: undefined,
    any: "CONFLICT",
  },
  {
    label: "a non-string declared code is ignored",
    error: { data: { errorCode: 500 }, errorCode: 42, code: "INVALID_PARAMS" },
    rpc: undefined,
    any: "INVALID_PARAMS",
  },
  {
    label: "scalar and array payloads carry no code",
    error: "boom",
    rpc: undefined,
    any: undefined,
  },
  {
    label: "null and undefined carry no code",
    error: null,
    rpc: undefined,
    any: undefined,
  },
];

for (const row of PRECEDENCE) {
  it(`rpcErrorCode: ${row.label}`, () => {
    expect(rpcErrorCode(row.error)).toBe(row.rpc);
  });
  it(`errorCodeOf: ${row.label}`, () => {
    expect(errorCodeOf(row.error)).toBe(row.any);
  });
}

/*
 * The one shape where tightening `rpcErrorCode` to ignore an empty string changes
 * the wire: a blank nested code next to a non-empty flat one. The old reader
 * stopped at the blank nested value and wrote `""`; the new one carries the flat
 * code. No producer in this repository emits a blank `errorCode`, so no real
 * message changes — but the edge case is pinned so the change stays deliberate.
 */
it("a blank nested code no longer erases the flat code on the way out", () => {
  const input = Object.assign(new Error("m"), { data: { errorCode: "" }, errorCode: "X" });
  expect(rpcErrorToWire(input)).toEqual({ code: -32000, message: "m", data: { errorCode: "X" } });
});

it("the same shape rebuilds with the flat code, not a blank one", () => {
  const rebuilt = rpcErrorFromWire({ code: -32000, message: "m", data: { errorCode: "" }, errorCode: "X" });
  expect(rebuilt).toMatchObject({ code: -32000, errorCode: "X" });
  // The data the peer sent is copied as-is; only the code is re-derived.
  expect(rebuilt.data).toEqual({ errorCode: "" });
});

it("every other wire shape is unchanged by that tightening", () => {
  // A blank flat code with no nested one, a blank nested code alone, a normal
  // host error, a flat-only code, and scalar data: all identical to before.
  expect(rpcErrorToWire({ data: { errorCode: "" } }))
    .toEqual({ code: -32000, message: "[object Object]", data: { errorCode: "" } });
  expect(rpcErrorToWire({ errorCode: "" }))
    .toEqual({ code: -32000, message: "[object Object]", data: undefined });
  expect(rpcErrorToWire(Object.assign(new Error("host"), { errorCode: "HOST_UNAVAILABLE" })))
    .toEqual({ code: -32000, message: "host", data: { errorCode: "HOST_UNAVAILABLE" } });
  expect(rpcErrorToWire(Object.assign(new Error("legacy"), { data: "payload", errorCode: "IMAGE_FAILED" })))
    .toEqual({ code: -32000, message: "legacy", data: "payload", errorCode: "IMAGE_FAILED" });
});

it("errorCodeOf never returns an empty string even when a declared code is empty", () => {
  for (const error of [{ data: { errorCode: "" }, code: "CONFLICT" }, { errorCode: "", code: -32000 }]) {
    const code = errorCodeOf(error);
    expect(code === undefined || code.length > 0).toBe(true);
  }
});
