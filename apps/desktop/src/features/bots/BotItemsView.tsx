import { useState } from "react";
import { useTranslation } from "react-i18next";
import type {
  BotItemSummary,
  BotNeedsYouQuestion,
  BotNeedsYouTask,
} from "@minih-agent/shared";
import { botItemGroup, botItemLinkSummary } from "@minih-agent/shared";

/**
 * The Home tab of a bot's panel: its item ledger (ADR bot-home-items-waits §5,
 * prototype screen 2's right column and screen 3's detail page).
 *
 * Five groups in the order a person reads them — 等你, 进行中, 等待中, 计划, 最近完成 —
 * and one rule about the first: a question is a card, not a row, because a row
 * would make the person open something to find out what they are being asked.
 *
 * The panel is a view. Every write goes to the host, and the hook re-reads what
 * the host says; nothing here decides whether an answer or a close is allowed.
 */
export function BotItemsView({
  items,
  questions,
  tasks,
  answered,
  loading,
  onOpen,
  onAnswer,
  onOpenTask,
}: {
  items: BotItemSummary[];
  questions: BotNeedsYouQuestion[];
  /** Workers waiting on the person, each opening its own conversation. */
  tasks: BotNeedsYouTask[];
  answered: Record<string, string>;
  loading: boolean;
  onOpen: (number: number) => void;
  onAnswer: (questionId: string, text: string, optionIndex?: number) => void;
  onOpenTask: (sessionId: string) => void;
}) {
  const { t } = useTranslation();
  // Questions already asked by an item row are drawn as cards once, under 等你;
  // a row carries its questions so a card does not need a second read.
  const byGroup = (group: ReturnType<typeof botItemGroup>) =>
    items.filter((item) => botItemGroup(item) === group);

  const groups: Array<{ key: string; label: string; rows: BotItemSummary[] }> = [
    { key: "needsYou", label: t("bots.items.groupNeedsYou"), rows: byGroup("needsYou") },
    { key: "working", label: t("bots.items.groupWorking"), rows: byGroup("working") },
    { key: "waiting", label: t("bots.items.groupWaiting"), rows: byGroup("waiting") },
    { key: "planned", label: t("bots.items.groupPlanned"), rows: byGroup("planned") },
    { key: "closed", label: t("bots.items.groupClosed"), rows: byGroup("closed") },
  ];
  const something = items.length > 0;

  if (loading && !something) {
    return <p className="bot-home-panel-empty">{t("bots.items.loading")}</p>;
  }
  if (!something) {
    return <p className="bot-home-panel-empty">{t("bots.items.empty")}</p>;
  }

  return (
    <div className="bot-items" data-bot-items>
      {groups.map((group) =>
        group.rows.length === 0 ? null : (
          <section key={group.key} className="bot-items-group" data-bot-items-group={group.key}>
            <div className="bot-home-panel-group">
              <span>{group.label}</span>
              <span className="bot-home-panel-count">{group.rows.length}</span>
            </div>
            {group.rows.map((item) => (
              <div key={item.id} className="bot-items-row-wrap">
                <button
                  type="button"
                  className="bot-items-row"
                  data-bot-item-number={item.number}
                  data-bot-item-status={item.status}
                  onClick={() => onOpen(item.number)}
                >
                  <span className={`bot-items-dot${dotModifier(item.status)}`} aria-hidden="true" />
                  {/* The title owns the first line and wraps to at most two: a row
                      whose title is cut to three characters tells nobody which
                      item it is, and these rows are the whole panel. Everything
                      else shares the second line, so no field gets a line of its
                      own and the number never floats beside a truncated word. */}
                  <span className="bot-items-row-title" title={item.title}>
                    {item.title}
                    <span className="bot-items-row-number">#{item.number}</span>
                  </span>
                  <span className="bot-items-row-meta">
                    <span className="bot-items-row-state">{statusLabel(item, t)}</span>
                    <span className="bot-items-row-link">{linkLabel(item, t)}</span>
                    {item.status === "waiting" && item.waitingNote ? (
                      <span className="bot-items-row-note">{item.waitingNote}</span>
                    ) : null}
                    <span className="bot-items-row-time">{shortTime(item.lastActivityAt)}</span>
                  </span>
                </button>
                {group.key === "needsYou"
                  ? item.questions.map((question) => (
                      <QuestionCard
                        key={question.id}
                        itemNumber={item.number}
                        itemTitle={item.title}
                        ask={question.ask}
                        options={question.options}
                        recommended={question.recommended}
                        answeredWith={answered[question.id]}
                        onAnswer={(text, index) => onAnswer(question.id, text, index)}
                      />
                    ))
                  : null}
              </div>
            ))}
          </section>
        ),
      )}
      {/* Workers waiting on the person, each opening its own conversation: the
          completion card lives there, and a panel copy would be a second one. */}
      {tasks.length === 0 ? null : (
        <section className="bot-items-group" data-bot-items-group="tasks">
          <div className="bot-home-panel-group">
            <span>{t("bots.items.groupWorkers")}</span>
            <span className="bot-home-panel-count">{tasks.length}</span>
          </div>
          {tasks.map((task) => (
            <button
              key={task.taskId}
              type="button"
              className="bot-items-row"
              data-bot-item-task={task.taskId}
              onClick={() => onOpenTask(task.taskSessionId)}
            >
              <span className={`bot-items-dot${dotModifier(task.stage.replace("/", "-"))}`} aria-hidden="true" />
              <span className="bot-items-row-title">{task.title}</span>
              <span className="bot-items-row-meta">
                {task.stage === "person/accept"
                  ? t("bots.items.taskAwaitingAccept")
                  : t("bots.items.taskAwaitingAnswer")}
              </span>
            </button>
          ))}
        </section>
      )}
    </div>
  );
}

/**
 * One question, as a card: the question, its options with the recommendation
 * marked, and a free-text field.
 *
 * After an answer the card greys out and shows what was chosen. It does not
 * disappear on the click: the host's re-read removes it, and a card that vanished
 * before the write landed would leave the person unsure whether they had
 * answered.
 */
function QuestionCard({
  itemNumber,
  itemTitle,
  ask,
  options,
  recommended,
  answeredWith,
  onAnswer,
}: {
  itemNumber: number;
  itemTitle: string;
  ask: string;
  options: string[];
  recommended?: number;
  answeredWith?: string;
  onAnswer: (text: string, optionIndex?: number) => void;
}) {
  const { t } = useTranslation();
  const [draft, setDraft] = useState("");
  const settled = answeredWith !== undefined;

  return (
    <div
      className={settled ? "bot-items-question bot-items-question-answered" : "bot-items-question"}
      data-bot-item-question={itemNumber}
      data-answered={settled ? "true" : "false"}
    >
      <p className="bot-items-question-context">
        {t("bots.items.questionOn", { number: itemNumber, title: itemTitle })}
      </p>
      <p className="bot-items-question-ask">{ask}</p>
      {settled ? (
        <p className="bot-items-question-answer">
          {t("bots.items.answered", { answer: answeredWith })}
        </p>
      ) : (
        <>
          {options.length > 0 ? (
            <div className="bot-items-question-options">
              {options.map((option, index) => (
                <button
                  key={option}
                  type="button"
                  className="bot-items-question-option"
                  onClick={() => onAnswer(option, index)}
                >
                  <span>{option}</span>
                  {recommended === index ? (
                    <span className="bot-items-question-suggested">{t("bots.items.suggested")}</span>
                  ) : null}
                </button>
              ))}
            </div>
          ) : null}
          <input
            className="bot-items-question-input"
            value={draft}
            placeholder={t("bots.items.answerPlaceholder")}
            aria-label={t("bots.items.answerPlaceholder")}
            onChange={(event) => setDraft(event.target.value)}
            onKeyDown={(event) => {
              if (event.key !== "Enter") return;
              const text = draft.trim();
              if (!text) return;
              event.preventDefault();
              setDraft("");
              onAnswer(text);
            }}
          />
        </>
      )}
    </div>
  );
}

/**
 * The status modifier a dot carries.
 *
 * A function rather than a template suffix because the stylesheet audit reads
 * `className` literals: `bot-items-dot-${status}` would leave the fragment
 * `bot-items-dot-` behind and report a class no rule can paint.
 */
function dotModifier(state: string): string {
  const known = ["needs_you", "working", "waiting", "done", "canceled", "person-accept", "person-answer"];
  return known.includes(state) ? ` bot-items-dot-${state}` : "";
}

/** The one-line summary beside a row's title: its worker, its PR, or nothing. */
function linkLabel(item: BotItemSummary, t: (key: string, options?: Record<string, unknown>) => string) {
  const link = botItemLinkSummary(item);
  if (!link) return t("bots.items.noLink");
  if (link.kind === "task") return t("bots.items.linkWorker", { title: link.label });
  if (link.kind === "pr") return t("bots.items.linkPullRequest");
  return t("bots.items.linkUrl");
}

/** Month-day and hour, in the app's own locale (i18n policy §2.6). */
/** The row's status word, which the group header alone cannot supply. */
function statusLabel(
  item: BotItemSummary,
  t: (key: string, options?: Record<string, unknown>) => string,
): string {
  const group = botItemGroup(item);
  const key = group === "closed" ? (item.status === "canceled" ? "groupCanceled" : "groupDone") : `group${group[0].toUpperCase()}${group.slice(1)}`;
  return t(`bots.items.${key}`);
}

function shortTime(at: string): string {
  const parsed = new Date(at);
  if (Number.isNaN(parsed.getTime())) return "";
  return parsed.toLocaleString(undefined, {
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  });
}
