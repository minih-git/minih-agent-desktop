import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type {
  BotItemDetail,
  BotItemSummary,
  BotNeedsYou,
  BotNeedsYouQuestion,
  BotNeedsYouTask,
} from "@minih-agent/shared";
import { api } from "../../lib/api";

/**
 * One bot's item ledger, as the Home panel draws it (ADR bot-home-items-waits
 * §5).
 *
 * The hook owns three things: the list, the item the panel has open, and the
 * counts every surface shares. The rules are the host's — a stale version is
 * refused there, and an answer settles there — so this never guesses what a
 * write did: it applies no optimistic change and re-reads after every write.
 *
 * `botItemsChanged` is what makes an answer made in one place disappear from
 * every other: the notification centre, the sidebar badge and this list all
 * re-read on it.
 */
export type BotItemsState = {
  items: BotItemSummary[];
  loading: boolean;
  error: string | null;
  /** 等你 for this bot: questions and worker waits, as one number. */
  needsYou: number;
  /** The question rows behind that number. */
  questions: BotNeedsYouQuestion[];
  /** The worker rows behind it: tasks of this bot waiting on the person. */
  tasks: BotNeedsYouTask[];
  /** The item the panel has open, or null for the list. */
  detail: BotItemDetail | null;
  /** The question the person answered a moment ago, so its card can grey out. */
  answered: Record<string, string>;
  open: (number: number) => Promise<void>;
  back: () => Promise<void>;
  reload: () => Promise<void>;
  answer: (questionId: string, text: string, optionIndex?: number) => Promise<void>;
  comment: (number: number, text: string) => Promise<void>;
  close: (number: number, outcome: "done" | "canceled", reason?: string) => Promise<void>;
};

export function useBotItems(botSessionId: string | null | undefined): BotItemsState {
  const [items, setItems] = useState<BotItemSummary[]>([]);
  const [detail, setDetail] = useState<BotItemDetail | null>(null);
  const [needs, setNeeds] = useState<BotNeedsYou | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [answered, setAnswered] = useState<Record<string, string>>({});
  // Only the newest read may write state: a slow list must not land after the
  // detail a click just opened.
  const latest = useRef(0);
  const openNumber = useRef<number | null>(null);

  const read = useCallback(async () => {
    if (!botSessionId) {
      setItems([]);
      setDetail(null);
      setNeeds(null);
      setLoading(false);
      return;
    }
    const request = ++latest.current;
    try {
      const [list, counted] = await Promise.all([
        api.listBotItems(botSessionId, { includeClosed: true }),
        api.botItemsNeedsYou(botSessionId),
      ]);
      if (request !== latest.current) return;
      setItems(list.items ?? []);
      setNeeds(counted);
      // A detail page follows the item it shows: the list is the fresh read, so
      // the detail re-reads with it rather than keeping a copy a worker moved on.
      if (openNumber.current !== null) {
        const fresh = await api.getBotItem(botSessionId, openNumber.current);
        if (request !== latest.current) return;
        setDetail(fresh);
      }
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
    setDetail(null);
    openNumber.current = null;
    void read();
  }, [read]);

  useEffect(() => {
    if (!botSessionId) return;
    return api.onBotItemsChanged((event) => {
      if (event.botSessionId !== botSessionId) return;
      void read();
    });
  }, [botSessionId, read]);

  const open = useCallback(
    async (number: number) => {
      if (!botSessionId) return;
      openNumber.current = number;
      try {
        setDetail(await api.getBotItem(botSessionId, number));
        setError(null);
      } catch (cause) {
        setError(cause instanceof Error ? cause.message : String(cause));
      }
    },
    [botSessionId],
  );

  const back = useCallback(async () => {
    openNumber.current = null;
    setDetail(null);
    await read();
  }, [read]);

  return useMemo(
    () => ({
      items,
      loading,
      error,
      needsYou: needs?.count ?? 0,
      questions: needs?.bots.find((bot) => bot.botSessionId === botSessionId)?.questions ?? [],
      tasks: needs?.bots.find((bot) => bot.botSessionId === botSessionId)?.tasks ?? [],
      detail,
      answered,
      open,
      back,
      reload: read,
      answer: async (questionId, text, optionIndex) => {
        if (!botSessionId) return;
        // The card greys out before the round trip, and the re-read that follows
        // is what proves the answer landed: a refusal puts the card back.
        setAnswered((known) => ({ ...known, [questionId]: text }));
        try {
          await api.answerItemQuestion(botSessionId, questionId, text, optionIndex);
          await read();
        } catch (cause) {
          setAnswered((known) => {
            const next = { ...known };
            delete next[questionId];
            return next;
          });
          setError(cause instanceof Error ? cause.message : String(cause));
        }
      },
      comment: async (number, text) => {
        if (!botSessionId) return;
        await api.commentBotItem(botSessionId, number, text);
        await read();
      },
      close: async (number, outcome, reason) => {
        if (!botSessionId) return;
        await api.closeBotItem(botSessionId, number, outcome, reason ? { reason } : {});
        await read();
      },
    }),
    [items, loading, error, needs, botSessionId, detail, answered, open, back, read],
  );
}
