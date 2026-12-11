import type { BotWait, TaskStage } from "@minih-agent/shared";
import { botWaitResult, botWaitTrigger } from "@minih-agent/shared";
import { taskStageLabelKey } from "./bot-task-stage";

/**
 * What a wait is watching, and how it ended, in the app's words.
 *
 * One module for the same reason `bot-task-stage` is one: the automatic-run
 * group and an item's detail both draw waits, and two copies of "任务「…」进入待验收"
 * would drift the moment one of them learned a new stage word.
 */

type Translate = (key: string, options?: Record<string, unknown>) => string;

/**
 * A wait's trigger in the brief's wording.
 *
 * The three shapes are the three the host stores: an event, a deadline, and a
 * wait that ran out of its seven days. A stage is named through the one table
 * that already names stages, so the panel and the timeline agree.
 */
export function botWaitTriggerText(wait: BotWait, t: Translate, locale: string): string {
  const trigger = botWaitTrigger(wait);
  if (trigger.kind === "taskStage") {
    return t("bots.items.autoRunOnStage", {
      stage: trigger.stages.map((stage) => t(taskStageLabelKey(stage as TaskStage))).join("、"),
    });
  }
  const time = shortDateTime(trigger.at, locale);
  if (trigger.kind === "deadline") return t("bots.items.autoRunAt", { time });
  return t("bots.items.autoRunExpires", { time });
}

/** How a wait ended: fired, expired, or cancelled by its owner. */
export function botWaitResultText(wait: BotWait, t: Translate): string {
  const result = botWaitResult(wait);
  if (result === "fired") return t("bots.items.autoRunFired");
  if (result === "cancelled") return t("bots.items.autoRunCancelled");
  return t("bots.items.autoRunExpired");
}

/** Month-day and hour, in the app's own locale (i18n policy §2.6). */
export function shortDateTime(at: number, locale: string): string {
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