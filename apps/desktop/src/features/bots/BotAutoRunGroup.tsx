import { useState } from "react";
import { useTranslation } from "react-i18next";
import type { BotItemSummary, BotWait } from "@minih-agent/shared";
import { botWaitArmed, botWaitResult } from "@minih-agent/shared";
import { botWaitResultText, botWaitTriggerText } from "./bot-wait-text";

/**
 * 「自动运行」: the promises a bot made to come back, at the bottom of its Home
 * tab (prototype screen 2, brief §6).
 *
 * One row per armed wait, because a wait is something the bot will do without
 * being asked — the person's only question is "what is it waiting for, and can I
 * stop it". The answer to the second is a two-step confirm on the row itself,
 * the same one the item detail uses to cancel an item: a wait cancelled by a
 * stray click would be a promise the bot silently stops honouring.
 *
 * Waits that already ended sit behind a disclosure and stay short: an outcome is
 * history, and history must not push the armed rows off the panel. The host's
 * own seven-day window decides what is still worth showing.
 */
export function BotAutoRunGroup({
  waits,
  items,
  onCancel,
}: {
  waits: BotWait[];
  /** The ledger the panel already read: a row names the item its wait hangs on. */
  items: BotItemSummary[];
  onCancel: (id: string) => Promise<void>;
}) {
  const { t, i18n } = useTranslation();
  const [confirming, setConfirming] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [showEnded, setShowEnded] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);

  const armed = waits.filter(botWaitArmed);
  const ended = waits.filter((wait) => botWaitResult(wait) !== null);
  if (armed.length === 0 && ended.length === 0) return null;

  const cancel = async (id: string) => {
    setBusy(id);
    setNotice(null);
    try {
      await onCancel(id);
    } catch (cause) {
      setNotice(
        t("bots.items.autoRunCancelFailed", {
          reason: cause instanceof Error ? cause.message : String(cause),
        }),
      );
    } finally {
      setBusy(null);
      setConfirming(null);
    }
  };

  return (
    <section className="bot-autorun" data-bot-autorun={armed.length}>
      <div className="bot-home-panel-group">
        <span>{t("bots.items.autoRunTitle")}</span>
        <span className="bot-home-panel-count">{armed.length}</span>
      </div>
      {notice ? <p className="bot-home-panel-error">{notice}</p> : null}
      {armed.map((wait) => (
        <div className="bot-autorun-row" key={wait.id} data-bot-autorun-wait={wait.id}>
          <span className="bot-autorun-title">{wait.title}</span>
          <span className="bot-autorun-trigger">{botWaitTriggerText(wait, t, i18n.language)}</span>
          {wait.itemNumber === undefined ? null : (
            <span className="bot-autorun-item">
              {t("bots.items.autoRunOnItem", {
                number: wait.itemNumber,
                title: itemTitle(wait.itemNumber, items),
              })}
            </span>
          )}
          {confirming === wait.id ? (
            <div className="bot-item-detail-confirm">
              <p>{t("bots.items.autoRunCancelConfirm", { title: wait.title })}</p>
              <div className="bot-item-detail-buttons">
                <button
                  type="button"
                  className="bot-item-detail-danger"
                  disabled={busy === wait.id}
                  onClick={() => void cancel(wait.id)}
                >
                  {t("bots.items.autoRunCancelYes")}
                </button>
                <button
                  type="button"
                  className="bot-item-detail-button"
                  onClick={() => setConfirming(null)}
                >
                  {t("bots.items.autoRunCancelNo")}
                </button>
              </div>
            </div>
          ) : (
            <button
              type="button"
              className="bot-autorun-cancel"
              onClick={() => setConfirming(wait.id)}
            >
              {t("bots.items.autoRunCancel")}
            </button>
          )}
        </div>
      ))}
      {ended.length === 0 ? null : (
        <>
          <button
            type="button"
            className="bot-autorun-ended-toggle"
            aria-expanded={showEnded}
            onClick={() => setShowEnded((previous) => !previous)}
          >
            {t("bots.items.autoRunEndedToggle", { count: ended.length })}
          </button>
          {showEnded
            ? ended.map((wait) => (
                <div
                  className="bot-autorun-row bot-autorun-row-ended"
                  key={wait.id}
                  data-bot-autorun-wait={wait.id}
                  data-bot-autorun-result={botWaitResult(wait) ?? ""}
                >
                  <span className="bot-autorun-title">{wait.title}</span>
                  <span className="bot-autorun-result">{botWaitResultText(wait, t)}</span>
                </div>
              ))
            : null}
        </>
      )}
    </section>
  );
}

/**
 * The ledger's own title for an item, or its number when the list has moved on.
 *
 * A wait may outlive the row the panel read (`includeClosed` cuts a long-finished
 * item), and a number is still true then while a guessed title would not be.
 */
function itemTitle(number: number, items: BotItemSummary[]): string {
  return items.find((item) => item.number === number)?.title ?? `#${number}`;
}