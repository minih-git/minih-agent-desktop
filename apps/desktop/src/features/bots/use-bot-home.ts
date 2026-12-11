import { useCallback, useEffect, useRef, useState } from "react";
import type { BotHomeSnapshot, BotHomeSnapshotEntry } from "@minih-agent/shared";
import { api } from "../../lib/api";

/**
 * One bot's home folder, read and written (ADR bot-home-items-waits §2–§5).
 *
 * Every rule that makes a write safe lives on the host — the `## Never` guard,
 * the credential refusal, the bounds, the snapshots — so this hook owns three
 * things only:
 *
 * - one read, shared by the profile page and the memory panel, so a bot's two
 *   surfaces never show two different copies of its folder;
 * - a re-read when `botHomeChanged` says a write landed, whoever made it: the
 *   bot's own tool call is the common case, and a stale panel is the failure;
 * - the errors in this surface's own words rather than a generic one.
 */
export type BotHomeState = {
  snapshot: BotHomeSnapshot | null;
  history: BotHomeSnapshotEntry[];
  loading: boolean;
  error: string | null;
  reload: () => Promise<void>;
  /** Replace SOUL.md as its owner; a stale hash surfaces as a CONFLICT. */
  saveSoul: (text: string) => Promise<void>;
  /** Remove one memory line by the words the panel shows. */
  forgetLine: (text: string) => Promise<void>;
  /** Undo one snapshot. */
  restore: (snapshotId: string) => Promise<void>;
  /** Change the shell switch and the other profile fields the page owns. */
  saving: boolean;
};

export function useBotHome(botSessionId: string | null | undefined): BotHomeState {
  const [snapshot, setSnapshot] = useState<BotHomeSnapshot | null>(null);
  const [history, setHistory] = useState<BotHomeSnapshotEntry[]>([]);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // Only the newest read may write state: a slow first read must not land after
  // a re-read the person's own click triggered.
  const latest = useRef(0);

  const read = useCallback(async () => {
    if (!botSessionId) {
      setSnapshot(null);
      setHistory([]);
      setLoading(false);
      return;
    }
    const request = ++latest.current;
    try {
      const [home, past] = await Promise.all([
        api.readBotHome(botSessionId),
        api.listBotHomeHistory(botSessionId),
      ]);
      if (request !== latest.current) return;
      setSnapshot(home);
      setHistory(past.snapshots ?? []);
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

  useEffect(() => {
    if (!botSessionId) return;
    return api.onBotHomeChanged((event) => {
      if (event.botSessionId !== botSessionId) return;
      void read();
    });
  }, [botSessionId, read]);

  /** Run one write, then re-read: the host's answer is the truth, not a guess. */
  const write = useCallback(
    async (run: () => Promise<unknown>) => {
      setSaving(true);
      try {
        await run();
        setError(null);
        await read();
      } catch (cause) {
        setError(cause instanceof Error ? cause.message : String(cause));
        throw cause;
      } finally {
        setSaving(false);
      }
    },
    [read],
  );

  return {
    snapshot,
    history,
    loading,
    error,
    saving,
    reload: read,
    saveSoul: (text) =>
      write(async () => {
        if (!botSessionId) return;
        // The hash the panel read is the precondition: a file the person changed
        // in between is refused rather than overwritten.
        await api.replaceBotSoul(botSessionId, text, snapshot?.soulHash ?? "");
      }),
    forgetLine: (text) =>
      write(async () => {
        if (!botSessionId) return;
        await api.forgetBotMemory(botSessionId, text);
      }),
    restore: (snapshotId) =>
      write(async () => {
        if (!botSessionId) return;
        await api.restoreBotHomeSnapshot(botSessionId, snapshotId);
      }),
  };
}
