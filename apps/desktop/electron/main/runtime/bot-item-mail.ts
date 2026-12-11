import type { BotItemsChangedEvent } from "@minih-agent/shared";

/**
 * Item mail: how a bot hears that something about its ledger changed.
 *
 * The host writes an event and marks it `owed` in the same transaction that
 * wrote the fact, so nothing can be lost between "the answer was stored" and
 * "the bot was told". This module is the delivery half: it drains what is owed,
 * starts the bot's turn with the composed message, and marks what it delivered
 * `sent`.
 *
 * Delivery is **at least once**, and that is a decision rather than an
 * oversight: a crash between the turn starting and the flag landing means the
 * same message arrives on the next drain. The message says so in its own words
 * (`read \`Items show <n>\` before you act`), and the idempotency key — the newest
 * event id it carries — stops a retry of the *same* rows from opening a second
 * turn in the Agent Host.
 *
 * Two triggers matter: a drain on startup (whatever the last process left owed),
 * and a drain after every write (the common case). Both go through one function,
 * and it is a no-op when nothing is owed.
 */

export type MailBatch = {
  botSessionId: string;
  idempotencyKey: string;
  text: string;
  eventIds: number[];
};

export type ItemMailDeps = {
  /** `botItems.mail.owed` */
  owed: (limit: number) => Promise<MailBatch[]>;
  /** `botItems.mail.sent` */
  sent: (eventIds: number[]) => Promise<number>;
  /** Start the bot's Home Chat turn with this text, as the host's own input. */
  startTurn: (request: { sessionId: string; text: string; idempotencyKey: string }) => Promise<void>;
  /** Announce the ledger changed, so every open surface re-reads. */
  announce: (event: BotItemsChangedEvent) => void;
  log: (message: string, data?: Record<string, unknown>) => void;
};

/** One drain's outcome, which is what a test asserts against. */
export type DrainResult = {
  delivered: number;
  settled: number;
  failed: number;
};

/**
 * Drain what is owed, one bot at a time.
 *
 * A failure on one bot does not stop the others: its events stay `owed` and the
 * next drain tries again, which is the whole point of the flag. The loop is
 * bounded by the host's own limit, so one very busy bot cannot starve the rest
 * of the pass — the next drain continues from where this one stopped.
 */
export async function drainItemMail(deps: ItemMailDeps, limit = 200): Promise<DrainResult> {
  const result: DrainResult = { delivered: 0, settled: 0, failed: 0 };
  const batches = await deps.owed(limit);
  for (const batch of batches) {
    try {
      await deps.startTurn({
        sessionId: batch.botSessionId,
        text: batch.text,
        idempotencyKey: batch.idempotencyKey,
      });
    } catch (error) {
      result.failed += 1;
      deps.log("item mail not delivered", {
        botSessionId: batch.botSessionId,
        key: batch.idempotencyKey,
        error: String(error),
      });
      // Leave the events `owed`: the next drain carries them, and the message
      // tells the bot the delivery may repeat.
      continue;
    }
    result.delivered += 1;
    try {
      result.settled += await deps.sent(batch.eventIds);
    } catch (error) {
      // The turn started, so the bot has the message; a settle that failed means
      // it may be told again rather than not at all.
      result.failed += 1;
      deps.log("item mail not settled", {
        botSessionId: batch.botSessionId,
        error: String(error),
      });
      continue;
    }
    deps.announce({ botSessionId: batch.botSessionId });
  }
  return result;
}

/**
 * Drains queued behind the one running, one at a time.
 *
 * A write can arrive while a drain is in flight — two answers, a worker stage and
 * a comment in quick succession — and starting a second turn for rows the first
 * drain already read would deliver the same news twice under two different keys.
 * So a request during a drain is remembered, and one more pass runs after it.
 */
export function createItemMailRunner(deps: ItemMailDeps) {
  let running: Promise<DrainResult> | null = null;
  let again = false;
  return {
    /** Ask for a drain. Safe to call from anywhere, as often as anything changes. */
    request(): void {
      if (running) {
        again = true;
        return;
      }
      running = (async () => {
        let total: DrainResult = { delivered: 0, settled: 0, failed: 0 };
        do {
          again = false;
          const pass = await drainItemMail(deps);
          total = {
            delivered: total.delivered + pass.delivered,
            settled: total.settled + pass.settled,
            failed: total.failed + pass.failed,
          };
        } while (again);
        return total;
      })()
        .catch((error) => {
          deps.log("item mail drain failed", { error: String(error) });
          return { delivered: 0, settled: 0, failed: 1 };
        })
        .finally(() => {
          running = null;
        }) as Promise<DrainResult>;
    },
    /** Await the current pass, for a test or the shutdown path. */
    async settled(): Promise<DrainResult> {
      return running ?? { delivered: 0, settled: 0, failed: 0 };
    },
  };
}
