import {
  type BotHomeChangedEvent,
  type BotHomeCreated,
  type BotHomeSnapshot,
  type BotHomeSnapshotEntry,
  IPC,
} from "@minih-agent/shared";

import { guardRemoteInvocation } from "./remote-ipc-safety.js";

/**
 * The one transport call these methods use.
 *
 * A bot's folder lives on this computer, so the remote-IPC guard refuses a
 * `remote:` session before anything is sent — the same defence in depth the rest
 * of `api` relies on, reached without importing that module's whole surface.
 */
async function invoke<T>(channel: string, ...args: unknown[]): Promise<T> {
  guardRemoteInvocation(channel, args[0]);
  if (!window.minihAgent?.invoke) {
    throw new Error("minihAgent preload bridge unavailable");
  }
  const result = await window.minihAgent.invoke<T>(channel, ...args);
  if (!result.ok) {
    const error = new Error(result.error.message) as Error & {
      code?: string;
      details?: unknown;
    };
    error.code = result.error.code;
    error.details = result.error.details;
    throw error;
  }
  return result.data;
}

/**
 * A bot's home folder, as `api` exposes it (ADR bot-home-items-waits §2–§5).
 *
 * Kept out of `lib/api.ts` because it is one boundary with eleven methods and one
 * event, and that file is a hotspot: a bot's folder is read by three surfaces and
 * written by two, which is enough of a domain to own its own module.
 *
 * The host owns every rule here — the `## Never` guard, the credential refusal,
 * the bounds, the snapshots — so these functions describe what the host accepts,
 * never a rule of their own. `byOwner` appears on exactly one of them, because it
 * is the flag that lets an owner's editor change the section a bot may not.
 */
export const botHomeApi = {
  /**
   * One `botHome.*` host method.
   *
   * Every call names its method, so the host's dispatcher stays the single list
   * of what exists. `botSessionId` is always separate from the method's own
   * params: it is which bot, never an argument a caller could get wrong.
   */
  botHome: <T>(botSessionId: string, method: string, params: Record<string, unknown> = {}) =>
    invoke<T>(IPC.invoke.botHomeCall, { botSessionId, method, params }),
  /** Create the folder and its starting files; idempotent. */
  ensureBotHome: (botSessionId: string) =>
    invoke<BotHomeCreated>(IPC.invoke.botHomeCall, {
      botSessionId,
      method: "botHome.ensure",
      params: {},
    }),
  readBotHome: (botSessionId: string) =>
    invoke<BotHomeSnapshot>(IPC.invoke.botHomeCall, {
      botSessionId,
      method: "botHome.read",
      params: {},
    }),
  /**
   * Replace SOUL.md as its owner.
   *
   * `byOwner` is the one thing a tool call can never set: it is the flag that
   * lets this write past the `## Never` guard, and it exists only because this
   * path is a person editing their own bot in the app.
   */
  replaceBotSoul: (botSessionId: string, text: string, expectedHash: string) =>
    invoke<{ soulHash: string }>(IPC.invoke.botHomeCall, {
      botSessionId,
      method: "botHome.soul.replace",
      params: { text, expectedHash, byOwner: true },
    }),
  addBotMemory: (botSessionId: string, line: string) =>
    invoke<{ line: string; memoryHash: string }>(IPC.invoke.botHomeCall, {
      botSessionId,
      method: "botHome.memory.add",
      params: { line },
    }),
  forgetBotMemory: (botSessionId: string, line: string) =>
    invoke<{ removed: number; memoryHash: string }>(IPC.invoke.botHomeCall, {
      botSessionId,
      method: "botHome.memory.forget",
      params: { line },
    }),
  replaceBotMemory: (botSessionId: string, text: string, expectedHash: string) =>
    invoke<{ memoryHash: string }>(IPC.invoke.botHomeCall, {
      botSessionId,
      method: "botHome.memory.replace",
      params: { text, expectedHash },
    }),
  readBotTopic: (botSessionId: string, name: string) =>
    invoke<{ name: string; text: string; hash: string }>(IPC.invoke.botHomeCall, {
      botSessionId,
      method: "botHome.topic.read",
      params: { name },
    }),
  writeBotTopic: (
    botSessionId: string,
    name: string,
    text: string,
    expectedHash?: string,
  ) =>
    invoke<{ hash: string }>(IPC.invoke.botHomeCall, {
      botSessionId,
      method: "botHome.topic.write",
      params: { name, text, ...(expectedHash ? { expectedHash } : {}) },
    }),
  listBotHomeHistory: (botSessionId: string) =>
    invoke<{ snapshots: BotHomeSnapshotEntry[] }>(IPC.invoke.botHomeCall, {
      botSessionId,
      method: "botHome.history.list",
      params: {},
    }),
  restoreBotHomeSnapshot: (botSessionId: string, snapshotId: string) =>
    invoke<{ file: string; text: string; hash: string }>(IPC.invoke.botHomeCall, {
      botSessionId,
      method: "botHome.history.restore",
      params: { snapshotId },
    }),
  /** Re-read a mounted memory panel after any write, whoever made it. */
  onBotHomeChanged: (listener: (event: BotHomeChangedEvent) => void) => {
    if (!window.minihAgent?.on) return () => undefined;
    return window.minihAgent.on(IPC.event.botHomeChanged, (payload) =>
      listener((payload ?? { botSessionId: "" }) as BotHomeChangedEvent),
    );
  },
};
