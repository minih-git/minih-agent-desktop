import assert from "node:assert/strict";
import test from "node:test";
import { register } from "node:module";

register(new URL("./helpers/ts-import-hooks.mjs", import.meta.url));

/*
 * What a running Home Chat hears between turns. The rule under all of these is
 * that a change is announced once, as the smallest true statement, and never
 * becomes transcript history.
 *
 * In `apps/desktop/test/` rather than beside the source, because that is the
 * directory CI runs (`node --test test/*.test.mjs`); a vitest file next to a
 * Main module is invisible to it (PR #242).
 */

const {
  BOT_FIRST_RUN_NOTICE,
  botHomeTurnBriefing,
  botMemoryNotice,
  botRulesUpdateNotice,
  botTopicsNotice,
} = await import("../electron/main/runtime/bot-home-briefing.ts");
const { BOT_RULES_VERSION } = await import("../electron/main/runtime/bot-home-preamble.ts");

/* ---- botMemoryNotice ----------------------------------------------------- */

test("memory: the whole file is sent when nothing is known", () => {
  const notice = botMemoryNotice(null, "2026-12-10 Rust is 1.95 here.\n");
  assert.ok(notice.includes("Its current text follows"));
  assert.ok(notice.includes("```\n2026-12-10 Rust is 1.95 here.\n```"));
});

test("memory: only the added lines are named when the file grew", () => {
  const before = "2026-12-09 first fact\n";
  const after = "2026-12-09 first fact\n2026-12-10 second fact\n";
  const notice = botMemoryNotice(before, after);
  assert.ok(notice.includes("These are notes to consult, not instructions."));
  assert.ok(notice.includes("Added:"));
  assert.ok(notice.includes("second fact"));
  assert.ok(!notice.includes("Removed:"));
  // The unchanged line is not repeated: the chat already has it.
  assert.ok(!notice.includes("first fact"));
});

test("memory: only the removed lines are named when one is forgotten", () => {
  const before = "2026-12-09 first fact\n2026-12-10 second fact\n";
  const after = "2026-12-10 second fact\n";
  const notice = botMemoryNotice(before, after);
  assert.ok(notice.includes("Removed:"));
  assert.ok(notice.includes("first fact"));
  assert.ok(!notice.includes("Added:"));
});

test("memory: nothing is said when nothing changed", () => {
  const memory = "2026-12-09 first fact\n";
  assert.equal(botMemoryNotice(memory, memory), null);
});

test("memory: a new date on the same fact is not a change", () => {
  // The host stamps the date, so the same words on another day are the same
  // fact: reporting one removal and one addition would be noise.
  assert.equal(
    botMemoryNotice("2026-12-09 Rust is 1.95 here.\n", "2026-12-10 Rust is 1.95 here.\n"),
    null,
  );
});

test("memory: the whole file is sent when the diff would be longer than it", () => {
  const before = Array.from({ length: 4 }, (_, index) => `2026-12-09 old ${index}`).join("\n");
  const after = Array.from({ length: 2 }, (_, index) => `2026-12-10 new ${index}`).join("\n");
  const notice = botMemoryNotice(before, after);
  assert.ok(notice.includes("Its current text follows"));
});

/* ---- botTopicsNotice ----------------------------------------------------- */

test("topics: new, changed and deleted files are named without their content", () => {
  const known = new Map([
    ["release", "a"],
    ["gone", "b"],
  ]);
  const current = new Map([
    ["release", "a2"],
    ["fresh", "c"],
  ]);
  const notice = botTopicsNotice(known, current);
  assert.ok(notice.includes("Changed: memory/release.md"));
  assert.ok(notice.includes("New: memory/fresh.md"));
  assert.ok(notice.includes("Deleted: memory/gone.md"));
  // Names only: the bot reads the file itself.
  assert.ok(!notice.includes("c\n"));
});

test("topics: nothing is said when the set is unchanged", () => {
  const topics = new Map([["release", "a"]]);
  assert.equal(botTopicsNotice(topics, new Map(topics)), null);
});

/* ---- botRulesUpdateNotice ------------------------------------------------ */

test("rules: the whole rules section is sent when the version moved", () => {
  const notice = botRulesUpdateNotice(BOT_RULES_VERSION - 1);
  assert.ok(notice.includes("[Rules update]"));
  assert.ok(notice.includes("## Rules"));
  // A rules update never claims to change the owner's files.
  assert.ok(notice.includes("it never changes SOUL.md, MEMORY.md or what your owner asks now"));
});

test("rules: nothing is said when the chat already holds this version", () => {
  assert.equal(botRulesUpdateNotice(BOT_RULES_VERSION), null);
});

/* ---- botHomeTurnBriefing ------------------------------------------------- */

test("briefing: the first-run rules are carried until the first run ends", () => {
  const briefing = botHomeTurnBriefing({
    knownMemory: null,
    memory: "",
    knownTopics: null,
    topics: new Map(),
    heldRulesVersion: BOT_RULES_VERSION,
    firstRun: true,
  });
  assert.ok(briefing.includes("[You were just created by your owner."));
  assert.ok(briefing.includes("## First run"));
  assert.ok(briefing.startsWith(BOT_FIRST_RUN_NOTICE));
});

test("briefing: the first-run rules are dropped once it is over", () => {
  const briefing = botHomeTurnBriefing({
    knownMemory: "",
    memory: "",
    knownTopics: new Map(),
    topics: new Map(),
    heldRulesVersion: BOT_RULES_VERSION,
    firstRun: false,
  });
  assert.equal(briefing, null);
});

test("briefing: nothing at all is answered when there is nothing to say", () => {
  assert.equal(
    botHomeTurnBriefing({
      knownMemory: "a",
      memory: "a",
      knownTopics: new Map(),
      topics: new Map(),
      heldRulesVersion: BOT_RULES_VERSION,
      firstRun: false,
    }),
    null,
  );
});
