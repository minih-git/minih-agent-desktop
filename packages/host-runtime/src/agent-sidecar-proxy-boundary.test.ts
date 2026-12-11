import { describe, expect, it } from "vitest";
import { HOST_PROXY_ALLOWED } from "./agent-sidecar.js";

/**
 * The sidecar reaches host-core through the reverse `host.proxy` channel. That
 * channel is deliberately narrower than the host's own RPC route, because the
 * sidecar runs the model and its plugins, which have no person to confirm
 * anything with.
 *
 * Routing employee methods on the host must not widen this: the desktop calls
 * definition.
 */
describe("host proxy allowlist", () => {
  it("never exposes the employee surface to the sidecar", () => {
    const leaked = [...HOST_PROXY_ALLOWED].filter(
      (method) =>
        method.startsWith("bot.") || method.startsWith("task."),
    );
    expect(leaked).toEqual([]);
  });

  it("keeps the task surface out of the sidecar", () => {
    // `task.create` makes a session under an employee and `task.archive` ends
    // one: both are a person's acts in the workbench, reached over IPC, and a
    // process that runs model-directed code has nobody to act for it.
    expect([...HOST_PROXY_ALLOWED].filter((method) => method.startsWith("task."))).toEqual([]);
  });

  it("never exposes a bot's home to the sidecar", () => {
    // `botHome.soul.replace` accepts `byOwner`, and that flag is the one thing
    // that lets a bot change its owner's `## Never` floor. Only the renderer's
    // IPC path may set it, so the prefix must stay off this channel: a sidecar
    // method that could reach it would be a way to claim the owner's authority
    // from model-directed code.
    expect([...HOST_PROXY_ALLOWED].filter((method) => method.startsWith("botHome."))).toEqual([]);
  });

  it("keeps the methods the sidecar does need", () => {
    // A guard against over-tightening: these are the session and tool calls the
    // agent loop makes on every turn.
    expect([...HOST_PROXY_ALLOWED]).toEqual(
      expect.arrayContaining(["tools.execute", "session.get", "session.appendMessage"]),
    );
  });
});
