/**
 * [INPUT]: Isolated Rust host binary and scratch-owned data directory.
 * [OUTPUT]: Real RPC coverage for bounded completion-buffer consumption.
 * [POS]: Headless collaboration E2E; no Electron, provider or user profile.
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Host, resolveHostBinary } from "./e2e/host.mjs";
import { formatSessionMessage } from "../packages/shared/dist/index.js";
import { resolveSessionMessageInput } from "../packages/host-runtime/dist/session-message-input.js";

const dir = mkdtempSync(join(process.env.PI_SCRATCH_DIR ?? tmpdir(), "completion-buffer-"));
const host = new Host(resolveHostBinary(), dir, { quiet: true });
const userMessage = (content, role = "user") => ({
  id: randomUUID(), role, content, status: "complete", createdAt: new Date().toISOString(),
});
async function session(title) {
  return (await host.call("session.create", { title, mode: "agent", projectPath: process.cwd() })).session.id;
}
try {
  await host.start();
  const parent = await session("Buffered parent");
  const worker = await session("Worker");
  const busy = await host.call("session.beginTurn", { sessionId: parent, origin: "owner" });
  const originals = [];
  for (let n = 0; n < 5; n += 1) {
    const { message } = await host.call("session.collaboration.send", {
      sourceSessionId: parent, sourceTurnId: busy.turnId, sessionId: worker,
      pluginId: "pi.session-orchestrator", kind: "task", content: `work ${n}`,
      idempotencyKey: `work-${n}`, notifyOnCompletion: true,
    });
    originals.push(message.id);
    const turn = await host.call("session.beginTurn", {
      sessionId: worker, origin: "owner", sessionMessageId: message.id,
    });
    await host.call("session.appendMessage", {
      sessionId: worker, turnId: turn.turnId, message: userMessage(message.content),
    });
    await host.call("session.appendMessage", {
      sessionId: worker, turnId: turn.turnId,
      message: userMessage(n < 2 ? `unique-worker-result-${n}` : "independent-equal-result", "assistant"),
    });
    await host.call("session.endTurn", {
      turnId: turn.turnId, status: n === 4 ? "error" : "completed",
      ...(n === 4 ? { errorCode: "TEST_FAILURE" } : {}), createNotification: false,
    });
    await host.call("session.collaboration.settle", { turnId: turn.turnId });
  }
  const { messages } = await host.call("session.collaboration.pending", { sessionId: parent });
  assert.equal(messages.length, 5, "distinct executions retain distinct receipts while the parent is busy");
  assert.equal(new Set(messages.map((message) => message.id)).size, 5);
  const primary = messages[0];
  const { entry } = await host.call("session.queuePush", {
    sessionId: parent, principal: "desktop", inputHash: "completion-wake",
    content: primary.content, sessionMessageId: primary.id, permissionMode: "ask", origin: "owner",
  });
  await host.call("session.endTurn", { turnId: busy.turnId, status: "completed", createNotification: false });
  // The controller resumes its one persisted wake only after the user's turn.
  await host.call("session.queueRemove", { id: entry.id });
  const turn = await host.call("session.beginTurn", {
    sessionId: parent, origin: "owner", sessionMessageId: primary.id,
  });
  const body = JSON.parse(turn.sessionMessageContent);
  const modelInput = formatSessionMessage(turn.sessionMessageContent, {
    messageId: primary.id, sourceSessionId: primary.sourceSessionId, sourceTitle: primary.sourceTitle,
    targetSessionId: parent, kind: "completion", replyToMessageId: primary.replyToMessageId,
  });
  for (const marker of ["unique-worker-result-0", "unique-worker-result-1", "TEST_FAILURE"]) {
    assert.equal(modelInput.split(marker).length - 1, 1, `${marker} must occur exactly once in the model input`);
  }
  assert.equal(modelInput.split("independent-equal-result").length - 1, 2, "equal text from two independent executions is retained twice");
  assert.equal(body.completions.length, 4);
  assert.equal(new Set([primary.id, ...body.completions.map((notice) => notice.origin.messageId)]).size, 5);
  assert.ok(body.completions.some((notice) => JSON.parse(notice.content).error === "TEST_FAILURE"));
  assert.ok(Buffer.byteLength(turn.sessionMessageContent) <= 96_000);
  // This is the exact body both runtime adapters send to the model. The real
  // provenance gate must accept it, not the stale pre-claim primary body.
  await host.call("session.appendMessage", {
    sessionId: parent, turnId: turn.turnId, message: userMessage(turn.sessionMessageContent),
  });
  assert.equal((await host.call("session.collaboration.pending", { sessionId: parent })).messages.length, 0);
  for (const [n, messageId] of originals.entries()) {
    const result = await host.call("session.collaboration.result", { sessionId: worker, messageId });
    assert.equal(result.ready, true);
    assert.equal(result.message.status, n === 4 ? "failed" : "completed");
  }
  await host.call("session.endTurn", { turnId: turn.turnId, status: "completed", createNotification: false });
  await host.call("session.collaboration.settle", { turnId: turn.turnId });
  await host.call("session.collaboration.settle", { turnId: turn.turnId });
  assert.equal((await host.call("session.collaboration.pending", { sessionId: parent })).messages.length, 0);
  console.log("PASS E2E-SESSION-busy-parent-batches-completion-results: 5 identities, one claim, errors and original results retained");

  async function explicitReport(key) {
    const child = await session(`Reporter ${key}`);
    const { message: task } = await host.call("session.collaboration.send", {
      sourceSessionId: parent, sessionId: child, kind: "task", pluginId: "pi.session-orchestrator",
      content: `work ${key}`, idempotencyKey: `work-${key}`, notifyOnCompletion: true,
    });
    const childTurn = await host.call("session.beginTurn", { sessionId: child, origin: "owner", sessionMessageId: task.id });
    const args = { sourceSessionId: child, sourceTurnId: childTurn.turnId, sessionId: parent,
      kind: "message", pluginId: "pi.session-orchestrator", content: `explicit-${key}-unique`,
      idempotencyKey: `report-${key}`, notifyOnCompletion: false };
    return { ...(await host.call("session.collaboration.send", args)).message, args };
  }
  for (const appendFirst of [false, true]) {
    const live = await host.call("session.beginTurn", { sessionId: parent, origin: "owner" });
    const a = await explicitReport(`a-${appendFirst}`);
    const b = await explicitReport(`b-${appendFirst}`);
    const frozen = await resolveSessionMessageInput(host, { sessionId: parent, sessionMessageId: a.id }, true);
    const late = await explicitReport(`late-${appendFirst}`);
    const input = formatSessionMessage(frozen.content, frozen.origin);
    for (const marker of [a.content, b.content, a.sourceSessionId, b.sourceSessionId]) {
      assert.equal(input.split(marker).length - 1, 1);
    }
    assert.ok(!input.includes(late.content));
    const row = { ...userMessage(frozen.content), steering: true, sessionMessage: frozen.origin };
    const claim = () => host.call("session.collaboration.steered", { messageId: a.id, sessionId: parent, turnId: live.turnId });
    if (appendFirst) await host.call("session.appendMessage", { sessionId: parent, turnId: live.turnId, message: row });
    await claim();
    await claim();
    if (!appendFirst) await host.call("session.appendMessage", { sessionId: parent, turnId: live.turnId, message: row });
    assert.equal((await host.call("session.collaboration.result", { sessionId: parent, messageId: a.id })).message.content, a.content);
    assert.equal((await host.call("session.collaboration.send", a.args)).message.id, a.id);
    const pending = (await host.call("session.collaboration.pendingDispatch", {})).messages;
    assert.ok(!pending.some((m) => m.id === b.id));
    assert.ok(pending.some((m) => m.id === late.id));
    await host.call("session.endTurn", { turnId: live.turnId, status: "completed", createNotification: false });
    await host.call("session.collaboration.settle", { turnId: live.turnId });
    // A refused A+B attempt, followed by cancellation of B and arrival of C,
    // must refresh before the automatic turn rather than reuse stale bytes.
    const d = await explicitReport(`refused-${appendFirst}`);
    const refused = await resolveSessionMessageInput(host, { sessionId: parent, sessionMessageId: late.id }, true);
    assert.ok(refused.content.includes(d.content));
    await host.call("session.collaboration.cancel", { sessionId: parent, messageId: d.id });
    const c = await explicitReport(`new-${appendFirst}`);
    const automatic = await host.call("session.beginTurn", { sessionId: parent, sessionMessageId: late.id, origin: "owner" });
    assert.ok(automatic.sessionMessageContent.includes(c.content));
    assert.ok(!automatic.sessionMessageContent.includes(d.content));
    await host.call("session.appendMessage", { sessionId: parent, turnId: automatic.turnId, message: userMessage(automatic.sessionMessageContent) });
    await host.call("session.endTurn", { turnId: automatic.turnId, status: "completed", createNotification: false });
    await host.call("session.collaboration.settle", { turnId: automatic.turnId });
  }
  console.log("PASS E2E-SESSION-send-now-batches-reports: sources once, both append orders, late arrivals, original reads and refused-batch refresh");
} finally {
  await host.stop();
  rmSync(dir, { recursive: true, force: true });
}
