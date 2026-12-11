import { useState } from "react";
import { useTranslation } from "react-i18next";
import { parseItemMail } from "@minih-agent/shared";
import { taskStageLabelKey } from "./bot-task-stage";
import type { TaskStage } from "@minih-agent/shared";

/**
 * One item message, as its owner reads it (ADR bot-home-items-waits §7).
 *
 * The message a bot receives is a fixed English template — a protocol message
 * between two host components — and a person who opened their bot's chat saw that
 * template verbatim: "the worker … is now at person/accept". This draws the same
 * facts in the app's own language, one line per change, and keeps the raw text
 * behind a disclosure so nothing is hidden from someone who wants it.
 *
 * It answers `null` for any message that is not one of these, so the ordinary
 * prose renderer keeps every other row.
 */
export function BotItemMailCard({ text }: { text: string }) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  const mail = parseItemMail(text);
  if (!mail) return null;
  return (
    <div className="bot-item-mail" data-bot-item-mail={mail.lines.length}>
      <p className="bot-item-mail-title">
        {t("bots.items.mailTitle", { count: mail.lines.length })}
      </p>
      <ul className="bot-item-mail-lines">
        {mail.lines.map((line, index) => (
          <li key={`${line.number}-${index}`} className="bot-item-mail-line">
            <span className="bot-item-mail-item">
              {t("bots.items.mailItem", { number: line.number, title: line.title })}
            </span>
            <span className="bot-item-mail-detail">{localize(line.detail, t)}</span>
          </li>
        ))}
      </ul>
      <button
        type="button"
        className="bot-item-mail-toggle"
        aria-expanded={open}
        onClick={() => setOpen((previous) => !previous)}
      >
        {open ? t("bots.items.mailHideRaw") : t("bots.items.mailShowRaw")}
      </button>
      {open ? <pre className="bot-item-mail-raw selectable">{mail.raw}</pre> : null}
    </div>
  );
}

/**
 * One template sentence, in the person's words.
 *
 * The template's sentences are fixed, so this matches them rather than parsing
 * grammar out of them: each shape has one reading, and anything unrecognised is
 * shown as it arrived — a card that guessed would be worse than the template.
 */
function localize(detail: string, t: (key: string, options?: Record<string, unknown>) => string): string {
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
    const kind = linked[1] === "pr" ? "pullRequest" : linked[1];
    return t(`bots.items.mailLink${kind[0].toUpperCase()}${kind.slice(1)}`, {
      reference: linked[2],
    });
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
function stageLabel(stage: string, t: (key: string) => string): string {
  return t(taskStageLabelKey(stage.trim() as TaskStage));
}

function actorKey(actor: string): string {
  const known: Record<string, string> = { bot: "Bot", person: "Person", host: "Host" };
  return known[actor] ?? "Bot";
}
