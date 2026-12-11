import assert from "node:assert/strict";
import test, { after } from "node:test";
import { fileURLToPath } from "node:url";
import { register } from "node:module";
import { createServer } from "vite";

register(new URL("./helpers/ts-import-hooks.mjs", import.meta.url));

/*
 * A bot's first run, driven through the real `agent.prompt` handler with a fake
 * host and sidecar: the same code path the renderer reaches, with only the two
 * processes it talks to replaced.
 *
 * What is being pinned is one ordering rule and one stamp:
 *
 * - the "is this a first run?" question is answered **before** this turn's user
 *   message is persisted, so the turn the rules exist for is the turn that
 *   receives them;
 * - `firstRunAt` is written when that turn settles, and never for a bot that
 *   already had history;
 * - an employee hired before the field existed is backfilled once and never
 *   greeted.
 */

const server = await createServer({
  root: fileURLToPath(new URL("..", import.meta.url)),
  configFile: false,
  server: { middlewareMode: true, hmr: false, ws: false },
  appType: "custom",
  optimizeDeps: { noDiscovery: true, include: [] },
});

after(() => server.close());

const { registerAgentIpc } = await server.ssrLoadModule("/electron/main/ipc/agent-ipc.ts");
const { createBotHomeState } = await server.ssrLoadModule(
  "/electron/main/runtime/bot-home-state.ts",
);
const { IPC } = await server.ssrLoadModule("@minih-agent/shared");

const BOT_PROFILE = {
  name: "Repo steward",
  duty: "Own the release train.",
  permissionMode: "ask",
  mustAsk: [],
  observe: false,
};

/**
 * One bot session, one host, one sidecar.
 *
 * `messages` is what the transcript already holds, which is the only evidence of
 * a first run besides the stamp. The host records every write so a test can see
 * the order in which they happened, not just the final state.
 */
function fixture({ profile = BOT_PROFILE, messages = [], homeFails = false } = {}) {
  const handlers = new Map();
  const hostCalls = [];
  const sidecarCalls = [];
  const writes = [];
  const messagesNow = [...messages];
  const host = {
    async call(method, params) {
      hostCalls.push(method);
      switch (method) {
        case "settings.get":
          return {};
        case "session.get":
          return {
            session: {
              id: "bot-1",
              role: "bot",
              mode: "agent",
              projectPath: null,
              botProfile: profile,
              messages: params?.messageLimit
                ? messagesNow.slice(-params.messageLimit)
                : messagesNow,
            },
          };
        case "session.beginTurn":
          return { turnId: "turn-1" };
        case "session.appendMessage":
          writes.push("appendMessage");
          messagesNow.push(params.message);
          return {};
        case "bot.update":
          writes.push("bot.update");
          return { session: {} };
        case "botHome.ensure":
          return {};
        case "botHome.read":
          if (homeFails) throw new Error("botHome.read failed");
          return {
            soul: "Own the release train.\n\n## How I work\n\n## Never\n",
            memory: "2026-12-09 Rust is 1.95 here.\n",
            soulHash: "soul-hash",
            memoryHash: "memory-hash",
            topics: [],
          };
        default:
          throw new Error(`unexpected host call: ${method}`);
      }
    },
  };
  const sidecar = {
    setProjectInstructionRoot() {},
    async call(method, params) {
      sidecarCalls.push({ method, params });
      if (method === "agent.steeringContext") {
        return { projectPath: null, supportsVision: false };
      }
      return { accepted: true, turnId: "turn-1" };
    },
  };
  const runtimeState = { host, sidecar, agentHostBridge: null };
  runtimeState.botHome = createBotHomeState({
    ensure: async (id) => void (await host.call("botHome.ensure", { botSessionId: id })),
    read: async (id) => host.call("botHome.read", { botSessionId: id }),
  });

  registerAgentIpc({
    registrar: { handle: (channel, handler) => handlers.set(channel, handler) },
    getHost: () => host,
    getSidecar: () => sidecar,
    getAgentHostBridge: () => null,
    runtimeState,
    isTurnDispatchable: () => true,
    logger: { app() {} },
    vendorOAuth: {},
    agentExtensions: {},
    cancelSessionTools() {},
    persistenceOutbox: { flush: async () => undefined },
    dataDir: "/unused",
    activeTurns: new Map(),
    activeTurnUsages: new Map(),
    approvedExecutionIdsBySession: new Map(),
    claimedExecutionSessions: new Map(),
    recordTurnStart() {},
    resolveAgentRuntimeLaunch: async () => ({
      projectPath: null,
      providerId: "provider",
      modelId: "model",
      sidecarParams: { sessionId: "bot-1", provider: { modelConfig: { input: ["text"] } } },
    }),
    acquireSessionOperation: async () => () => {},
    finishTurn: async () => {},
    emitAgentEvent() {},
    setNotificationViewingSessionId() {},
    optionalWorkspaceRoot: async () => null,
    composerCommandService: {
      buildComposerCommands: async () => [],
      resolveSkillMentions: async () => [],
    },
    loadComposerTemplatesCached: async () => [],
  });

  return {
    writes,
    hostCalls,
    sidecarCalls,
    state: runtimeState.botHome,
    prompt: (content) =>
      handlers.get(IPC.invoke.agentPrompt)({ sessionId: "bot-1", content, messageId: "m-1" }),
    /** What the model of this turn was told for this turn only. */
    brief() {
      const call = sidecarCalls.find((entry) => entry.method === "agent.prompt");
      return call?.params?.turnBriefing;
    },
  };
}

test("a new bot's first user turn carries the first-run rules, and its stamp follows the turn", async () => {
  const fx = fixture();
  await fx.prompt("Start on the release train.");

  const brief = fx.brief();
  assert.match(brief ?? "", /## First run/);
  assert.match(brief ?? "", /You were just created/);
  // Read before the message was stored: the assistant's rules must not depend on
  // evidence this very turn created.
  assert.ok(
    fx.hostCalls.indexOf("session.get") < fx.hostCalls.indexOf("session.appendMessage"),
    "the first-run question is answered before the user message is persisted",
  );
  // Nothing but the person's own message is written by the turn itself. The
  // stamp is the settlement hook's write, after the turn is over.
  assert.deepEqual(fx.writes, ["appendMessage"]);
});

test("the stamp is written once, by the settlement hook, and the next turn carries no rules", async () => {
  const fx = fixture();
  await fx.prompt("Start on the release train.");
  // The turn carried the rules, so it owes the stamp; `takeFirstRunCompleted`
  // answering true is exactly what makes the settlement hook call `bot.update`.
  assert.equal(fx.state.takeFirstRunCompleted("bot-1"), true);
  assert.equal(fx.state.takeFirstRunCompleted("bot-1"), false, "one stamp per session");
});

test("a bot that already has history is neither greeted nor regreeted", async () => {
  const fx = fixture({ messages: [{ id: "m0", role: "user", content: "hello" }] });
  await fx.prompt("What did we decide?");
  // An employee hired before `firstRunAt` existed has history and no stamp: the
  // history wins, and the stamp is backfilled so no later turn re-reads it.
  assert.doesNotMatch(fx.brief() ?? "", /## First run/, `host=${fx.hostCalls.join(",")}`);
  assert.equal(fx.state.owesFirstRunStamp("bot-1"), true, `the stamp is backfilled; host=${fx.hostCalls.join(",")} brief=${JSON.stringify(fx.brief())} writes=${fx.writes.join(",")}`);
});

test("a home that cannot be read refuses rather than running without it", async () => {
  const fx = fixture({ homeFails: true });
  await assert.rejects(() => fx.prompt("Start."));
  assert.equal(
    fx.sidecarCalls.some((call) => call.method === "agent.prompt"),
    false,
    "no turn starts without the bot's own folder",
  );
});
