import { useState } from "react";
import { useTranslation } from "react-i18next";
import { parseBotWake, parseItemMail } from "@minih-agent/shared";
import type { BotWakeData, BotWakeItem, BotWakeWait, TaskStage } from "@minih-agent/shared";
import { taskStageLabelKey } from "./bot-task-stage";

/**
 * One message the host sent a bot while its owner was away, as that owner reads
 * it (ADR bot-home-items-waits §8).
 *
 * The message a bot receives is a protocol message between two host components,
 * so a person who opened their bot's chat used to see it verbatim: the English
 * template, the fence, and the JSON. This draws the same facts in the app's own
 * language and keeps the raw text behind a disclosure.
 *
 * Two formats reach this component and both stay here, because one card that
 * reads both is one place to look when a row renders wrong:
 *
 * - the wake-up block (````bot-wake`, slice 3) — parsed, never guessed at;
 * - the slice-2 item template — recognised by its header line, and needing the
 *   template's own sentences read, since that message carries no data block.
 *
 * It draws nothing for any other message, so the ordinary prose renderer keeps
 * every other row.
 */
export function BotWakeCard({ text, at }: { text: string; at?: string | number }) {
  const { t, i18n } = useTranslation();
  const [open, setOpen] = useState(false);
  const wake = parseBotWake(text);
  if (!wake) {
    const mail = parseItemMail(text);
    return mail ? <LegacyItemMail lines={mail.lines} raw={mail.raw} /> : null;
  }
  const { items, waits } = wake.data;
  return (
    <div className="bot-wake" data-bot-wake={items.length + waits.length}>
      <p className="bot-wake-title">{wakeTitle(wake.data, at, t, i18n.language)}</p>
      {items.length > 0 ? (
        <section className="bot-wake-section">
          <p className="bot-wake-section-title">{t("bots.items.wakeItemsHeading")}</p>
          <ul className="bot-wake-lines">
            {items.map((item, index) => (
              <li key={`item-${item.number}-${index}`} className="bot-wake-line">
                <span className="bot-wake-line-lead">
                  {t("bots.items.mailItem", { number: item.number, title: item.title })}
                </span>
                <span className="bot-wake-line-detail">{itemDetail(item, t)}</span>
              </li>
            ))}
          </ul>
        </section>
      ) : null}
      {waits.length > 0 ? (
        <section className="bot-wake-section">
          <p className="bot-wake-section-title">{t("bots.items.wakeWaitsHeading")}</p>
          <ul className="bot-wake-lines">
            {waits.map((wait) => (
              <li key={`wait-${wait.id}`} className="bot-wake-line">
                <span className="bot-wake-line-lead">{wait.title}</span>
                <span className="bot-wake-line-detail">{waitReason(wait, t)}</span>
              </li>
            ))}
          </ul>
        </section>
      ) : null}
      <button
        type="button"
        className="bot-wake-toggle"
        aria-expanded={open}
        onClick={() => setOpen((previous) => !previous)}
      >
        {open ? t("bots.items.mailHideRaw") : t("bots.items.mailShowRaw")}
      </button>
      {open ? <pre className="bot-wake-raw selectable">{wake.raw}</pre> : null}
    </div>
  );
}

type Translate = (key: string, options?: Record<string, unknown>) => string;

/**
 * The card's one line: when the host woke this bot, and why.
 *
 * The time comes from the wait that fired — its own `reason.at` — because that
 * is the moment the wake-up is about. A wake-up driven only by item changes has
 * no wait, so it takes the message's time instead; a card with neither (a
 * hand-edited transcript) says the reason alone, which is still the truth.
 *
 * A reason the app cannot name is still a reason: an unknown wait kind falls
 * back to "something you were waiting for happened" rather than to nothing.
 */
function wakeTitle(
  data: BotWakeData,
  at: string | number | undefined,
  t: Translate,
  locale: string,
): string {
  const reason =
    data.waits.length > 0
      ? data.waits[0].reason.kind === "deadline"
        ? t("bots.items.wakeReasonDeadline")
        : data.waits[0].reason.kind === "expired"
          ? t("bots.items.wakeReasonExpired")
          : t("bots.items.wakeReasonWait")
      : t("bots.items.wakeReasonItems");
  const time = wakeTime(data.waits[0]?.reason.at ?? at, locale);
  return time
    ? t("bots.items.wakeTitle", { time, reason })
    : t("bots.items.wakeTitleBare", { reason });
}

/** `HH:mm` in the app's own locale, or "" when the card was given no moment. */
function wakeTime(at: string | number | undefined, locale: string): string {
  if (at === undefined || at === "") return "";
  const parsed = new Date(at);
  if (Number.isNaN(parsed.getTime())) return "";
  return parsed.toLocaleTimeString(locale, { hour: "2-digit", minute: "2-digit", hour12: false });
}

/** One item change, in the app's words; an unknown kind says what it can. */
function itemDetail(item: BotWakeItem, t: Translate): string {
  switch (item.kind) {
    case "answer":
      return t("bots.items.mailAnswered", { ask: item.ask ?? "", answer: item.text ?? "" });
    case "comment":
      return t("bots.items.mailCommented", {
        actor: t(`bots.items.detailActor${actorKey(item.actor)}`),
        text: item.text ?? "",
      });
    case "task_stage":
      return t("bots.items.mailStage", {
        worker: item.worker ?? "",
        stage: stageLabel(item.stage ?? "", t),
      });
    case "link":
      return linkLine(item, t);
    case "closed":
    case "closed_forced":
      return t(item.status === "canceled" ? "bots.items.mailClosedCanceled" : "bots.items.mailClosedDone");
    case "status":
      return t("bots.items.mailMoved", { status: item.status ?? "" });
    case "created":
      return t("bots.items.wakeOpened");
    default:
      return t("bots.items.wakeChanged");
  }
}

function linkLine(item: BotWakeItem, t: Translate): string {
  const kind = item.kindOfLink ?? "url";
  const key = kind === "pr" ? "PullRequest" : kind === "task" ? "Task" : "Url";
  return t(`bots.items.mailLink${key}`, { reference: item.reference ?? "" });
}

/** Why one wait fired, in the app's words. */
function waitReason(wait: BotWakeWait, t: Translate): string {
  const { reason } = wait;
  if (reason.kind === "deadline") return t("bots.items.wakeFiredDeadline");
  if (reason.kind === "expired") return t("bots.items.wakeFiredExpired");
  if (reason.stage) {
    return t("bots.items.wakeFiredStage", { stage: stageLabel(reason.stage, t) });
  }
  return t("bots.items.wakeFiredEvent");
}

/**
 * The slice-2 message, as it was already drawn.
 *
 * Kept as one path rather than a second component: a wake-up and an item
 * message are the same conversation event, and a person scrolling back through
 * months of a bot's chat should not meet two different-looking cards for them.
 */
function LegacyItemMail({ lines, raw }: { lines: { number: string; title: string; detail: string }[]; raw: string }) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  return (
    <div className="bot-wake" data-bot-wake={lines.length} data-bot-wake-legacy="true">
      <p className="bot-wake-title">{t("bots.items.mailTitle", { count: lines.length })}</p>
      <section className="bot-wake-section">
        <ul className="bot-wake-lines">
          {lines.map((line, index) => (
            <li key={`${line.number}-${index}`} className="bot-wake-line">
              <span className="bot-wake-line-lead">
                {t("bots.items.mailItem", { number: line.number, title: line.title })}
              </span>
              <span className="bot-wake-line-detail">{localize(line.detail, t)}</span>
            </li>
          ))}
        </ul>
      </section>
      <button
        type="button"
        className="bot-wake-toggle"
        aria-expanded={open}
        onClick={() => setOpen((previous) => !previous)}
      >
        {open ? t("bots.items.mailHideRaw") : t("bots.items.mailShowRaw")}
      </button>
      {open ? <pre className="bot-wake-raw selectable">{raw}</pre> : null}
    </div>
  );
}

/**
 * One slice-2 template sentence, in the person's words.
 *
 * The template's sentences are fixed, so this matches them rather than parsing
 * grammar out of them: each shape has one reading, and anything unrecognised is
 * shown as it arrived — a card that guessed would be worse than the template.
 */
function localize(detail: string, t: Translate): string {
  const answered = /^the person answered "(.*)" with "(.*)"$/s.exec(detail);
  if (answered) {
    return t("bots.items.mailAnswered", { ask: answered[1], answer: answered[2] });
  }
  const commented = /^(bot|person|host) commented: "(.*)"$/s.exec(detail);
  if (commented) {
    return t("bots.items.mailCommented", {
      actor: t(`bots.items.detailActor${actorKey(commented[1])}`),
      text: commented[2],
    });
  }
  const stage = /^the worker "(.*)" is now at (.+)$/s.exec(detail);
  if (stage) {
    return t("bots.items.mailStage", {
      worker: stage[1],
      stage: stageLabel(stage[2], t),
    });
  }
  const linked = /^a (task|pr|url) was attached: (.+)$/s.exec(detail);
  if (linked) {
    const kind = linked[1] === "pr" ? "PullRequest" : linked[1] === "task" ? "Task" : "Url";
    return t(`bots.items.mailLink${kind}`, { reference: linked[2] });
  }
  const closed = /^the item was closed as (done|canceled)$/.exec(detail);
  if (closed) {
    return t(closed[1] === "done" ? "bots.items.mailClosedDone" : "bots.items.mailClosedCanceled");
  }
  const moved = /^the item moved to (.+)$/.exec(detail);
  if (moved) return t("bots.items.mailMoved", { status: moved[1] });
  return detail;
}

/** A task stage through the one table that already names stages. */
function stageLabel(stage: string, t: Translate): string {
  return t(taskStageLabelKey(stage.trim() as TaskStage));
}

function actorKey(actor: string | undefined): string {
  const known: Record<string, string> = { bot: "Bot", person: "Person", host: "Host" };
  return known[actor ?? "bot"] ?? "Bot";
}

/** Whether a message is one of the two formats above; the row asks once. */
export function isBotWakeMessage(text: string): boolean {
  return parseBotWake(text) !== null || parseItemMail(text) !== null;
}
