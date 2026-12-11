/**
 * [INPUT]: `botWaits.due` through the host, the one drain and the one
 *   `botWaitsChanged` announcement the composition root supplies, a clock, an
 *   interval factory and a resume subscription.
 * [OUTPUT]: `createBotWaitRunner` — `start`, `dispose` and `poll`.
 * [POS]: The clock that fires waits and calls a quiet bot back (ADR
 *   bot-home-items-waits §8). Timing is injected rather than imported so a test
 *   can drive it without waiting: no test may sleep for thirty seconds.
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */

export type BotWaitRunnerDeps = {
  call: <T>(method: string, params?: Record<string, unknown>) => Promise<T>;
  /** The one wake-up drain; runs only when `due` says a bot has mail. */
  drain: () => void;
  /**
   * `botWaitsChanged` for one bot, so its 自动运行 group re-reads.
   *
   * A fired wait is a row that moved, and this clock is the only writer that runs
   * without an IPC call behind it: nothing else can tell the panel that a wait
   * fired while nobody was looking.
   */
  announce: (botSessionId: string) => void;
  now: () => number;
  intervalMs?: number;
  setInterval: (handler: () => void, ms: number) => unknown;
  clearInterval: (handle: unknown) => void;
  /** Subscribes to "the machine woke up"; returns the unsubscribe. */
  onResume: (handler: () => void) => () => void;
  log: (message: string, data?: Record<string, unknown>) => void;
};

export type BotWaitRunner = {
  /** Run once now, then on the interval and on resume. Idempotent. */
  start: () => void;
  /** Stop the timer and drop the listeners. Idempotent. */
  dispose: () => void;
  /** One poll, for a test or a caller holding its own clock. */
  poll: () => Promise<void>;
};

/** The bots `botWaits.due` says just had a wait fire or expire. */
function botIdsOf(result: { bots?: unknown } | undefined): string[] {
  const bots = Array.isArray(result?.bots) ? result.bots : [];
  return bots.filter((bot: unknown): bot is string => typeof bot === "string" && bot !== "");
}

/**
 * Poll `botWaits.due`, and drain when it reports a bot with mail.
 *
 * One pass at a time: a poll that has not finished must not start a second one,
 * because two passes firing the same rows would open two wake-ups for one fact.
 * A request that arrives during a pass is remembered and the same pass runs once
 * more, which is how a wait that expired mid-poll is not left for the next tick.
 */
export function createBotWaitRunner(deps: BotWaitRunnerDeps): BotWaitRunner {
  const intervalMs = deps.intervalMs ?? 30_000;
  let timer: unknown = null;
  let unsubscribe: (() => void) | null = null;
  let running: Promise<void> | null = null;
  let again = false;

  const pass = async (): Promise<void> => {
    do {
      again = false;
      const result = await deps.call<{ bots?: unknown }>("botWaits.due", { now: deps.now() });
      const bots = botIdsOf(result);
      if (!bots.length) continue;
      // Both surfaces hear about a firing in the same order the product needs:
      // the ledger's row moved, so the panels re-read, and only then does the
      // bot get a turn of its own.
      for (const bot of bots) deps.announce(bot);
      deps.drain();
    } while (again);
  };

  const poll = (): Promise<void> => {
    if (running) {
      again = true;
      return running;
    }
    running = pass()
      .catch((error) => {
        // A failed poll is one missed tick, not a stopped clock: the next one
        // retries, and the rows it would have fired stay armed.
        deps.log("bot wait poll failed", { error: String(error) });
      })
      .finally(() => {
        running = null;
      });
    return running;
  };

  return {
    start(): void {
      if (timer !== null) return;
      void poll();
      timer = deps.setInterval(() => {
        void poll();
      }, intervalMs);
      unsubscribe = deps.onResume(() => {
        // A laptop that slept through four deadlines fires them all here, in one
        // pass: `due` takes every armed row whose expiry has arrived.
        void poll();
      });
    },
    dispose(): void {
      if (timer !== null) {
        deps.clearInterval(timer);
        timer = null;
      }
      unsubscribe?.();
      unsubscribe = null;
    },
    poll,
  };
}
