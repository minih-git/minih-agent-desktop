import type { UiMessage } from "@minih-agent/shared";
import type {
  AssistantActivityItem,
  AssistantTurnEntry,
  AssistantTurnPart,
  TranscriptEntry,
} from "./assistant-turns";
import { isStandaloneRunActivity } from "./assistant-turns";
import { messageContentFacts } from "./transcript-summary";

export function isThinkingActive(message: UiMessage, active: boolean): boolean {
  return active && message.status === "streaming" && !message.content.trim();
}

export function isTurnThinking(
  parts: readonly AssistantTurnPart[],
  active: boolean,
): boolean {
  const latestPart = parts.at(-1);
  const latestActivity =
    latestPart?.kind === "activity" ? latestPart.items.at(-1) : undefined;
  return (
    latestActivity?.kind === "thinking" &&
    isThinkingActive(latestActivity.message, active)
  );
}

export function processContainsMessage(
  parts: readonly AssistantTurnPart[],
  messageId: string,
): boolean {
  return parts.some((part) => {
    if (part.kind === "message") return part.message.id === messageId;
    return part.items.some((item) => {
      if (item.message.id === messageId) return true;
      return (
        item.kind === "tool" &&
        Boolean(item.delegate?.items.some((row) => row.message.id === messageId))
      );
    });
  });
}

/** A `Bash`/run call rendered as its own row outside any process disclosure. */
export type TurnProcessRunSegment = {
  kind: "run";
  key: string;
  item: Extract<AssistantActivityItem, { kind: "tool" }>;
};

/** One chronological chunk of non-run process content between run calls. */
export type TurnProcessBodySegment = {
  kind: "process";
  key: string;
  parts: AssistantTurnPart[];
};

export type TurnProcessSegment = TurnProcessRunSegment | TurnProcessBodySegment;

/**
 * Split one turn's process into the order it renders (ADR
 * turn-process-and-thinking-display).
 *
 * `Bash` and run aliases are pulled out of the process flow entirely: each is
 * its own `run` segment rendered as a standalone row with no process or group
 * ancestor, and adjacent calls stay separate. The remaining tools, thinking,
 * hosted searches and progress text keep their original order and are grouped
 * into `process` chunks between the run calls. Segment parts are the same part
 * objects as the input, so downstream reveal and active-tail identity still
 * hold.
 */
export function segmentTurnProcess(
  parts: readonly AssistantTurnPart[],
): TurnProcessSegment[] {
  const segments: TurnProcessSegment[] = [];
  let pending: AssistantTurnPart[] = [];
  const flushProcess = () => {
    if (pending.length === 0) return;
    const first = pending[0];
    const key =
      first.kind === "activity" ? first.items[0].message.id : first.message.id;
    segments.push({ kind: "process", key, parts: pending });
    pending = [];
  };
  for (const part of parts) {
    if (part.kind === "activity" && part.items.length === 1) {
      const item = part.items[0];
      if (isStandaloneRunActivity(item)) {
        flushProcess();
        segments.push({ kind: "run", key: item.message.id, item });
        continue;
      }
    }
    pending.push(part);
  }
  flushProcess();
  return segments;
}

/**
 * Only a trailing assistant text can be the answer: text followed by tools is
 * progress. The stream carries no final-answer marker, so a live trailing text
 * remains visible until a later activity establishes that it was intermediate.
 * Errors remain outside the disclosure even when more activity follows them.
 */
export function projectTurnProcess(entry: AssistantTurnEntry) {
  const last = entry.parts.at(-1);
  const answer =
    last?.kind === "message" && last.message.content.trim() ? last : undefined;
  const process: AssistantTurnPart[] = [];
  const responses: Extract<AssistantTurnPart, { kind: "message" }>[] = [];
  for (const part of entry.parts) {
    if (part.kind === "message" && (part === answer || part.message.error)) {
      responses.push(part);
    } else {
      process.push(part);
    }
  }
  return { process, responses };
}

/**
 * The part a running turn's process disclosure follows as its live tail.
 *
 * `projectTurnProcess` moves a live trailing assistant text out of the process
 * as the answer, so while the model streams narration no process part owns the
 * turn's tail. The disclosure still has to read as running: the last process
 * part inherits the ownership until later activity takes the tail back, or
 * every narration paragraph folded the process and the next tool call reopened
 * it. A finished turn has no live tail, so it keeps folding as before, and a
 * live reasoning burst the tail already superseded inherits nothing: the header
 * would otherwise keep a "Thinking" state the turn has moved past.
 */
export function processDisclosureActivePart(
  process: readonly AssistantTurnPart[],
  activePart: AssistantTurnPart | undefined,
): AssistantTurnPart | undefined {
  if (!activePart) return undefined;
  if (process.includes(activePart)) return activePart;
  const last = process.at(-1);
  if (!last) return undefined;
  const lastItem = last.kind === "activity" ? last.items.at(-1) : undefined;
  if (lastItem?.kind === "thinking" && isThinkingActive(lastItem.message, true)) {
    return undefined;
  }
  return last;
}

/**
 * Steps a process body renders under the thinking preference.
 *
 * `hideThinking` is `!showThinking`: completed reasoning rows and excerpts are
 * hidden, while the live reasoning indicator still counts as a visible step so
 * a thinking-only process keeps its indicator. The helper counts exactly the
 * parts it is given; Bash and run aliases are segmented out before rendering
 * and never reach a process chunk, so they are never counted here.
 */
export function visibleProcessSteps(
  parts: readonly AssistantTurnPart[],
  hideThinking: boolean,
  active: boolean,
): number {
  let count = 0;
  for (const part of parts) {
    if (part.kind === "message") {
      if (part.message.content.trim()) count += 1;
      continue;
    }
    for (const item of part.items) {
      if (
        item.kind !== "thinking" ||
        !hideThinking ||
        isThinkingActive(item.message, active)
      ) {
        count += 1;
      }
    }
  }
  return count;
}

/** Use recorded message/tool timing for history; elapsed live time is UI-only. */
export function turnProcessTiming(parts: readonly AssistantTurnPart[]) {
  const messages = parts.flatMap((part) =>
    part.kind === "message" ? [part.message] : part.items.map((item) => item.message),
  );
  const starts = messages
    .map((message) => Date.parse(message.createdAt))
    .filter(Number.isFinite);
  if (starts.length === 0) return { startedAt: undefined, endedAt: undefined };
  const startedAt = Math.min(...starts);
  const endedAt = Math.max(
    startedAt,
    ...messages.map((message) => {
      const createdAt = Date.parse(message.createdAt);
      if (!Number.isFinite(createdAt)) return startedAt;
      const duration =
        message.role === "tool" ? message.toolDurationMs : message.responseDurationMs;
      const recordedEnd = Date.parse(message.toolCompletedAt ?? "");
      return Number.isFinite(recordedEnd)
        ? recordedEnd
        : createdAt +
            (typeof duration === "number" && Number.isFinite(duration)
              ? Math.max(0, duration)
              : 0);
    }),
  );
  return { startedAt, endedAt };
}

/**
 * Wall-clock span of a whole turn, for its footer: from the first recorded
 * part to the last recorded end, tool execution and waits included. The summed
 * `responseDurationMs` counts only model streaming time, so a tool-heavy turn
 * would read as far shorter than it ran.
 */
export function turnElapsedMs(parts: readonly AssistantTurnPart[]): number | undefined {
  const { startedAt, endedAt } = turnProcessTiming(parts);
  if (startedAt === undefined || endedAt === undefined) return undefined;
  const elapsed = endedAt - startedAt;
  return elapsed > 0 ? elapsed : undefined;
}

/**
 * Rows a turn footer counts as steps: every tool and hosted-search row, plus
 * reasoning rows only while `Show thinking` is on, so the count matches what
 * the reader can see.
 */
export function visibleStepCount(
  items: readonly AssistantActivityItem[],
  showThinking: boolean,
): number {
  let count = 0;
  for (const item of items) {
    if (item.kind !== "thinking" || showThinking) count += 1;
  }
  return count;
}

/**
 * The narration a folded completed process segment previews under its header:
 * the most recent progress text inside the chunk, like the live tail's ticker.
 * A folded group then says what the model reported, not only how long it took;
 * silent chunks (thinking and tools only) preview nothing. Single line, so the
 * whitespace collapses and the CSS ellipsis handles the rest. Content goes
 * through the cached facts, so streaming deltas never reread historical bodies.
 */
const NARRATION_PREVIEW_MAX_CHARS = 200;

export function processNarrationPreview(
  parts: readonly AssistantTurnPart[],
): string {
  for (let index = parts.length - 1; index >= 0; index -= 1) {
    const part = parts[index];
    if (part.kind !== "message") continue;
    const text = messageContentFacts(part.message).trimmedContent.replace(
      /\s+/g,
      " ",
    );
    if (!text) continue;
    return text.length > NARRATION_PREVIEW_MAX_CHARS
      ? `${text.slice(0, NARRATION_PREVIEW_MAX_CHARS)}…`
      : text;
  }
  return "";
}

/** A row of the turn is still streaming, so the turn has unsettled live work. */
export function turnHasStreamingRows(
  parts: readonly AssistantTurnPart[],
): boolean {
  return parts.some((part) =>
    part.kind === "message"
      ? part.message.status === "streaming"
      : part.items.some((item) => item.message.status === "streaming"),
  );
}

/**
 * The turn a running transcript is driving, when that turn is not the tail
 * entry. Tail position alone cannot identify it: a steering message or a
 * system row may render after the live turn (#1949), while the history list
 * renders every entry as inactive. Walk back like
 * `collectLiveDelegationEntries`, with one deliberate difference: system rows
 * stay inside the run, because a system update can land during a tool call
 * and render after the turn's rows. The last assistant-turn of the current
 * run is live only while it still has streaming rows; an earlier turn left
 * streaming by a crash is outside this run's boundary. A tail assistant-turn
 * reports its own active state, so it yields no history id. `modelSystem`
 * rows never reach this walk: `isVisibleMessage` filters them from the
 * projected entries entirely.
 */
export function liveHistoryTurnId(
  entries: readonly TranscriptEntry[],
  tailEntry?: TranscriptEntry | null,
): string | undefined {
  if (tailEntry?.kind === "assistant-turn") return undefined;
  for (let index = entries.length; index >= 0; index -= 1) {
    const entry = index === entries.length ? (tailEntry ?? undefined) : entries[index];
    if (!entry) continue;
    if (entry.kind === "assistant-turn") {
      return turnHasStreamingRows(entry.parts) ? entry.id : undefined;
    }
    if (entry.kind === "message") {
      const { message } = entry;
      // System rows arrive mid-run and stay inside it, like steering messages.
      if (message.role === "system") continue;
      if (message.role === "user" && message.steering) continue;
      break;
    }
  }
  return undefined;
}
