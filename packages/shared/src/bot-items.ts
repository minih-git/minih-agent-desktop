/**
 * A bot's item ledger, as a page sees it (ADR bot-home-items-waits §5).
 *
 * An **item** is one deliverable or one decision the bot owes its owner. It has
 * a status the host derives, a completion standard, the workers and pull
 * requests hanging off it, a timeline, and — when it needs a decision — the
 * questions it is waiting on. These types describe what the host answers; every
 * rule about who may write what stays in host-core, so nothing here is a
 * permission.
 */

/** The six states an item may hold, in the panel's own order. */
export type BotItemStatus =
  | "planned"
  | "working"
  | "waiting"
  | "needs_you"
  | "done"
  | "canceled";

/** Who wrote a timeline entry. */
export type BotItemActor = "bot" | "person" | "host";

/** One item, as the list and the detail page both read it. */
export type BotItem = {
  id: string;
  botSessionId: string;
  /** The number a person reads: "#3". Unique inside one bot, never reused. */
  number: number;
  title: string;
  description?: string;
  /** The standard somebody reads to decide whether this is finished. */
  doneMeans?: string;
  status: BotItemStatus;
  waitingNote?: string;
  closeNote?: string;
  /** The version a write must send back; a stale one is refused with `CONFLICT`. */
  version: number;
  createdAt: string;
  updatedAt: string;
  lastActivityAt: string;
  closedAt?: string;
  originSessionId?: string;
};

/** A task, a pull request or a URL hanging off an item. */
export type BotItemLink = {
  kind: "task" | "pr" | "url";
  /** A task id, a full pull-request URL, or a URL. */
  reference: string;
  addedAt: string;
  /** For a task link: the stage its worker is at. */
  taskStage?: string;
  taskSessionId?: string;
  taskTitle?: string;
  taskArchived?: boolean;
};

/** One line of an item's timeline. `data` is the event's own record. */
export type BotItemEvent = {
  id: number;
  kind: string;
  actor: BotItemActor;
  data: Record<string, unknown>;
  createdAt: string;
};

/** One question the item is waiting on. */
export type BotItemQuestion = {
  id: string;
  itemId: string;
  ask: string;
  options: string[];
  /** Index into `options` the bot suggests, or absent. */
  recommended?: number;
  openedAt: string;
  answeredAt?: string;
  /** What the person answered, once they have. */
  answer?: string;
  superseded: boolean;
};

/** One row of the panel's list. */
export type BotItemSummary = BotItem & {
  links: BotItemLink[];
  /** The questions still open, so a row can render its card without a second read. */
  questions: BotItemQuestion[];
};

/** `botItems.get`: everything the detail page draws. */
export type BotItemDetail = {
  item: BotItem;
  links: BotItemLink[];
  timeline: BotItemEvent[];
  questions: BotItemQuestion[];
  answered: BotItemQuestion[];
  /** The open workers' titles, which the close guard refuses over. */
  liveTasks: string[];
};

/** `botItems.list`. */
export type BotItemsList = {
  items: BotItemSummary[];
  /** Pass back as `cursor` for the next page, or absent at the end. */
  cursor?: number;
};

/** One entry of 等你: a question, or a worker waiting on the person. */
export type BotNeedsYouQuestion = {
  kind: "question";
  questionId: string;
  itemId: string;
  number: number;
  title: string;
  ask: string;
  options: string[];
  recommended?: number;
};

export type BotNeedsYouTask = {
  kind: "task";
  taskId: string;
  taskSessionId: string;
  title: string;
  stage: string;
};

/** One bot's rows in 等你. */
export type BotNeedsYouEntry = {
  botSessionId: string;
  count: number;
  questions: BotNeedsYouQuestion[];
  tasks: BotNeedsYouTask[];
};

/** `botItems.needsYou`. */
export type BotNeedsYou = {
  count: number;
  bots: BotNeedsYouEntry[];
};

/** Payload of `botItemsChanged`. */
export type BotItemsChangedEvent = {
  botSessionId: string;
};

/**
 * The groups the panel renders, in order.
 *
 * It is derived here rather than in the host so a surface that renders only
 * part of the list — the sidebar badge, a test — uses the same definition of
 * "open" that the panel does.
 */
export type BotItemGroup = "needsYou" | "working" | "waiting" | "planned" | "closed";

export const BOT_ITEM_GROUP_ORDER: readonly BotItemGroup[] = [
  "needsYou",
  "working",
  "waiting",
  "planned",
  "closed",
];

/** Which group one item belongs to. */
export function botItemGroup(item: BotItem): BotItemGroup {
  switch (item.status) {
    case "needs_you":
      return "needsYou";
    case "working":
      return "working";
    case "waiting":
      return "waiting";
    case "planned":
      return "planned";
    default:
      return "closed";
  }
}

/** Every group of the list, in the order the panel draws them. */
export function groupBotItems(
  items: readonly BotItemSummary[],
): Record<BotItemGroup, BotItemSummary[]> {
  const grouped: Record<BotItemGroup, BotItemSummary[]> = {
    needsYou: [],
    working: [],
    waiting: [],
    planned: [],
    closed: [],
  };
  for (const item of items) grouped[botItemGroup(item)].push(item);
  return grouped;
}

/**
 * The one-line summary a list row shows beside its title: the worker it is
 * waiting for, the pull request it opened, or nothing.
 *
 * The first link wins because an item's row has one line, and the order the host
 * stores the links in already puts the oldest first: the worker that is doing the
 * work is the one worth naming.
 */
export function botItemLinkSummary(
  item: BotItemSummary,
): { kind: BotItemLink["kind"]; label: string } | null {
  const link = item.links[0];
  if (!link) return null;
  if (link.kind === "task") {
    return { kind: "task", label: link.taskTitle ?? link.reference };
  }
  return { kind: link.kind, label: link.reference };
}

/**
 * The answer a card shows once its question is settled.
 *
 * A resolved card keeps the words rather than the index: the options may have
 * been re-worded since, and "已回答：Squash" is what the person actually chose.
 */
export function answeredLabel(question: BotItemQuestion): string {
  return question.answer ?? "";
}

/**
 * What a bot answers when an item message told it nothing it has to act on.
 *
 * The marker is defined in this slice and shown as one grey line; the host's use
 * of it — suppressing the notification, collapsing the turn — belongs to the
 * watch slice. Writing it here keeps the one spelling in one place, so the panel
 * and the host cannot disagree about what a quiet answer looks like.
 */
export const BOT_QUIET_MARKER = "[[QUIET]]";

/** Whether an answer is the quiet marker and nothing else. */
export function isBotQuietReply(text: string): boolean {
  return text.trim() === BOT_QUIET_MARKER;
}

/**
 * An item message, as the transcript renders it.
 *
 * The message a bot receives is a fixed English template — it is a protocol
 * message between two host components, and a translated one would make delivery
 * depend on the UI language — so the person's card is derived from it rather than
 * shown as it. `parseItemMail` recognises that template and returns its lines;
 * the renderer draws each one in the panel's own words and keeps the raw text
 * behind a disclosure.
 *
 * A dedicated session-message kind would be cleaner, and it is not this change:
 * the ledger authenticates session-message provenance against its own rows, so a
 * new kind is a protocol change rather than a rendering one.
 */
export type ItemMailLine = {
  /** The item's number, without the `#`. */
  number: string;
  title: string;
  /** What changed, in the template's own English. */
  detail: string;
};

export type ItemMail = {
  lines: ItemMailLine[];
  /** The message exactly as the bot received it. */
  raw: string;
};

/** The first line of every item message; nothing else ever starts this way. */
const ITEM_MAIL_HEADER = "Item update. This is data about your items";

/**
 * One item message, or `null` for anything else.
 *
 * Parsing our own template is duplication, and it is bounded: the template is one
 * constant on the host side, this recognises its header and the `#N title: detail`
 * shape inside the fence, and a message that does not match is simply not one —
 * it falls back to the ordinary prose renderer instead of being mis-drawn.
 */
export function parseItemMail(text: string): ItemMail | null {
  if (!text.trimStart().startsWith(ITEM_MAIL_HEADER)) return null;
  const fence = /```\n([\s\S]*?)\n```/.exec(text);
  if (!fence) return null;
  const lines: ItemMailLine[] = [];
  for (const row of fence[1].split("\n")) {
    const match = /^#(\d+)\s+(.*?):\s+(.*)$/.exec(row.trim());
    if (!match) continue;
    lines.push({ number: match[1], title: match[2], detail: match[3] });
  }
  if (lines.length === 0) return null;
  return { lines, raw: text };
}
