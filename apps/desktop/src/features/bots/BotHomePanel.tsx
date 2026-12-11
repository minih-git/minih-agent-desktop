import { useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { splitMemoryLines } from "@minih-agent/shared";
import { api } from "../../lib/api";
import { useBotHome } from "./use-bot-home";
import { useBotItems } from "./use-bot-items";
import { BotItemsView } from "./BotItemsView";
import { BotItemDetail } from "./BotItemDetail";
import { BotAutoRunGroup } from "./BotAutoRunGroup";
import { useBotWaits } from "./use-bot-waits";

/** Lines of MEMORY.md a turn loads; the panel counts against the same bound. */
const MEMORY_LIMIT = 60;

/**
 * The Home panel of a bot's chat (ADR bot-home-items-waits §5, prototype screen
 * 4's right column).
 *
 * Two tabs, and only the second has anything in it in this slice: `Home` is
 * where a bot's work and its open questions will be listed once items and waits
 * exist, and it says exactly that rather than pretending to be empty by design.
 * `Memory` is the real one — MEMORY.md line by line with the host's dates, the
 * topic notes, and the undo list, because every write the host makes leaves a
 * snapshot and a person who cannot reach it has no way back.
 *
 * A write the panel did not make — the bot's own `BotMemory` call — arrives as
 * `botHomeChanged`, and the hook re-reads on it. That is what keeps a mounted
 * panel from showing a copy the bot has already written over.
 */
export function BotHomePanel({
  botSessionId,
  onOpenSession,
}: {
  botSessionId: string;
  /** Open a worker's or an item's own conversation from the panel. */
  onOpenSession?: (sessionId: string) => void;
}) {
  const { t, i18n } = useTranslation();
  const home = useBotHome(botSessionId);
  const items = useBotItems(botSessionId);
  const waits = useBotWaits(botSessionId);
  const [tab, setTab] = useState<"home" | "memory">("home");
  const [busyLine, setBusyLine] = useState<string | null>(null);
  const [busySnapshot, setBusySnapshot] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const lines = useMemo(() => splitMemoryLines(home.snapshot?.memory ?? ""), [home.snapshot]);
  const topics = home.snapshot?.topics ?? [];
  // Newest first: the list is read as "what just happened", not as a history
  // book, and the newest snapshot is the one an undo usually wants.
  const history = useMemo(() => [...home.history].reverse(), [home.history]);

  const forget = async (text: string) => {
    setBusyLine(text);
    setNotice(null);
    try {
      await home.forgetLine(text);
    } catch (cause) {
      setNotice(t("bots.home.panelForgetFailed", { reason: messageOf(cause) }));
    } finally {
      setBusyLine(null);
    }
  };

  const undo = async (snapshotId: string) => {
    setBusySnapshot(snapshotId);
    setNotice(null);
    try {
      await home.restore(snapshotId);
    } catch (cause) {
      setNotice(t("bots.home.panelHistoryFailed", { reason: messageOf(cause) }));
    } finally {
      setBusySnapshot(null);
    }
  };

  const openTopic = async (name: string) => {
    try {
      const topic = await api.readBotTopic(botSessionId, name);
      // A topic note is read-only here and opens in the main pane through the
      // same path a chat's file reference uses, so it is one less viewer.
      await api.fsRevealChatRef(`${home.snapshot?.path ?? ""}/memory/${topic.name}.md`, botSessionId);
    } catch {
      setNotice(t("bots.home.panelTopicMissing", { name }));
    }
  };

  return (
    <div className="bot-home-panel" data-bot-home-panel={botSessionId}>
      <div className="bot-home-panel-tabs" role="tablist">
        <button
          type="button"
          role="tab"
          className="bot-home-panel-tab"
          aria-selected={tab === "home"}
          onClick={() => setTab("home")}
        >
          {t("bots.home.panelTabHome")}
        </button>
        <button
          type="button"
          role="tab"
          className="bot-home-panel-tab"
          aria-selected={tab === "memory"}
          onClick={() => setTab("memory")}
        >
          {t("bots.home.panelTabMemory")}
        </button>
      </div>
      <div className="bot-home-panel-body">
        {home.error ? (
          <p className="bot-home-panel-error">
            {t("bots.home.panelLoadFailed", { reason: home.error })}
          </p>
        ) : null}
        {notice ? <p className="bot-home-panel-error">{notice}</p> : null}

        {tab === "home" ? (
          <>
            {items.detail ? (
              <BotItemDetail
                detail={items.detail}
                answered={items.answered}
                waits={waits.waits.filter((wait) => wait.itemNumber === items.detail?.item.number)}
                onBack={() => void items.back()}
                onAnswer={(questionId, text, index) => void items.answer(questionId, text, index)}
                onComment={(number, text) => void items.comment(number, text)}
                onClose={async (number, outcome, reason) => {
                  try {
                    await items.close(number, outcome, reason);
                  } catch (cause) {
                    setNotice(
                      t("bots.items.detailCloseFailed", {
                        reason: cause instanceof Error ? cause.message : String(cause),
                      }),
                    );
                  }
                }}
                onOpenSession={onOpenSession}
              />
            ) : (
              <BotItemsView
                items={items.items}
                questions={items.questions}
                tasks={items.tasks}
                answered={items.answered}
                loading={items.loading}
                onOpen={(number) => void items.open(number)}
                onAnswer={(questionId, text, index) => void items.answer(questionId, text, index)}
                onOpenTask={(sessionId) => onOpenSession?.(sessionId)}
              />
            )}
            {/* 自动运行 sits at the very bottom of the Home tab: the ledger says
                what the bot is doing, and this says what it will do on its own —
                the one part of the panel a person cannot infer from the rows
                above it. */}
            <BotAutoRunGroup waits={waits.waits} items={items.items} onCancel={waits.cancel} />
          </>
        ) : (
          <>
            <div className="bot-home-panel-group">
              <span>{t("bots.home.panelMemoryTitle")}</span>
              <span className="bot-home-panel-count">
                {t("bots.home.panelMemoryCount", { count: lines.length, limit: MEMORY_LIMIT })}
              </span>
            </div>
            {lines.length === 0 ? (
              <p className="bot-home-panel-empty">{t("bots.home.panelMemoryEmpty")}</p>
            ) : (
              lines.map((line) => (
                <div key={`${line.date}-${line.text}`} className="bot-home-memory-line">
                  <span className="bot-home-memory-date">{shortDate(line.date)}</span>
                  <span className="bot-home-memory-text">{line.text}</span>
                  <button
                    type="button"
                    className="bot-home-memory-forget"
                    aria-label={t("bots.home.panelForget")}
                    disabled={busyLine === line.text}
                    onClick={() => void forget(line.text)}
                  >
                    {busyLine === line.text ? t("bots.home.panelForgetting") : t("bots.home.panelForget")}
                  </button>
                </div>
              ))
            )}

            <div className="bot-home-panel-group">
              <span>{t("bots.home.panelTopicsTitle")}</span>
            </div>
            {topics.length === 0 ? (
              <p className="bot-home-panel-empty">{t("bots.home.panelTopicsEmpty")}</p>
            ) : (
              topics.map((topic) => (
                <button
                  key={topic.name}
                  type="button"
                  className="bot-home-topic"
                  aria-label={t("bots.home.panelTopicOpen", { name: topic.name })}
                  onClick={() => void openTopic(topic.name)}
                >
                  <span>memory/{topic.name}.md</span>
                  <span className="bot-home-topic-lines">
                    {t("bots.home.panelTopicLines", { count: topic.lines })}
                  </span>
                </button>
              ))
            )}

            <div className="bot-home-panel-group">
              <span>{t("bots.home.panelHistoryTitle")}</span>
            </div>
            {history.length === 0 ? (
              <p className="bot-home-panel-empty">{t("bots.home.panelHistoryEmpty")}</p>
            ) : (
              history.map((entry) => (
                <div key={entry.id} className="bot-home-history">
                  <span>
                    {shortDateTime(entry.at, i18n.language)} · {fileLabel(entry.file, t)}
                  </span>
                  <button
                    type="button"
                    className="bot-home-panel-tab bot-home-history-undo"
                    disabled={busySnapshot === entry.id}
                    onClick={() => void undo(entry.id)}
                  >
                    {busySnapshot === entry.id
                      ? t("bots.home.panelHistoryUndoing")
                      : t("bots.home.panelHistoryUndo")}
                  </button>
                </div>
              ))
            )}
          </>
        )}
      </div>
    </div>
  );
}

/**
 * `YYYY-MM-DD` as the month-day the panel's narrow date column holds.
 *
 * Not `learnedMemoryBudgetDay`: that formats a `Date` as a whole local day for
 * the learning budget, and this narrows a string the host already stamped as
 * already-written — different input, different meaning.
 */
function shortDate(date: string): string {
  const match = /^\d{4}-(\d{2})-(\d{2})$/.exec(date);
  return match ? `${match[1]}-${match[2]}` : date;
}

/**
 * A snapshot's time as the panel shows it: month-day and hour, in the app's own
 * locale rather than the host's default (i18n policy §2.6).
 */
function shortDateTime(at: string, locale: string): string {
  const parsed = new Date(at);
  if (Number.isNaN(parsed.getTime())) return at;
  return parsed.toLocaleString(locale, {
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  });
}

/** The file a snapshot restores, named the way the panel's own rows name it. */
function fileLabel(file: string, t: (key: string, options?: Record<string, unknown>) => string): string {
  if (file === "SOUL.md") return t("bots.home.panelHistorySoul");
  if (file === "MEMORY.md") return t("bots.home.panelHistoryMemory");
  const topic = /^memory\/(.+)\.md$/.exec(file);
  if (topic) return t("bots.home.panelHistoryTopic", { name: topic[1] });
  return file;
}

function messageOf(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause);
}
