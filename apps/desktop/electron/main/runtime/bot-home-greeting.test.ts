import { describe, expect, it } from "vitest";
import { startBotGreetingTurn, type BotGreetingDeps } from "./bot-home-greeting.js";
import { GREETING_TURN_TEXT } from "./bot-home-briefing.js";

/**
 * The greeting turn: what a created bot says before its owner writes anything.
 *
 * The two things that must hold are the reasons this is its own function — no
 * user row, and no first-run stamp — so they are what these tests assert.
 */
function deps(options: { messages?: unknown[] } = {}) {
  const hostCalls: string[] = [];
  const sidecarCalls: Array<{ method: string; params: Record<string, unknown> }> = [];
  const settled: string[] = [];
  const made: BotGreetingDeps = {
    host: {
      call: async <T,>(method: string): Promise<T> => {
        hostCalls.push(method);
        if (method === "settings.get") return {} as T;
        return {
          session: { id: "bot-1", role: "bot", messages: options.messages ?? [] },
        } as unknown as T;
      },
    },
    sidecar: {
      call: async <T,>(method: string, params?: Record<string, unknown>): Promise<T> => {
        sidecarCalls.push({ method, params: params ?? {} });
        return { accepted: true } as unknown as T;
      },
    },
    resolveLaunch: async () => ({
      providerId: "provider",
      modelId: "model",
      sidecarParams: { sessionId: "bot-1" },
    }),
    beginTurn: async () => "turn-1",
    recordTurnStart: (sessionId, turnId) => settled.push(`${sessionId}:${turnId}`),
    log: () => undefined,
  };
  return { made, hostCalls, sidecarCalls, settled };
}

describe("startBotGreetingTurn", () => {
  it("starts one turn with the created notice as both its content and its brief", async () => {
    const { made, sidecarCalls, settled } = deps();
    const outcome = await startBotGreetingTurn(made, "bot-1");
    expect(outcome).toEqual({ started: true });
    expect(sidecarCalls).toHaveLength(1);
    const prompt = sidecarCalls[0]!;
    expect(prompt.method).toBe("agent.prompt");
    expect(prompt.params.content).toBe(GREETING_TURN_TEXT);
    expect(prompt.params.turnBriefing).toBe(GREETING_TURN_TEXT);
    expect(prompt.params.turnId).toBe("turn-1");
    // The turn is registered as this session's active one, so a later prompt
    // queues behind it instead of racing it.
    expect(settled).toEqual(["bot-1:turn-1"]);
    // A greeting is not a stored message: the transcript is untouched.
    expect(
      sidecarCalls.some((call) => call.method === "session.appendMessage"),
    ).toBe(false);
  });

  it("does not greet a chat that already has history", async () => {
    // An employee promoted from an existing conversation has messages already;
    // its first turn was long ago, and it must not be handed first-run rules.
    const { made, sidecarCalls } = deps({ messages: [{ id: "m1", role: "user" }] });
    const outcome = await startBotGreetingTurn(made, "bot-1");
    expect(outcome.started).toBe(false);
    expect(sidecarCalls).toEqual([]);
  });

  it("answers instead of throwing when the turn cannot start", async () => {
    // A created bot exists whether or not its greeting did: the failure is one
    // empty chat the person can type in, not a create that reports an error.
    const { made } = deps();
    made.sidecar.call = async () => ({ accepted: false }) as never;
    const outcome = await startBotGreetingTurn(made, "bot-1");
    expect(outcome).toEqual({ started: false, reason: "prompt not accepted" });
  });
});
