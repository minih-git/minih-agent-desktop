import {
  type BotItemDetail,
  type BotItemsChangedEvent,
  type BotItemsList,
  type BotNeedsYou,
  IPC,
} from "@minih-agent/shared";

import { guardRemoteInvocation } from "./remote-ipc-safety.js";

/**
 * The item ledger, as the renderer reaches it (ADR bot-home-items-waits §5).
 *
 * Its own module for the same reason `bot-home-api` is: one boundary, twelve
 * methods and one event, and `lib/api.ts` is a hotspot. The host owns every rule
 * — the six states, the close guard, the version gate, the credential refusal —
 * so these functions describe what the host accepts and never a rule of their
 * own.
 *
 * `answerItemQuestion` is the only write a model cannot make: it is absent from
 * the `Items` tool, and the host refuses it without an IPC caller.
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

/** One `botItems.*` call, with the bot it belongs to kept outside the params. */
function call<T>(
  botSessionId: string,
  method: string,
  params: Record<string, unknown> = {},
): Promise<T> {
  return invoke<T>(IPC.invoke.botItemsCall, { botSessionId, method, params });
}

export const botItemsApi = {
  /** The panel's list: every group, in the host's order. */
  listBotItems: (botSessionId: string, options: { includeClosed?: boolean; cursor?: number } = {}) =>
    call<BotItemsList>(botSessionId, "botItems.list", {
      ...(options.includeClosed === undefined ? {} : { includeClosed: options.includeClosed }),
      ...(options.cursor === undefined ? {} : { cursor: options.cursor }),
    }),
  /** One item's detail page. */
  getBotItem: (botSessionId: string, number: number) =>
    call<BotItemDetail>(botSessionId, "botItems.get", { number }),
  /** 等你: one count and the rows behind it. */
  botItemsNeedsYou: (botSessionId?: string) =>
    botSessionId
      ? call<BotNeedsYou>(botSessionId, "botItems.needsYou", {})
      : invoke<BotNeedsYou>(IPC.invoke.botItemsCall, {
          botSessionId: "",
          method: "botItems.needsYou",
          params: {},
        }).catch(() => ({ count: 0, bots: [] })),
  /**
   * Answer one question.
   *
   * The words travel with the option index because the card shows what the
   * person chose, not the index: a question whose options were re-worded since
   * still shows the answer they actually gave.
   */
  answerItemQuestion: (
    botSessionId: string,
    questionId: string,
    text: string,
    optionIndex?: number,
  ) =>
    call<BotItemDetail>(botSessionId, "botItems.answer", {
      questionId,
      text,
      ...(optionIndex === undefined ? {} : { optionIndex }),
    }),
  /** Post a comment as the person. */
  commentBotItem: (botSessionId: string, number: number, text: string) =>
    call<{ eventId: number | null }>(botSessionId, "botItems.comment", {
      number,
      text,
      actor: "person",
    }),
  /** Finish or cancel an item, with the guard's own escape. */
  closeBotItem: (
    botSessionId: string,
    number: number,
    outcome: "done" | "canceled",
    options: { reason?: string; force?: boolean } = {},
  ) =>
    call<BotItemDetail>(botSessionId, "botItems.close", {
      number,
      outcome,
      ...(options.reason ? { reason: options.reason } : {}),
      ...(options.force ? { force: true } : {}),
    }),
  /**
   * One bot's ledger changed.
   *
   * Every surface that draws an item subscribes: the panel, the sidebar badge and
   * the notification centre, so an answer made in one place disappears from all
   * of them without a reload.
   */
  onBotItemsChanged: (handler: (event: BotItemsChangedEvent) => void) => {
    const bridge = window.minihAgent;
    if (!bridge?.on) return () => undefined;
    return bridge.on(IPC.event.botItemsChanged, (payload: unknown) =>
      handler(payload as BotItemsChangedEvent),
    );
  },
};
