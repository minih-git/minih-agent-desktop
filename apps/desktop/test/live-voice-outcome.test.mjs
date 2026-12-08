import assert from "node:assert/strict";
import { register } from "node:module";
import test from "node:test";

/*
 * How a failed live-voice step is classified.
 *
 * Two boundaries read a failure here, and both used to read only `errorCode`:
 *  - the desktop controller adds the `DOMException` microphone names;
 *  - the main-process service keeps its own allow-list of live codes.
 *
 * What is being pinned: reading only `errorCode` missed `data.errorCode`, which
 * is where a failure that crossed the Host boundary nests its code. Both
 * boundaries now see it.
 */

register(new URL("./helpers/ts-import-hooks.mjs", import.meta.url));

const { liveErrorOutcome } = await import(
  "../electron/main/live-voice/call-service-internals.ts"
);

test("the service keeps a live code it declared on errorCode", () => {
  assert.deepEqual(liveErrorOutcome({ errorCode: "LIVE_PROTOCOL_ERROR" }), {
    code: "LIVE_PROTOCOL_ERROR",
    retriable: false,
  });
});

test("the service now sees a code nested under data", () => {
  assert.equal(liveErrorOutcome({ data: { errorCode: "LIVE_STALE_CALL" } }).code, "LIVE_STALE_CALL");
});

test("the service drops a code outside its own allow-list", () => {
  assert.deepEqual(liveErrorOutcome({ errorCode: "HOST_UNAVAILABLE" }), {
    code: "LIVE_NETWORK_ERROR",
    retriable: true,
  });
  assert.equal(liveErrorOutcome({ data: { errorCode: "INVALID_PARAMS" } }).code, "LIVE_NETWORK_ERROR");
});

test("an explicit retriable flag wins over the default per code", () => {
  assert.equal(liveErrorOutcome({ errorCode: "LIVE_TIMEOUT", retriable: false }).retriable, false);
  assert.equal(liveErrorOutcome({ errorCode: "LIVE_DISABLED", retriable: true }).retriable, true);
});
