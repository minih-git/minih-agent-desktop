/**
 * The conversation header's provenance crumb.
 *
 * The rules are about what the crumb is allowed to claim: only reachable
 * creation records, never the conversation itself, never a loop, and a
 * deep chain reduced to the branch root and the direct creator.
 */
import assert from "node:assert/strict";
import test from "node:test";

const { sessionOriginTrail } = await import("../src/lib/session-origin-trail.ts");

const base = {
  messageCount: 1,
  mode: "agent",
  thinkingLevel: "off",
  permissionMode: "inherit",
  createdAt: "2026-01-01T00:00:00.000Z",
  updatedAt: "2026-01-01T00:00:00.000Z",
};

/** A session created by `parentId`, as the host would report it. */
function session(id, parentId, available = true) {
  return {
    ...base,
    id,
    title: id,
    ...(parentId
      ? { origin: "agent", originSession: { sessionId: parentId, title: parentId, available } }
      : {}),
  };
}

test("a plain chain resolves root first, nearest last", () => {
  const sessions = [session("root"), session("middle", "root"), session("leaf", "middle")];
  const trail = sessionOriginTrail(sessions[2], sessions);
  assert.deepEqual(trail.map((item) => item.id), ["root", "middle"]);
});

test("an unreachable creator ends the crumb instead of linking to nothing", () => {
  const sessions = [
    session("root"),
    session("gone", "root"),
    // The host reports the creator as deleted: `available` is false.
    session("orphan", "gone", false),
  ];
  assert.deepEqual(sessionOriginTrail(sessions[2], sessions), []);
});

test("the conversation itself and a cycle never enter the crumb", () => {
  const selfParent = {
    ...base,
    id: "self",
    title: "self",
    origin: "agent",
    originSession: { sessionId: "self", title: "self", available: true },
  };
  assert.deepEqual(sessionOriginTrail(selfParent, [selfParent]), []);

  const loopA = session("a", "b");
  const loopB = session("b", "a");
  const trail = sessionOriginTrail(loopA, [loopA, loopB]);
  assert.deepEqual(trail.map((item) => item.id), ["b"]);
});

test("a deep chain keeps the branch root and the direct parent", () => {
  const sessions = [
    session("n0"),
    session("n1", "n0"),
    session("n2", "n1"),
    session("n3", "n2"),
    session("n4", "n3"),
  ];
  const trail = sessionOriginTrail(sessions[4], sessions);
  assert.deepEqual(trail.map((item) => item.id), ["n0", "n3"]);
});

test("a creator outside the list is not invented", () => {
  const sessions = [session("leaf", "elsewhere")];
  assert.deepEqual(sessionOriginTrail(sessions[0], sessions), []);
});

test("a conversation nothing created has no crumb", () => {
  const plain = { ...base, id: "plain", title: "plain" };
  assert.deepEqual(sessionOriginTrail(plain, [plain]), []);
  assert.deepEqual(sessionOriginTrail(null, []), []);
});
