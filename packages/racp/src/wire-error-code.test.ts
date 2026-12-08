import { expect, it } from "vitest";
import { RacpError } from "@minih-agent/agent-host";
import { rpcErrorFromWire, rpcErrorToWire } from "@minih-agent/shared";
import { errorObjectFrom } from "./jsonrpc.js";

/*
 * The RACP wire code is frozen (ADR 0343, and AGENTS § 4's frozen list). This
 * suite pins the code a peer actually receives for every shape a real producer
 * emits, including the shapes the canonical reader would have changed:
 *
 *   - a Host boundary failure nests its declared code under `data.errorCode`
 *     and mirrors it onto `errorCode`; the wire takes the flat one.
 *   - a plain `Error` with a string `code` keeps that code.
 *   - a Node errno (`ENOENT`) is a string `code`, so it is the code — as before.
 *   - an empty declared code is still a code; the old reader did not skip it.
 */

const wire = (error) => errorObjectFrom(error, "trace-1");
const wireCode = (error) => wire(error).data.code;

it("a Host-hosted failure keeps its flat declared code", () => {
  // `HostProcess.unavailableError` / the RACP client mirror the code onto
  // both fields; the nested one must not win on the wire.
  const error = Object.assign(new Error("host is booting"), {
    errorCode: "HOST_UNAVAILABLE",
    data: { errorCode: "SOMETHING_ELSE" },
  });
  expect(wireCode(error)).toBe("HOST_UNAVAILABLE");
});

it("a wire error rebuilt with rpcErrorFromWire keeps its code", () => {
  const rebuilt = rpcErrorFromWire(rpcErrorToWire(
    Object.assign(new Error("refused"), { code: -32000, errorCode: "PERMISSION_DENIED" }),
  ));
  expect(wireCode(rebuilt)).toBe("PERMISSION_DENIED");
});

it("a plain Error carrying a string code keeps it", () => {
  expect(wireCode(Object.assign(new Error("busy"), { code: "AGENT_BUSY" }))).toBe("AGENT_BUSY");
});

it("a Node errno is a string code and stays the wire code", () => {
  expect(wireCode(Object.assign(new Error("missing"), { code: "ENOENT" }))).toBe("ENOENT");
});

it("an empty declared code is still the code", () => {
  expect(wireCode({ errorCode: "", code: "INVALID_PARAMS" })).toBe("");
});

it("a numeric slot is not a wire code", () => {
  expect(wireCode(Object.assign(new Error("failed"), { code: -32000 }))).toBe("INTERNAL");
});

it("a RacpError keeps its own code and remote error", () => {
  const failure = wire(new RacpError("NOT_FOUND", "gone", { retriable: false }));
  expect(failure.data.code).toBe("NOT_FOUND");
  expect(failure.data.retriable).toBe(false);
  expect(failure.data.traceId).toBe("trace-1");
});
