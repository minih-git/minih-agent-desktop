/**
 * The wake-up message a host turn delivers, as the transcript reads it (ADR
 * bot-home-items-waits §8).
 *
 * A wake-up is a protocol message between two host components: the host writes
 * what changed, Main hands it to the bot's own session, and the person sees the
 * turn in their bot's chat. The prose half is for the model; the fenced
 * `bot-wake` block beside it is for the person, and it is the only half the
 * renderer parses.
 *
 * Shape lives here, once. `composeWake` in Main and `parseBotWake` in the
 * renderer both speak these types, so the two ends cannot drift: a field the
 * composer writes is a field the card reads, and a block that does not validate
 * is not a card.
 */

/** The fence info string that marks the data block. */
export const BOT_WAKE_FENCE = "bot-wake";

/** The block's own version. A message from another version is not this shape. */
export const BOT_WAKE_VERSION = 1;

/**
 * One item change, as the host wrote it.
 *
 * `kind` says which of the optional fields apply — `task_stage` carries `stage`
 * and `worker`, `answer` carries `ask` and `text`, and so on. Both of those and
 * the rest come from the host's own event row, never from the prose.
 */
export type BotWakeItem = {
  /** The item's number, as the person knows it. */
  number: number;
  title: string;
  /** `answer`, `comment`, `task_stage`, `closed`, `created`, `status`, `link`. */
  kind: string;
  /** Who caused it: `bot`, `person` or `host`. */
  actor?: string;
  text?: string;
  ask?: string;
  stage?: string;
  worker?: string;
  status?: string;
  note?: string;
  kindOfLink?: string;
  reference?: string;
  forced?: boolean;
};

/** Why a wait fired. */
export type BotWakeReason = {
  /** `event`, `deadline` or `expired`. */
  kind: string;
  /** When it fired, in milliseconds since the epoch. */
  at?: number;
  /** The task stage that fired it, for `kind: "event"`. */
  stage?: string;
};

/** One wait that fired, with the instruction the bot wrote for this moment. */
export type BotWakeWait = {
  id: string;
  title: string;
  reason: BotWakeReason;
  prompt: string;
  itemNumber?: number;
};

/** The block's payload. The model is told it is data, and the card renders it. */
export type BotWakeData = {
  version: typeof BOT_WAKE_VERSION;
  items: BotWakeItem[];
  waits: BotWakeWait[];
};

/** A parsed wake-up: the validated block, plus the message it came in. */
export type BotWake = {
  data: BotWakeData;
  /** The message exactly as the bot received it. */
  raw: string;
};

const FENCE = /```bot-wake[ \t]*\r?\n([\s\S]*?)\r?\n```/;

/** A string field, or `undefined`; a present field of another type fails. */
function optionalString(value: unknown): string | undefined | null {
  if (value === undefined || value === null) return undefined;
  return typeof value === "string" ? value : null;
}

function optionalNumber(value: unknown): number | undefined | null {
  if (value === undefined || value === null) return undefined;
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

/** One item line, or `null` when any present field is of the wrong type. */
function readItem(raw: unknown): BotWakeItem | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const row = raw as Record<string, unknown>;
  if (typeof row.number !== "number" || !Number.isInteger(row.number)) return null;
  if (typeof row.title !== "string" || typeof row.kind !== "string") return null;
  const item: BotWakeItem = { number: row.number, title: row.title, kind: row.kind };
  const actor = optionalString(row.actor);
  const text = optionalString(row.text);
  const ask = optionalString(row.ask);
  const stage = optionalString(row.stage);
  const worker = optionalString(row.worker);
  const status = optionalString(row.status);
  const note = optionalString(row.note);
  const kindOfLink = optionalString(row.kindOfLink);
  const reference = optionalString(row.reference);
  if (
    actor === null ||
    text === null ||
    ask === null ||
    stage === null ||
    worker === null ||
    status === null ||
    note === null ||
    kindOfLink === null ||
    reference === null
  ) {
    return null;
  }
  if (row.forced !== undefined && row.forced !== null && typeof row.forced !== "boolean") {
    return null;
  }
  if (actor !== undefined) item.actor = actor;
  if (text !== undefined) item.text = text;
  if (ask !== undefined) item.ask = ask;
  if (stage !== undefined) item.stage = stage;
  if (worker !== undefined) item.worker = worker;
  if (status !== undefined) item.status = status;
  if (note !== undefined) item.note = note;
  if (kindOfLink !== undefined) item.kindOfLink = kindOfLink;
  if (reference !== undefined) item.reference = reference;
  if (row.forced === true) item.forced = true;
  return item;
}

/** One fired wait, or `null` when the block does not describe one. */
function readWait(raw: unknown): BotWakeWait | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const row = raw as Record<string, unknown>;
  if (typeof row.id !== "string" || !row.id) return null;
  if (typeof row.title !== "string") return null;
  if (typeof row.prompt !== "string") return null;
  const reasonRaw = row.reason;
  if (!reasonRaw || typeof reasonRaw !== "object" || Array.isArray(reasonRaw)) return null;
  const reasonRow = reasonRaw as Record<string, unknown>;
  if (typeof reasonRow.kind !== "string" || !reasonRow.kind) return null;
  const at = optionalNumber(reasonRow.at);
  const stage = optionalString(reasonRow.stage);
  if (at === null || stage === null) return null;
  const reason: BotWakeReason = { kind: reasonRow.kind };
  if (at !== undefined) reason.at = at;
  if (stage !== undefined) reason.stage = stage;
  const itemNumber = optionalNumber(row.itemNumber);
  if (
    itemNumber === null ||
    (itemNumber !== undefined && !Number.isInteger(itemNumber))
  ) {
    return null;
  }
  const wait: BotWakeWait = {
    id: row.id,
    title: row.title,
    reason,
    prompt: row.prompt,
  };
  if (itemNumber !== undefined) wait.itemNumber = itemNumber;
  return wait;
}

/**
 * The wake-up block in `text`, or `null` for anything that is not one.
 *
 * Only the fenced block is read. The prose above it is the model's copy of the
 * same facts, and a card derived from prose would be guessing at a sentence
 * that is not a contract; a message whose block is missing, truncated by a
 * later edit, or forged into the wrong shape is simply not a wake-up, and the
 * ordinary prose renderer keeps the row.
 */
export function parseBotWake(text: string): BotWake | null {
  const fence = FENCE.exec(text);
  if (!fence) return null;
  // A model that quotes the block inside its own answer produces a second
  // fence; the data block is the host's and comes last (see `composeWake`).
  const blocks = [...text.matchAll(new RegExp(FENCE.source, "g"))];
  const body = blocks.at(-1)?.[1];
  if (body === undefined) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
  const data = parsed as Record<string, unknown>;
  if (data.version !== BOT_WAKE_VERSION) return null;
  if (!Array.isArray(data.items) || !Array.isArray(data.waits)) return null;
  const items: BotWakeItem[] = [];
  for (const raw of data.items) {
    const item = readItem(raw);
    if (!item) return null;
    items.push(item);
  }
  const waits: BotWakeWait[] = [];
  for (const raw of data.waits) {
    const wait = readWait(raw);
    if (!wait) return null;
    waits.push(wait);
  }
  // An empty block describes no wake-up: the host never composes one, so a
  // block with neither side is a forgery rather than a quiet update.
  if (items.length === 0 && waits.length === 0) return null;
  return { data: { version: BOT_WAKE_VERSION, items, waits }, raw: text };
}
