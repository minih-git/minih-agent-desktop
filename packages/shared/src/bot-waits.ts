/**
 * A wait a bot armed for itself, as the panel reads it (brief slice 3 §6).
 *
 * A wait is one promise the bot made to come back: on an event (`by` absent, an
 * `on` filter present), at a deadline (`by` present), or never (it expires).
 * The host owns every rule — the lead bound, the armed limit, the seven-day
 * lifetime, who may cancel — so this module only names the row and derives the
 * two facts every surface needs: what the wait is watching, and how it ended.
 *
 * Shape lives here, once, for the same reason `bot-wake.ts` does: the host's
 * `botWaits.list` answer and the panel's rows must not be two descriptions of
 * one record.
 */

/** The stored states a wait moves through, in the host's own words. */
export type BotWaitStatus = "armed" | "fired" | "expired" | "cancelled";

/** One wait, exactly as `botWaits.list` answers it. */
export type BotWait = {
  id: string;
  botSessionId: string;
  /** The item the wait hangs on, when it names one. */
  itemId?: string;
  /** That item's number in this bot, so a row can say "#3". */
  itemNumber?: number;
  /** The promise in the bot's own words. */
  title: string;
  /** The instruction the bot wrote for the moment it fires. */
  prompt: string;
  /** The normalized event filter, as JSON text; absent for a deadline wait. */
  onJson?: string;
  /** The deadline in milliseconds since the epoch, for a timed wait. */
  byAt?: number;
  /** When an event-only wait stops being worth anything. */
  expiresAt: number;
  status: string;
  /** Why it fired, as JSON text; absent until it fires. */
  firedReasonJson?: string;
  createdAt: number;
  firedAt?: number;
  cancelledAt?: number;
};

/** `botWaits.list`. */
export type BotWaitsList = {
  waits: BotWait[];
};

/** Payload of `botWaitsChanged`. */
export type BotWaitsChangedEvent = {
  botSessionId: string;
};

/**
 * What a wait is watching, read once.
 *
 * `deadline` and `expired` are the same date read two ways and both belong to
 * the stored `by` — a wait that ran out of its seven days was never a timer, so
 * it is `expired`, and a row that said otherwise would claim a time came that
 * never did.
 */
export type BotWaitTrigger =
  | { kind: "taskStage"; taskId: string; stages: string[] }
  | { kind: "deadline"; at: number }
  | { kind: "expired"; at: number };

/**
 * The trigger of one wait.
 *
 * `onJson` is host-written text rather than a typed column, so it is parsed
 * here and never trusted: an unknown or later-version filter degrades to the
 * wait's own lifetime, which is a true statement about when it will be answered.
 */
export function botWaitTrigger(wait: BotWait): BotWaitTrigger {
  if (wait.status === "expired") return { kind: "expired", at: wait.byAt ?? wait.expiresAt };
  if (typeof wait.byAt === "number") return { kind: "deadline", at: wait.byAt };
  const filter = readFilter(wait.onJson);
  if (filter) return filter;
  return { kind: "expired", at: wait.expiresAt };
}

/** Whether the wait can still fire: the panel's "自动运行" rows are these. */
export function botWaitArmed(wait: BotWait): boolean {
  return wait.status === "armed";
}

/** How a wait ended, or `null` while it is still armed. */
export function botWaitResult(wait: BotWait): "fired" | "expired" | "cancelled" | null {
  if (wait.status === "fired") return "fired";
  if (wait.status === "expired") return "expired";
  if (wait.status === "cancelled") return "cancelled";
  return null;
}

/** The one event shape this release arms, or `null` for anything else. */
function readFilter(onJson: string | undefined): BotWaitTrigger | null {
  if (!onJson) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(onJson);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
  const stage = (parsed as Record<string, unknown>).taskStage;
  if (!stage || typeof stage !== "object" || Array.isArray(stage)) return null;
  const row = stage as Record<string, unknown>;
  if (typeof row.taskId !== "string" || !row.taskId) return null;
  if (!Array.isArray(row.stages)) return null;
  const stages = row.stages.filter((value): value is string => typeof value === "string");
  if (stages.length === 0) return null;
  return { kind: "taskStage", taskId: row.taskId, stages };
}