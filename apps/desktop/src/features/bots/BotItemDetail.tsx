import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import type { BotItemDetail, BotItemEvent, BotItemLink, BotWait, TaskStage } from "@minih-agent/shared";
import { botWaitResult } from "@minih-agent/shared";
import { botWaitResultText, botWaitTriggerText } from "./bot-wait-text";
import { taskStageLabelKey } from "./bot-task-stage";
import { api } from "../../lib/api";

/**
 * One item, as the panel's second page (ADR bot-home-items-waits §5, prototype
 * screen 3).
 *
 * Four sections in the order a person reads them: what this is and what
 * finishing means, the work hanging off it, the timeline, and the two buttons
 * that end it. The close guard is shown before the click rather than after: an
 * item with a live worker says why it will not close, and `force` appears only
 * once there is something to force — with a reason field, because the timeline
 * has to say who decided and why.
 */
export function BotItemDetail({
  detail,
  answered,
  waits,
  onBack,
  onAnswer,
  onComment,
  onClose,
  onOpenSession,
}: {
  detail: BotItemDetail;
  answered: Record<string, string>;
  /** The waits hanging on this item, already read by the panel's own hook. */
  waits: BotWait[];
  onBack: () => void;
  onAnswer: (questionId: string, text: string, optionIndex?: number) => void;
  onComment: (number: number, text: string) => void;
  onClose: (number: number, outcome: "done" | "canceled", reason?: string) => Promise<void>;
  onOpenSession?: (sessionId: string) => void;
}) {
  const { t, i18n } = useTranslation();
  const item = detail.item;
  const [comment, setComment] = useState("");
  const [confirming, setConfirming] = useState(false);
  const [reason, setReason] = useState("");
  const [busy, setBusy] = useState(false);
  // A confirmation that landed on nothing must not survive the item changing
  // under it: a second click would close an item the person never saw.
  useEffect(() => {
    setConfirming(false);
    setReason("");
  }, [item.version]);

  const live = detail.liveTasks.length > 0;
  const closed = item.status === "done" || item.status === "canceled";

  return (
    <div className="bot-item-detail" data-bot-item-detail={item.number}>
      <button type="button" className="bot-item-detail-back" onClick={onBack}>
        {t("bots.items.detailBack")}
      </button>
      <div className="bot-item-detail-head">
        <span className={`bot-items-dot${dotModifier(item.status)}`} aria-hidden="true" />
        <h3 className="bot-item-detail-title">{item.title}</h3>
        <span className="bot-item-detail-number">#{item.number}</span>
      </div>
      <p className="bot-item-detail-sub">
        {t(`bots.items.group${statusGroup(item.status)}`)} ·{" "}
        {shortDateTime(item.createdAt, i18n.language)}
      </p>

      {item.description ? (
        <section className="bot-item-detail-section">
          <h4>{t("bots.items.detailDescription")}</h4>
          <p className="bot-item-detail-text">{item.description}</p>
        </section>
      ) : null}
      {item.doneMeans ? (
        <section className="bot-item-detail-section">
          <h4>{t("bots.items.detailDoneMeans")}</h4>
          <p className="bot-item-detail-text">{item.doneMeans}</p>
        </section>
      ) : null}

      {detail.links.length > 0 || waits.length > 0 ? (
        <section className="bot-item-detail-section">
          <h4>{t("bots.items.detailLinks")}</h4>
          {detail.links.map((link) => (
            <LinkRow key={`${link.kind}:${link.reference}`} link={link} onOpenSession={onOpenSession} />
          ))}
          {/* A wait is part of what hangs off an item: the bot said it would
              come back to this one, and that promise belongs beside the worker
              and the pull request rather than only in the panel's own group. */}
          {waits.map((wait) => (
            <div
              className="bot-item-wait"
              key={wait.id}
              data-bot-item-wait={wait.id}
              data-bot-item-wait-state={botWaitResult(wait) ?? "armed"}
            >
              <span className="bot-item-wait-title">{wait.title}</span>
              <span className="bot-item-wait-trigger">
                {botWaitResult(wait) === null
                  ? botWaitTriggerText(wait, t, i18n.language)
                  : botWaitResultText(wait, t)}
              </span>
            </div>
          ))}
        </section>
      ) : null}

      {detail.questions.length === 0 ? null : (
        <section className="bot-item-detail-section">
          <h4>{t("bots.items.groupNeedsYou")}</h4>
          {detail.questions.map((question) => (
            <div key={question.id} className="bot-items-question" data-bot-item-question={item.number}>
              <p className="bot-items-question-ask">{question.ask}</p>
              {answered[question.id] !== undefined ? (
                <p className="bot-items-question-answer">
                  {t("bots.items.answered", { answer: answered[question.id] })}
                </p>
              ) : (
                <div className="bot-items-question-options">
                  {question.options.map((option, index) => (
                    <button
                      key={option}
                      type="button"
                      className="bot-items-question-option"
                      onClick={() => onAnswer(question.id, option, index)}
                    >
                      <span>{option}</span>
                      {question.recommended === index ? (
                        <span className="bot-items-question-suggested">
                          {t("bots.items.suggested")}
                        </span>
                      ) : null}
                    </button>
                  ))}
                </div>
              )}
            </div>
          ))}
        </section>
      )}

      <section className="bot-item-detail-section">
        <h4>{t("bots.items.detailTimeline")}</h4>
        {detail.timeline.length === 0 ? null : (
          <ol className="bot-item-timeline">
            {detail.timeline.map((event) => (
              <TimelineRow key={event.id} event={event} locale={i18n.language} />
            ))}
          </ol>
        )}
      </section>

      <section className="bot-item-detail-section">
        <h4>{t("bots.items.detailComment")}</h4>
        <input
          className="bot-items-question-input"
          value={comment}
          placeholder={t("bots.items.detailCommentPlaceholder")}
          aria-label={t("bots.items.detailCommentPlaceholder")}
          onChange={(event) => setComment(event.target.value)}
          onKeyDown={(event) => {
            if (event.key !== "Enter") return;
            const text = comment.trim();
            if (!text) return;
            event.preventDefault();
            setComment("");
            onComment(item.number, text);
          }}
        />
      </section>

      {closed ? null : (
        <div className="bot-item-detail-actions">
          {live ? (
            <p className="bot-item-detail-guard">
              {t("bots.items.detailCloseGuard", { tasks: detail.liveTasks.join(", ") })}
            </p>
          ) : null}
          {confirming ? (
            <div className="bot-item-detail-confirm">
              <p>{t("bots.items.detailCancelConfirm", { title: item.title })}</p>
              <input
                className="bot-items-question-input"
                value={reason}
                placeholder={t("bots.items.detailCancelItem")}
                aria-label={t("bots.items.detailCancelItem")}
                onChange={(event) => setReason(event.target.value)}
              />
              <div className="bot-item-detail-buttons">
                <button
                  type="button"
                  className="bot-item-detail-danger"
                  disabled={busy}
                  onClick={async () => {
                    setBusy(true);
                    try {
                      await onClose(item.number, "canceled", reason.trim() || undefined);
                    } finally {
                      setBusy(false);
                      setConfirming(false);
                    }
                  }}
                >
                  {t("bots.items.detailCancelYes")}
                </button>
                <button type="button" className="bot-item-detail-button" onClick={() => setConfirming(false)}>
                  {t("bots.items.detailCancelNo")}
                </button>
              </div>
            </div>
          ) : (
            <button
              type="button"
              className="bot-item-detail-danger"
              onClick={() => setConfirming(true)}
            >
              {t("bots.items.detailCancelItem")}
            </button>
          )}
        </div>
      )}
    </div>
  );
}

function LinkRow({
  link,
  onOpenSession,
}: {
  link: BotItemLink;
  onOpenSession?: (sessionId: string) => void;
}) {
  const { t } = useTranslation();
  if (link.kind === "task") {
    return (
      <div className="bot-item-link" data-bot-item-link="task">
        <span className="bot-item-link-label">
          {t("bots.items.detailLinkWorker")}: {link.taskTitle ?? link.reference}
        </span>
        <span className="bot-item-link-stage">
          {stageWord(link.taskStage ?? "", t)}
        </span>
        {link.taskSessionId && onOpenSession ? (
          <button
            type="button"
            className="bot-item-detail-button"
            onClick={() => onOpenSession(link.taskSessionId as string)}
          >
            {t("bots.items.detailLinkOpen")}
          </button>
        ) : null}
      </div>
    );
  }
  // A pull request or any other URL opens outside: the panel is not a browser,
  // and a link a person cannot copy is worse than one they can open.
  return (
    <div className="bot-item-link" data-bot-item-link={link.kind}>
      <button
        type="button"
        className="bot-item-link-url"
        onClick={() => void api.browserOpenExternal(link.reference)}
      >
        {link.reference}
      </button>
    </div>
  );
}

function TimelineRow({ event, locale }: { event: BotItemEvent; locale: string }) {
  const { t } = useTranslation();
  const kindKey = `bots.items.event${eventKindKey(event.kind)}`;
  return (
    <li className="bot-item-timeline-row" data-bot-item-event-actor={event.actor}
      data-bot-item-event-kind={event.kind}>
      <span className={`bot-item-timeline-actor${actorModifier(event.actor)}`}>
        {t(`bots.items.detailActor${actorKey(event.actor)}`)}
      </span>
      <span className="bot-item-timeline-text">
        <span className="bot-item-timeline-kind">{t(kindKey)}</span>
        <span className="bot-item-timeline-detail">{describeEvent(event, t)}</span>
      </span>
      <span className="bot-item-timeline-time">{shortDateTime(event.createdAt, locale)}</span>
    </li>
  );
}

/**
 * The actor modifier a timeline row carries.
 *
 * Same reason as the panel's dot modifier: the audit reads `className` literals,
 * so the modifier is appended by a function that returns only names the
 * stylesheet paints.
 */
function dotModifier(state: string): string {
  const known = ["needs_you", "working", "waiting", "done", "canceled"];
  return known.includes(state) ? ` bot-items-dot-${state}` : "";
}

function actorModifier(actor: string): string {
  const known = ["person", "host"];
  return known.includes(actor) ? ` bot-item-timeline-actor-${actor}` : "";
}

/**
 * What one timeline event says, in the person's words.
 *
 * A row that read only "Comment" said nothing a person could act on: the words
 * are the point of a timeline. Comments and answers keep their text (two lines of
 * it, so one long comment cannot push the rest of the page away), a stage change
 * names the stage in the app's own vocabulary, and a link shows where it goes.
 */
function describeEvent(
  event: BotItemEvent,
  t: (key: string, options?: Record<string, unknown>) => string,
): string {
  const text = (key: string): string => {
    const value = event.data?.[key];
    return typeof value === "string" ? value : "";
  };
  switch (event.kind) {
    case "comment":
      return text("text");
    case "answer":
      return t("bots.items.timelineAnswered", { answer: text("text") });
    case "status": {
      const to = text("to");
      const note = text("waitingNote");
      const label = statusWord(to, t);
      return note ? t("bots.items.timelineStatusWith", { status: label, note }) : label;
    }
    case "task_stage":
      return t("bots.items.timelineStage", {
        stage: stageWord(text("stage"), t),
        worker: text("taskTitle") || text("taskId"),
      });
    case "link":
      return t("bots.items.timelineLink", { reference: text("reference") });
    case "closed":
    case "closed_forced": {
      const reason = text("reason");
      const forced = event.kind === "closed_forced";
      return reason
        ? t(forced ? "bots.items.timelineClosedForcedWith" : "bots.items.timelineClosedWith", {
            reason,
          })
        : t(forced ? "bots.items.timelineClosedForced" : "bots.items.timelineClosed");
    }
    case "created":
      return t("bots.items.timelineCreated");
    // The host writes this when an item sat in `waiting` for three days with
    // nothing watching it: the bot is being called back, and the row says so in
    // the person's words rather than naming the event.
    case "check_back":
      return t("bots.items.timelineCheckBack");
    default:
      return "";
  }
}

/** A stored status, as the panel's own group words. */
function statusWord(
  status: string,
  t: (key: string, options?: Record<string, unknown>) => string,
): string {
  const known: Record<string, string> = {
    planned: "groupPlanned",
    working: "groupWorking",
    waiting: "groupWaiting",
    needs_you: "groupNeedsYou",
    done: "groupDone",
    canceled: "groupCanceled",
  };
  const key = known[status];
  return key ? t(`bots.items.${key}`) : status;
}

/**
 * A task stage, through the one table that already names stages.
 *
 * Reusing `taskStageLabelKey` is what keeps the timeline and the task card from
 * describing the same stage with two different words.
 */
function stageWord(
  stage: string,
  t: (key: string, options?: Record<string, unknown>) => string,
): string {
  if (!stage) return "";
  return t(taskStageLabelKey(stage as TaskStage));
}

/** `task_stage` → `TaskStage`, so one key naming rule serves every event kind. */
function eventKindKey(kind: string): string {
  const known: Record<string, string> = {
    created: "Created",
    status: "Status",
    comment: "Comment",
    answer: "Answer",
    link: "Link",
    task_stage: "TaskStage",
    closed: "Closed",
    closed_forced: "ClosedForced",
    check_back: "CheckBack",
  };
  return known[kind] ?? "Other";
}

function actorKey(actor: string): string {
  if (actor === "person") return "Person";
  if (actor === "host") return "Host";
  return "Bot";
}

function statusGroup(status: string): string {
  if (status === "needs_you") return "NeedsYou";
  if (status === "working") return "Working";
  if (status === "waiting") return "Waiting";
  if (status === "planned") return "Planned";
  return "Closed";
}

function shortDateTime(at: string, locale: string): string {
  const parsed = new Date(at);
  if (Number.isNaN(parsed.getTime())) return "";
  return parsed.toLocaleString(locale, {
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  });
}
