import assert from "node:assert/strict";
import { register } from "node:module";
import test from "node:test";
register(new URL("./helpers/ts-import-hooks.mjs", import.meta.url));
const { buildTranscriptEntries, isStandaloneRunActivity } = await import(
  "../src/lib/assistant-turns.ts"
);
const {
  processDisclosureActivePart,
  projectTurnProcess,
  segmentTurnProcess,
  visibleProcessSteps,
  turnProcessTiming,
  processNarrationPreview,
  turnElapsedMs,
  visibleStepCount,
  turnHasStreamingRows,
  liveHistoryTurnId,
} = await import("../src/lib/turn-process.ts");

const message = (id, role, content, extra = {}) => ({
  id,
  role,
  content,
  createdAt: "2026-09-17T00:00:00.000Z",
  ...extra,
});
const turn = (messages) =>
  buildTranscriptEntries(messages).entries.find(
    (entry) => entry.kind === "assistant-turn",
  );
const tool = (id, toolName, extra = {}) =>
  message(id, "tool", "", { toolName, ...extra });

test("one turn groups thinking, tools and progress while retaining only the trailing answer", () => {
  const entry = turn([
    message("user", "user", "Inspect"),
    message("intro", "assistant", "I will inspect", { thinking: "Plan" }),
    tool("read", "Read", { toolResult: "result" }),
    message("progress", "assistant", "I found the cause"),
    tool("edit", "Edit", { toolResult: "updated" }),
    message("final", "assistant", "Fixed"),
  ]);
  const projected = projectTurnProcess(entry);
  assert.deepEqual(
    projected.responses.map((part) => part.message.id),
    ["final"],
  );
  assert.equal(visibleProcessSteps(projected.process, false, false), 5);
  assert.equal(visibleProcessSteps(projected.process, true, false), 4);
});

test("streamed text stays readable until later work establishes it as progress", () => {
  const text = message("text", "assistant", "Inspecting", { status: "streaming" });
  assert.equal(projectTurnProcess(turn([text])).responses[0].message, text);
  const projected = projectTurnProcess(
    turn([text, tool("read", "Read")]),
  );
  assert.equal(projected.responses.length, 0);
  assert.equal(projected.process[0].message, text);
});

test("a running process follows its last part while a live narration owns the tail", () => {
  const entry = turn([
    message("user", "user", "Inspect"),
    tool("read", "Read", { toolResult: "result" }),
    message("narration", "assistant", "Checking the header", {
      status: "streaming",
    }),
  ]);
  const { process } = projectTurnProcess(entry);
  // The live narration is projected out as the answer, so the tail part is not
  // in the process at all; the last process part stands in as its owner instead
  // of collapsing the disclosure on every streamed paragraph.
  const tail = entry.parts.at(-1);
  assert.equal(tail.message.id, "narration");
  assert.equal(process.includes(tail), false);
  assert.equal(processDisclosureActivePart(process, tail), process.at(-1));
  // A part that does own the tail keeps it: a later tool call takes over again.
  const tooling = turn([
    message("user2", "user", "Inspect"),
    tool("read2", "Read", { toolResult: "result" }),
    message("narration2", "assistant", "Checking", { status: "streaming" }),
    tool("grep", "Grep", { toolResult: "result2" }),
  ]);
  const toolingProcess = projectTurnProcess(tooling).process;
  const toolingTail = tooling.parts.at(-1);
  assert.equal(processDisclosureActivePart(toolingProcess, toolingTail), toolingTail);
  // A finished turn has no live tail, so nothing claims the disclosure.
  assert.equal(processDisclosureActivePart(toolingProcess, undefined), undefined);
});

test("plain answers need no empty process disclosure", () => {
  const projected = projectTurnProcess(turn([message("final", "assistant", "Answer")]));
  assert.equal(projected.process.length, 0);
  assert.equal(projected.responses.length, 1);
});

test("errors and aborted partial replies remain outside the process", () => {
  const error = message("error", "assistant", "", {
    status: "error",
    error: { code: "INTERNAL", message: "failed" },
  });
  const partial = message("partial", "assistant", "Partial answer", {
    status: "aborted",
  });
  const projected = projectTurnProcess(
    turn([error, tool("read", "Read"), partial]),
  );
  assert.deepEqual(
    projected.responses.map((part) => part.message.id),
    ["error", "partial"],
  );
});

test("hidden thinking disappears after reasoning ends without removing stored data", () => {
  const thinking = message("think", "assistant", "", {
    thinking: "Private reasoning",
    status: "streaming",
  });
  const entry = turn([thinking]);
  assert.equal(visibleProcessSteps(entry.parts, true, true), 1);
  assert.equal(visibleProcessSteps(entry.parts, true, false), 0);
  const withAnswer = turn([{ ...thinking, content: "Answer" }]);
  assert.equal(
    visibleProcessSteps(projectTurnProcess(withAnswer).process, true, true),
    0,
  );
  assert.equal(thinking.thinking, "Private reasoning");
});

test("Bash and run aliases render as standalone rows, never inside a group", () => {
  const entry = turn([
    message("user", "user", "Run it"),
    tool("read", "Read", { toolResult: "a" }),
    tool("bash1", "Bash", { toolArgs: { command: "echo 1" } }),
    tool("bash2", "Bash", { toolArgs: { command: "echo 2" } }),
    tool("grep", "Grep", { toolResult: "b" }),
    tool("shell", "Shell", { toolArgs: { command: "echo 3" } }),
    message("final", "assistant", "Done"),
  ]);
  const activities = entry.parts.filter((part) => part.kind === "activity");
  assert.deepEqual(
    activities.map((part) => part.items.map((item) => item.message.id)),
    [["read"], ["bash1"], ["bash2"], ["grep"], ["shell"]],
  );
  assert.deepEqual(
    activities.map((part) => isStandaloneRunActivity(part.items[0])),
    [false, true, true, false, true],
  );
});

test("adjacent run aliases each keep their own standalone row", () => {
  const entry = turn([
    message("user", "user", "Run"),
    tool("a", "Bash", { toolArgs: { command: "a" } }),
    tool("b", "exec", { toolArgs: { command: "b" } }),
    tool("c", "shell", { toolArgs: { command: "c" } }),
  ]);
  const activities = entry.parts.filter((part) => part.kind === "activity");
  assert.equal(activities.length, 3);
  assert.ok(activities.every((part) => part.items.length === 1));
  assert.ok(activities.every((part) => isStandaloneRunActivity(part.items[0])));
});

test("a run row splits the surrounding ordinary activity into its own groups", () => {
  const entry = turn([
    message("user", "user", "Run"),
    tool("read1", "Read", { toolResult: "a" }),
    tool("grep1", "Grep", { toolResult: "b" }),
    tool("bash", "Bash", { toolArgs: { command: "pnpm test" } }),
    tool("read2", "Read", { toolResult: "c" }),
    tool("edit2", "Edit", { toolResult: "d" }),
  ]);
  const activities = entry.parts.filter((part) => part.kind === "activity");
  assert.deepEqual(
    activities.map((part) => part.items.map((item) => item.message.id)),
    [["read1", "grep1"], ["bash"], ["read2", "edit2"]],
  );
});

test("process segments pull every Bash row out and keep chronological chunks", () => {
  const entry = turn([
    message("user", "user", "run"),
    tool("read", "Read", { toolResult: "a" }),
    tool("grep", "Grep", { toolResult: "b" }),
    tool("bash", "Bash", { toolArgs: { command: "ls" } }),
    tool("edit", "Edit", { toolResult: "c" }),
  ]);
  const segments = segmentTurnProcess(projectTurnProcess(entry).process);
  assert.deepEqual(
    segments.map((segment) => segment.kind),
    ["process", "run", "process"],
  );
  assert.deepEqual(
    segments.map((segment) => segment.key),
    ["read", "bash", "edit"],
  );
  assert.deepEqual(
    segments[0].parts.flatMap((part) =>
      part.kind === "activity" ? part.items.map((item) => item.message.id) : [],
    ),
    ["read", "grep"],
  );
});

test("a Bash-only turn has no process segment at all", () => {
  const entry = turn([
    message("user", "user", "run"),
    tool("bash1", "Bash", { toolArgs: { command: "a" } }),
    tool("bash2", "Bash", { toolArgs: { command: "b" } }),
  ]);
  const segments = segmentTurnProcess(projectTurnProcess(entry).process);
  assert.deepEqual(
    segments.map((segment) => segment.kind),
    ["run", "run"],
  );
});

test("a turn without Bash keeps one process segment", () => {
  const entry = turn([
    message("user", "user", "read"),
    tool("read", "Read", { toolResult: "a" }),
    tool("grep", "Grep", { toolResult: "b" }),
  ]);
  const segments = segmentTurnProcess(projectTurnProcess(entry).process);
  assert.deepEqual(
    segments.map((segment) => segment.kind),
    ["process"],
  );
});

test("history timing uses recorded ends and rejects invalid timestamps and durations", () => {
  const entry = turn([
    tool("read", "Read", { toolCompletedAt: "2026-09-17T00:00:02.000Z" }),
    message("answer", "assistant", "Done", {
      createdAt: "2026-09-17T00:00:03.000Z",
      responseDurationMs: 1000,
    }),
  ]);
  const timing = turnProcessTiming(entry.parts);
  assert.equal(timing.endedAt - timing.startedAt, 4000);
  assert.deepEqual(
    turnProcessTiming(
      turn([message("bad", "assistant", "x", { createdAt: "bad" })]).parts,
    ),
    {
      startedAt: undefined,
      endedAt: undefined,
    },
  );
});

test("each process chunk times its own span, not the whole turn", () => {
  const entry = turn([
    message("user", "user", "run"),
    tool("read", "Read", {
      toolResult: "a",
      toolCompletedAt: "2026-09-17T00:00:02.000Z",
    }),
    tool("bash", "Bash", {
      toolArgs: { command: "ls" },
      toolCompletedAt: "2026-09-17T00:00:03.000Z",
    }),
    tool("edit", "Edit", {
      toolResult: "b",
      toolCompletedAt: "2026-09-17T00:01:00.000Z",
    }),
  ]);
  const segments = segmentTurnProcess(projectTurnProcess(entry).process);
  const first = turnProcessTiming(segments[0].parts);
  const second = turnProcessTiming(segments[2].parts);
  assert.equal(first.endedAt - first.startedAt, 2000);
  assert.equal(second.endedAt - second.startedAt, 60000);
});

test("a folded chunk previews its last narration; silent chunks preview nothing", () => {
  const entry = turn([
    message("user", "user", "run"),
    message("n1", "assistant", "Checking the layout"),
    tool("read", "Read", { toolResult: "a" }),
    message("n2", "assistant", "Found the offset bug"),
    tool("bash", "Bash", { toolArgs: { command: "ls" } }),
    tool("edit", "Edit", { toolResult: "b" }),
    message("final", "assistant", "Done"),
  ]);
  const segments = segmentTurnProcess(projectTurnProcess(entry).process);
  assert.equal(processNarrationPreview(segments[0].parts), "Found the offset bug");
  assert.equal(processNarrationPreview(segments[2].parts), "");
});

test("the turn footer spans wall-clock time, not summed model streaming", () => {
  // Two short model responses around a long tool: the footer must report the
  // whole span (0s -> 5m), not the 2s of streaming the responses summed to.
  const entry = turn([
    message("user", "user", "deploy"),
    message("plan", "assistant", "Running the deploy", {
      createdAt: "2026-09-17T00:00:00.000Z",
      responseDurationMs: 1000,
    }),
    tool("bash", "Bash", {
      createdAt: "2026-09-17T00:00:01.000Z",
      toolCompletedAt: "2026-09-17T00:04:59.000Z",
    }),
    message("done", "assistant", "Deployed", {
      createdAt: "2026-09-17T00:04:59.000Z",
      responseDurationMs: 1000,
    }),
  ]);
  assert.equal(turnElapsedMs(entry.parts), 300000);
  assert.equal(
    turnElapsedMs(turn([message("bad", "assistant", "x", { createdAt: "bad" })]).parts),
    undefined,
  );
});

test("footer steps count only rows the reader can see", () => {
  const items = [
    { kind: "thinking", message: message("t", "assistant", "", { thinking: "plan" }) },
    { kind: "tool", message: tool("read", "Read") },
    { kind: "tool", message: tool("bash", "Bash") },
  ];
  assert.equal(visibleStepCount(items, true), 3);
  assert.equal(visibleStepCount(items, false), 2);
});

test("narration preview collapses whitespace and caps its length", () => {
  const parts = (content) => [
    { kind: "message", message: message("n", "assistant", content) },
  ];
  assert.equal(
    processNarrationPreview(parts("  First\n\nline  text  ")),
    "First line text",
  );
  const capped = processNarrationPreview(parts("x".repeat(300)));
  assert.equal(capped.length, 201);
  assert.ok(capped.endsWith("…"));
});

test("user boundaries retain independent processes and delegation details stay attached", () => {
  const entries = buildTranscriptEntries([
    message("u1", "user", "one"),
    tool("task", "Task", { toolCallId: "call", toolResult: "started" }),
    message("nested", "assistant", "Delegate answer", { parentToolCallId: "call" }),
    message("a1", "assistant", "one done"),
    message("u2", "user", "two"),
    message("a2", "assistant", "two done"),
  ]).entries.filter((entry) => entry.kind === "assistant-turn");
  assert.equal(entries.length, 2);
  const first = projectTurnProcess(entries[0]);
  assert.equal(first.process[0].items[0].delegate.items[0].message.id, "nested");
  assert.equal(projectTurnProcess(entries[1]).process.length, 0);
});

test("settings writes validate the thinking preference without changing other preferences", async () => {
  const { validateSettingsWrite } = await import("../src/lib/api.ts");
  const settings = {
    defaultMode: "agent",
    theme: "dark",
    enterToSend: true,
    onboardingDismissed: false,
  };
  assert.equal(validateSettingsWrite(settings), settings);
  const infiniteSettings = { ...settings, infiniteProviderRetry: true };
  assert.equal(validateSettingsWrite(infiniteSettings), infiniteSettings);
  assert.throws(
    () => validateSettingsWrite({ ...settings, infiniteProviderRetry: "yes" }),
    /infiniteProviderRetry is invalid/,
  );
  for (const showThinking of [true, false]) {
    const next = { ...settings, showThinking };
    assert.equal(validateSettingsWrite(next), next);
  }
  assert.throws(
    () => validateSettingsWrite({ ...settings, showThinking: "yes" }),
    /showThinking is invalid/,
  );
  // The legacy field is retained for persisted-settings compatibility.
  for (const thinkingDisplayMode of ["detailed", "compact"]) {
    const next = { ...settings, thinkingDisplayMode };
    assert.equal(validateSettingsWrite(next), next);
  }
  assert.throws(
    () => validateSettingsWrite({ ...settings, thinkingDisplayMode: "unknown" }),
    /thinkingDisplayMode is invalid/,
  );
});

test("the last assistant-turn of the current run is the live turn when it is not the tail", () => {
  // A steering message renders after the live turn, so the tail entry is not
  // the turn; the history list must not read the running turn as inactive (#1949).
  const steered = buildTranscriptEntries([
    message("user", "user", "Inspect"),
    message("intro", "assistant", "Checking", { status: "complete" }),
    tool("read", "Read", { status: "streaming" }),
    message("steer", "user", "also check the config", { steering: true }),
  ]);
  const steeredTail = steered.entries.at(-1);
  const steeredHistory = steered.entries.slice(0, -1);
  assert.equal(steeredTail.kind, "message");
  assert.equal(steeredTail.message.id, "steer");
  const steeredTurn = steeredHistory.find((entry) => entry.kind === "assistant-turn");
  assert.equal(steeredTurn.kind, "assistant-turn");
  assert.equal(liveHistoryTurnId(steeredHistory, steeredTail), steeredTurn.id);

  // When the tail entry is the turn itself, the tail already renders active.
  const settled = buildTranscriptEntries([
    message("u2", "user", "go"),
    message("a2", "assistant", "done", { status: "complete" }),
  ]);
  assert.equal(
    liveHistoryTurnId(settled.entries.slice(0, -1), settled.entries.at(-1)),
    undefined,
  );

  // Settled rows behind a trailing message do not claim liveness: the turn
  // may genuinely have finished.
  const finished = buildTranscriptEntries([
    message("u3", "user", "go"),
    message("a3", "assistant", "done", { status: "complete" }),
    message("steer3", "user", "one more", { steering: true }),
  ]);
  assert.equal(
    liveHistoryTurnId(finished.entries.slice(0, -1), finished.entries.at(-1)),
    undefined,
  );

  // An ordinary user message ends the run even while a previous turn's rows
  // are stuck streaming: a fresh prompt after a crash must not reopen the
  // abandoned turn as running while the new request has produced no rows yet.
  const crashedThenFresh = buildTranscriptEntries([
    message("u4", "user", "go"),
    message("a4", "assistant", "partial answer", { status: "streaming" }),
    message("u5", "user", "start over"),
  ]);
  const freshHistory = crashedThenFresh.entries.slice(0, -1);
  const freshTurn = freshHistory.find((entry) => entry.kind === "assistant-turn");
  assert.equal(freshTurn.kind, "assistant-turn");
  assert.equal(turnHasStreamingRows(freshTurn.parts), true);
  assert.equal(
    liveHistoryTurnId(freshHistory, crashedThenFresh.entries.at(-1)),
    undefined,
  );

  // A system row renders after the running turn's rows when a system update
  // lands during a tool call; it stays inside the run, so the walk reaches
  // the turn instead of stopping at the row.
  const systemTailed = buildTranscriptEntries([
    message("u8", "user", "go"),
    message("a8", "assistant", "partial answer", { status: "streaming" }),
    message("sys8", "system", "model config updated mid-turn"),
  ]);
  const systemHistory = systemTailed.entries.slice(0, -1);
  const systemTurn = systemHistory.find((entry) => entry.kind === "assistant-turn");
  assert.equal(systemTurn.kind, "assistant-turn");
  assert.equal(
    liveHistoryTurnId(systemHistory, systemTailed.entries.at(-1)),
    systemTurn.id,
  );

  // modelSystem rows never render: the projection filters them from the
  // entries, so they cannot end the walk either way.
  const modelSystemTailed = buildTranscriptEntries([
    message("u9", "user", "go"),
    message("a9", "assistant", "partial answer", { status: "streaming" }),
    message("ms9", "system", "hidden model system note", { modelSystem: true }),
    message("steer9", "user", "keep going", { steering: true }),
  ]);
  const msHistory = modelSystemTailed.entries.slice(0, -1);
  assert.equal(
    msHistory.some((entry) => entry.kind === "message" && entry.message.id === "ms9"),
    false,
  );
  const msTurn = msHistory.find((entry) => entry.kind === "assistant-turn");
  assert.equal(
    liveHistoryTurnId(msHistory, modelSystemTailed.entries.at(-1)),
    msTurn.id,
  );

  // A turn left streaming behind a later ordinary prompt stays excluded by the
  // later run's boundary (#1923).
  const crashedThenNew = buildTranscriptEntries([
    message("u6", "user", "go"),
    message("a6", "assistant", "partial answer", { status: "streaming" }),
    message("u7", "user", "start over"),
    message("a7", "assistant", "recovered", { status: "complete" }),
    message("steer7", "user", "and now", { steering: true }),
  ]);
  assert.equal(
    liveHistoryTurnId(crashedThenNew.entries.slice(0, -1), crashedThenNew.entries.at(-1)),
    undefined,
  );
});

test("turnHasStreamingRows reads both message and activity rows", () => {
  assert.equal(
    turnHasStreamingRows([
      { kind: "message", message: message("m", "assistant", "", { status: "streaming" }) },
    ]),
    true,
  );
  assert.equal(
    turnHasStreamingRows([
      { kind: "activity", items: [{ kind: "tool", message: tool("t", "Bash", { status: "streaming" }) }] },
    ]),
    true,
  );
  assert.equal(
    turnHasStreamingRows([
      { kind: "message", message: message("m2", "assistant", "done") },
    ]),
    false,
  );
});
