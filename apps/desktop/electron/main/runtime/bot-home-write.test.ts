import { describe, expect, it } from "vitest";
import { handleBotHomeWrite } from "./bot-home-write.js";
import { createBotHomeState } from "./bot-home-state.js";

/**
 * A bot writing its own home (ADR bot-home-items-waits §2.3 and §5).
 *
 * Two failures this pins, and they are different failures:
 *
 * - the next turn must not report the bot's own change back to it as somebody
 *   else's — that is `rememberOwnWrite`;
 * - a mounted memory panel must re-read — that is the announced event.
 */
function harness(readings: { memory: string; topics?: Array<{ name: string }> }) {
  const remembered: Array<{ memory?: string; topics?: Map<string, string> }> = [];
  const announced: string[] = [];
  const logs: string[] = [];
  const state = createBotHomeState({
    ensure: async () => undefined,
    read: async () => ({
      soul: "",
      memory: "",
      soulHash: "",
      memoryHash: "",
      topics: [],
    }),
  });
  return {
    state,
    remembered,
    announced,
    logs,
    deps: {
      state: {
        rememberOwnWrite: (sessionId: string, home: { memory?: string; topics?: Map<string, string> }) => {
          remembered.push(home);
          state.rememberOwnWrite(sessionId, home);
        },
      },
      read: async () => ({
        memory: readings.memory,
        topics: readings.topics ?? [],
      }),
      announce: (event: { botSessionId: string }) => announced.push(event.botSessionId),
      log: (message: string) => logs.push(message),
    },
  };
}

const envelope = { sessionId: "bot-1" } as never;

describe("handleBotHomeWrite", () => {
  it("records a successful memory write as the chat's own, and announces it", async () => {
    const h = harness({ memory: "2026-12-10 Rust is 1.95 here.\n" });
    await handleBotHomeWrite(h.deps, envelope, "BotMemory", false);
    expect(h.remembered).toHaveLength(1);
    expect(h.remembered[0]!.memory).toBe("2026-12-10 Rust is 1.95 here.\n");
    expect(h.announced).toEqual(["bot-1"]);
  });

  it("does the same for a SOUL write, so the profile page is not stale", async () => {
    const h = harness({ memory: "" });
    await handleBotHomeWrite(h.deps, envelope, "BotSoul", false);
    expect(h.announced).toEqual(["bot-1"]);
  });

  it("ignores a refused write, which changed nothing", async () => {
    const h = harness({ memory: "" });
    await handleBotHomeWrite(h.deps, envelope, "BotMemory", true);
    expect(h.remembered).toEqual([]);
    expect(h.announced).toEqual([]);
  });

  it("ignores any other tool", async () => {
    const h = harness({ memory: "" });
    await handleBotHomeWrite(h.deps, envelope, "Bash", false);
    await handleBotHomeWrite(h.deps, envelope, undefined, false);
    expect(h.remembered).toEqual([]);
    expect(h.announced).toEqual([]);
  });

  it("logs a failed re-read instead of failing the turn", async () => {
    const h = harness({ memory: "" });
    h.deps.read = async () => {
      throw new Error("host unavailable");
    };
    await handleBotHomeWrite(h.deps, envelope, "BotMemory", false);
    expect(h.logs).toHaveLength(1);
    // Nothing is announced either: a panel re-reading now would get the same
    // failure, and a false announcement is worse than none.
    expect(h.announced).toEqual([]);
  });
});

describe("a bot's own memory write and the next turn's brief", () => {
  it("is not reported back to the bot as somebody else's change", async () => {
    const memoryBefore = "2026-12-09 first fact\n";
    const memoryAfter = `${memoryBefore}2026-12-10 second fact\n`;
    const state = createBotHomeState({
      ensure: async () => undefined,
      // The chat's first read: it knows the file as it was.
      read: async () => ({
        soul: "",
        memory: memoryBefore,
        soulHash: "",
        memoryHash: "",
        topics: [],
      }),
    });
    const snapshot = (memory: string) => ({
      soul: "",
      memory,
      soulHash: "",
      memoryHash: "",
      topics: [],
    });
    // A launch is what teaches this chat what the folder holds; every later turn
    // compares against it.
    await state.launchFor("bot-1", "Repo steward");
    state.briefingFor("bot-1", { firstRun: false, snapshot: snapshot(memoryBefore) });
    // The bot writes through its own tool.
    state.rememberOwnWrite("bot-1", { memory: memoryAfter });
    // The next turn sees the new file and must say nothing about it.
    const brief = state.briefingFor("bot-1", { firstRun: false, snapshot: snapshot(memoryAfter) });
    expect(brief ?? "").not.toContain("changed outside this chat");
  });

  it("is reported when the person writes it in the panel", async () => {
    const memoryBefore = "2026-12-09 first fact\n";
    const memoryAfter = `${memoryBefore}2026-12-10 second fact\n`;
    const state = createBotHomeState({
      ensure: async () => undefined,
      read: async () => ({
        soul: "",
        memory: memoryBefore,
        soulHash: "",
        memoryHash: "",
        topics: [],
      }),
    });
    const snapshot = (memory: string) => ({
      soul: "",
      memory,
      soulHash: "",
      memoryHash: "",
      topics: [],
    });
    await state.launchFor("bot-1", "Repo steward");
    state.briefingFor("bot-1", { firstRun: false, snapshot: snapshot(memoryBefore) });
    // No `rememberOwnWrite`: the person's IPC write is somebody else's change to
    // this chat, which is exactly what the notice is for.
    const brief = state.briefingFor("bot-1", { firstRun: false, snapshot: snapshot(memoryAfter) });
    expect(brief ?? "").toContain("changed outside this chat");
    expect(brief ?? "").toContain("second fact");
  });
});
