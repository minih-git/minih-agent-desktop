import { useCallback, useEffect, useRef, useState } from "react";
import type { BotWait, BotWaitsChangedEvent } from "@minih-agent/shared";
import { api } from "../../lib/api";

/**
 * One bot's waits, as the Home panel's automatic-run group draws them (brief
 * slice 3 §6).
 *
 * The host owns every rule — the lead bound, the armed ceiling, who may cancel
 * what, the seven-day window — so this hook owns three things only:
 *
 * - one read, shared by the group at the bottom of the Home tab and by the
 *   waits an open item lists, so a bot's two surfaces never show two different
 *   answers about the same promise;
 * - a re-read on `botWaitsChanged`, whoever caused it: the bot's own `Wait`
 *   call, the person's cancel, or `bot-wait-runner` announcing the wait it just
 *   fired or expired on its own clock (the poller is the only writer that runs
 *   without an IPC call, so that announcement is the reason this hook can be
 *   trusted to show a firing it did not ask about);
 * - the error in this surface's own words rather than a generic one.
 *
 * A cancel applies no optimistic change. `cancelled: false` is a real answer —
 * the wait fired a moment ago — and the row the host hands back is the truth.
 */
export type BotWaitsState = {
  waits: BotWait[];
  loading: boolean;
  error: string | null;
  reload: () => Promise<void>;
  /** Cancel one armed wait; the host decides whether it was still armed. */
  cancel: (id: string) => Promise<void>;
};

export function useBotWaits(botSessionId: string | null | undefined): BotWaitsState {
  const [waits, setWaits] = useState<BotWait[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  // Only the newest read may write state: an event-triggered re-read must not be
  // overwritten by a slower one that started before it.
  const latest = useRef(0);

  const read = useCallback(async () => {
    if (!botSessionId) {
      setWaits([]);
      setLoading(false);
      setError(null);
      return;
    }
    const request = ++latest.current;
    try {
      const list = await api.listBotWaits(botSessionId);
      if (request !== latest.current) return;
      setWaits(list.waits ?? []);
      setError(null);
    } catch (cause) {
      if (request !== latest.current) return;
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      if (request === latest.current) setLoading(false);
    }
  }, [botSessionId]);

  useEffect(() => {
    setLoading(true);
    void read();
  }, [read]);

  // The subscription is this hook's resource and unmount is its cleanup: a panel
  // that closed must not keep re-reading a bot's waits.
  useEffect(() => {
    if (!botSessionId) return;
    return api.onBotWaitsChanged((event: BotWaitsChangedEvent) => {
      if (event.botSessionId !== botSessionId) return;
      void read();
    });
  }, [botSessionId, read]);

  const cancel = useCallback(
    async (id: string) => {
      if (!botSessionId) return;
      try {
        await api.cancelBotWait(botSessionId, id);
        setError(null);
      } catch (cause) {
        setError(cause instanceof Error ? cause.message : String(cause));
        throw cause;
      } finally {
        // Either the write failed or it landed; the host's list is the answer in
        // both cases, and Main's event may arrive before this line runs.
        await read();
      }
    },
    [botSessionId, read],
  );

  return { waits, loading, error, reload: read, cancel };
}