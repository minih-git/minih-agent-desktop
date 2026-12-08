import assert from "node:assert/strict";
import { register } from "node:module";
import test from "node:test";

/*
 * The task-change announcer reads the open tasks back after a delivery changes
 * and compares them with the last announced stage.
 *
 * What is being pinned: a Host that is booting or restarting refuses with
 * `HOST_UNAVAILABLE` on `errorCode` (the AppError shape), and that refusal is
 * transient — the next state change reconciles. Reading only a string `code`
 * made every routine teardown log "Task stages could not be read back", which
 * is the noise that hid a real stuck sidebar.
 */

register(new URL("./helpers/ts-import-hooks.mjs", import.meta.url));

const { createTaskChangeAnnouncer } = await import("../electron/main/services/task-changes.ts");

function announcer(rejection) {
  const logs = [];
  const sent = [];
  const change = createTaskChangeAnnouncer({
    sendToRenderer: (channel, payload) => sent.push({ channel, payload }),
    getHost: () => ({
      call: async () => {
        throw rejection;
      },
    }),
    log: (message, data) => logs.push({ message, data }),
  });
  return { change, logs, sent };
}

const coded = (code) => Object.assign(new Error("host is booting"), { errorCode: code });
const codedOnCode = (code) => Object.assign(new Error("host is booting"), { code });

test("a transient host refusal on errorCode is not logged", async () => {
  const { change, logs } = announcer(coded("HOST_UNAVAILABLE"));
  await change.reconcileStages();
  assert.deepEqual(logs, [], "HOST_UNAVAILABLE is the transient set; it must stay silent");
});

test("a transient host refusal on a string code is not logged", async () => {
  const { change, logs } = announcer(codedOnCode("HOST_UNAVAILABLE"));
  await change.reconcileStages();
  assert.deepEqual(logs, [], "the renderer-shaped code is the same transient failure");
});

test("a transient host refusal nested under data is not logged", async () => {
  const refusal = Object.assign(new Error("host is booting"), {
    data: { errorCode: "HOST_UNAVAILABLE" },
  });
  const { change, logs } = announcer(refusal);
  await change.reconcileStages();
  assert.deepEqual(logs, [], "the Host boundary nests its declared code under data");
});

test("any other refusal is logged with its code", async () => {
  const { change, logs } = announcer(coded("INVALID_PARAMS"));
  await change.reconcileStages();
  assert.equal(logs.length, 1);
  assert.equal(logs[0].message, "Task stages could not be read back after a delivery changed");
  assert.equal(logs[0].data.code, "INVALID_PARAMS");
  assert.equal(logs[0].data.error, "host is booting");
});

test("a refusal without any code is still logged", async () => {
  const { change, logs } = announcer(new Error("socket closed"));
  await change.reconcileStages();
  assert.equal(logs.length, 1);
  assert.equal(logs[0].data.code, undefined);
});
