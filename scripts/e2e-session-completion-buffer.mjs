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
} finally {
  await host.stop();
  rmSync(dir, { recursive: true, force: true });
}
