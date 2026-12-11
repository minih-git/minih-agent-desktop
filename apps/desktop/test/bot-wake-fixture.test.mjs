import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import test from "node:test";
import ts from "typescript";

/*
 * The bytes Main sends a bot it wakes up, pinned (brief slice 3 §7).
 *
 * A bot's wake-up is one message built from two ledgers: the item lines the host
 * owes it and the waits that fired. The host records its half of
 * `crates/host-core/fixtures/bot-wake.fixture.json` from its own write paths; the
 * sentence a model reads is composed by `composeWake`, and that is the half this
 * file owns. Recording it anywhere else — a Rust copy of the template, a string
 * typed into a test — would be a second implementation of the one thing the
 * fixture exists to pin, and the two would drift the first time a template
 * changed.
 *
 * So the recording and the check are the same call: `composeWake` over the
 * fixture's own rows, compared with what the fixture says it sent, byte for byte.
 * A mismatch is a template that changed without its fixture, and the failure
 * says how to re-record both halves.
 */

function load(relative) {
  const file = new URL(relative, import.meta.url);
  const { outputText } = ts.transpileModule(readFileSync(file, "utf8"), {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS },
    fileName: file.pathname,
  });
  const module = { exports: {} };
  new Function("require", "exports", "module", outputText)((id) => {
    assert.fail(`unexpected value import: ${id}`);
  }, module.exports, module);
  return module.exports;
}

const { composeWake } = load("../electron/main/runtime/bot-wake.ts");

const FIXTURE = new URL("../../../crates/host-core/fixtures/bot-wake.fixture.json", import.meta.url);
const RERECORD = [
  "the wake-up template and its fixture disagree.",
  "Re-record both halves, in this order:",
  "  1. cargo +1.95.0 test -p host-core bot_wake_fixture_is_recorded_from_the_real_write_paths -- --ignored",
  "  2. RECORD_BOT_WAKE=1 node --test apps/desktop/test/bot-wake-fixture.test.mjs",
].join("\n");

const fixture = JSON.parse(readFileSync(FIXTURE, "utf8"));

test("the wake-up Main sends is the recorded fixture, verbatim", () => {
  // A fixture whose host half was wiped would compose nothing and pass a
  // comparison against an equally empty record, so the rows are checked first.
  assert.equal(fixture.items?.botSessionId, fixture.botSessionId, RERECORD);
  assert.ok(fixture.items?.lines?.length, `the fixture has no item lines.\n${RERECORD}`);
  assert.equal(fixture.waits?.botSessionId, fixture.botSessionId, RERECORD);
  assert.equal(fixture.waits?.waits?.length, 1, `the fixture has no fired wait.\n${RERECORD}`);

  const message = composeWake(fixture.botSessionId, [fixture.items], [fixture.waits]);
  assert.ok(message, `the fixture's own rows produced no wake-up.\n${RERECORD}`);

  if (process.env.RECORD_BOT_WAKE === "1") {
    fixture.message = {
      idempotencyKey: message.idempotencyKey,
      text: message.text,
      data: message.data,
    };
    writeFileSync(FIXTURE, `${JSON.stringify(fixture, null, 2)}\n`);
    return;
  }

  const recorded = fixture.message;
  assert.ok(recorded, `the fixture has no recorded message.\n${RERECORD}`);
  assert.equal(message.idempotencyKey, recorded.idempotencyKey, RERECORD);
  assert.equal(message.text, recorded.text, RERECORD);
  assert.deepEqual(message.data, recorded.data, RERECORD);
});