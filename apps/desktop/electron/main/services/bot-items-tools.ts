import type { LocalToolHandler, LocalToolResult } from "../agent-sidecar";

/**
 * `Items`: a bot's own promise ledger, as a Main-local tool.
 *
 * Every rule lives in host-core — the six states, the close guard, the version
 * gate, the credential detector, which session may answer a question — so this
 * file is argument reading and one host call. A second rule here would be a
 * second set of rules, and the two would drift the first time one changed.
 *
 * Two facts make the boundary trustworthy:
 *
 * - the bot session comes from the sidecar's local-tool context, never from an
 *   argument, so a call cannot name another bot's ledger;
 * - `answer` is absent on purpose. Answering is the person's act, it reaches the
 *   host only over IPC, and a model able to call it would be answering its own
 *   question.
 */

/** How many titles the "no such project" refusal lists. */
const MAX_LISTED_PROJECTS = 30;

/** The tool's own name, spelled as the catalog and the runtime declare it. */
export const ITEMS_TOOL = "Items";

export type ItemsAction =
  | "list"
  | "show"
  | "add"
  | "set"
  | "comment"
  | "link"
  | "done"
  | "cancel"
  | "startWorker";

const ACTIONS: readonly ItemsAction[] = [
  "list",
  "show",
  "add",
  "set",
  "comment",
  "link",
  "done",
  "cancel",
  "startWorker",
];

/** A project the dispatch may name, as the host lists it. */
export type ItemsProject = { id: number; name: string; path: string };

export type ItemsToolDeps = {
  call: <T>(method: string, params?: Record<string, unknown>) => Promise<T>;
  /** The existing projects, by name or path. Never creates one. */
  projects: () => Promise<readonly ItemsProject[]>;
  /**
   * Start a worker: create the task under the project, attach it to the item,
   * then run the spec as the task's first message.
   *
   * Main owns this because a turn has to start in the task's own workspace,
   * which is an Agent Host operation and not a host-core row.
   */
  startWorker: (request: {
    botSessionId: string;
    itemNumber: number;
    /** The item's row id, read from the ledger just before the dispatch. */
    itemId: string;
    project: ItemsProject;
    spec: string;
    definition?: string;
    permission: string;
  }) => Promise<{ taskId: string; sessionId: string }>;
  /** The permission a worker may run at right now, for this bot and this turn. */
  workerPermission: (botSessionId: string, requested: string | undefined) => string;
  /** Role name → whether it exists; a missing definition refuses the dispatch. */
  definitionExists: (name: string) => boolean;
  /** Announce that a bot's ledger changed, so every open surface re-reads. */
  announce: (botSessionId: string) => void;
  log: (message: string, data?: Record<string, unknown>) => void;
};

function failure(errorCode: string, message: string): LocalToolResult {
  return { ok: false, isError: true, errorCode, content: `${errorCode}: ${message}` };
}

function success(content: unknown): LocalToolResult {
  return { ok: true, content };
}

function messageOf(error: unknown): string {
  if (error instanceof Error) return error.message;
  if (typeof error === "string") return error;
  try {
    return JSON.stringify(error) ?? String(error);
  } catch {
    return String(error);
  }
}

/** The `errorCode` a host refusal carries, when it carries one. */
function errorCodeOf(error: unknown): string | undefined {
  if (typeof error === "object" && error !== null) {
    const code = (error as { errorCode?: unknown; code?: unknown }).errorCode;
    if (typeof code === "string") return code;
  }
  const message = messageOf(error);
  const match = /^([A-Z][A-Z0-9_]{3,}):/.exec(message);
  return match?.[1];
}

function record(args: unknown): Record<string, unknown> {
  return (args ?? {}) as Record<string, unknown>;
}

function text(args: Record<string, unknown>, key: string): string | undefined {
  const value = args[key];
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

function count(args: Record<string, unknown>): number | undefined {
  const value = args.number ?? args.item;
  const parsed = typeof value === "number" ? value : Number(value);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : undefined;
}

/**
 * Match a project by name (case-insensitive, exact) or by path (prefix of the
 * project's own path, so `~/Projects/app` and `/Users/x/Projects/app` agree).
 *
 * A near miss is not a match: the tool refuses and lists what exists, because
 * "dispatch into a project that looked close enough" is how a worker ends up in
 * the wrong repository.
 */
export function matchProject(
  projects: readonly ItemsProject[],
  wanted: string,
): ItemsProject | undefined {
  const needle = wanted.trim();
  if (!needle) return undefined;
  const lower = needle.toLowerCase();
  const byName = projects.find((project) => project.name.trim().toLowerCase() === lower);
  if (byName) return byName;
  const cleaned = needle.replace(/\/+$/, "");
  return projects.find((project) => {
    const path = project.path.replace(/\/+$/, "");
    return path === cleaned || path.endsWith(`/${cleaned.replace(/^~\//, "")}`);
  });
}

function projectListMessage(projects: readonly ItemsProject[]): string {
  const shown = projects.slice(0, MAX_LISTED_PROJECTS);
  const names = shown.map((project) => project.name).join(", ");
  const more =
    projects.length > shown.length
      ? ` (${projects.length - shown.length} more exist)`
      : "";
  return `No project matches that name or path. Existing projects: ${names || "none"}${more}.`;
}

export function createItemsTool(deps: ItemsToolDeps): LocalToolHandler {
  return async ({ sessionId, args, signal }) => {
    const input = record(args);
    const action = text(input, "action") as ItemsAction | undefined;
    if (!action || !ACTIONS.includes(action)) {
      return failure(
        "INVALID_ARGUMENT",
        `\`action\` must be one of: ${ACTIONS.join(", ")}.`,
      );
    }
    if (signal.aborted) return failure("ABORTED", "The turn was cancelled.");

    try {
      const result = await run(deps, sessionId, action, input, signal);
      // Every action but `list` and `show` changes the ledger, and the panel that
      // is open right now has no other way to hear about it.
      if (action !== "list" && action !== "show") deps.announce(sessionId);
      return result;
    } catch (error) {
      const code = errorCodeOf(error) ?? "FAILED";
      deps.log("items tool refused", { action, code, message: messageOf(error) });
      return failure(code, messageOf(error));
    }
  };
}

async function run(
  deps: ItemsToolDeps,
  botSessionId: string,
  action: ItemsAction,
  input: Record<string, unknown>,
  signal: AbortSignal,
): Promise<LocalToolResult> {
  switch (action) {
    case "list": {
      const result = await deps.call<Record<string, unknown>>("botItems.list", {
        botSessionId,
        includeClosed: input.includeClosed !== false,
      });
      return success(result);
    }
    case "show": {
      const number = count(input);
      if (!number) return failure("INVALID_ARGUMENT", "`number` is required.");
      return success(await deps.call("botItems.get", { botSessionId, number }));
    }
    case "add": {
      const title = text(input, "title");
      if (!title) return failure("INVALID_ARGUMENT", "`title` is required.");
      const added = await deps.call<{ item?: { number?: number } }>("botItems.add", {
        botSessionId,
        title,
        ...(text(input, "description") ? { description: text(input, "description") } : {}),
        ...(text(input, "doneMeans") ? { doneMeans: text(input, "doneMeans") } : {}),
        ...(text(input, "originSessionId")
          ? { originSessionId: text(input, "originSessionId") }
          : {}),
      });
      return success(added);
    }
    case "set": {
      const number = count(input);
      const expectedVersion = input.expectedVersion;
      if (!number) return failure("INVALID_ARGUMENT", "`number` is required.");
      if (typeof expectedVersion !== "number") {
        return failure(
          "INVALID_ARGUMENT",
          "`expectedVersion` is required: read the item first and send its `version`.",
        );
      }
      return success(
        await deps.call("botItems.set", {
          botSessionId,
          number,
          expectedVersion,
          ...(text(input, "status") ? { status: text(input, "status") } : {}),
          ...(text(input, "waitingNote") ? { waitingNote: text(input, "waitingNote") } : {}),
          ...(text(input, "comment") ? { comment: text(input, "comment") } : {}),
          ...(Array.isArray(input.asks) ? { asks: input.asks } : {}),
        }),
      );
    }
    case "comment": {
      const number = count(input);
      const body = text(input, "text") ?? text(input, "comment");
      if (!number) return failure("INVALID_ARGUMENT", "`number` is required.");
      if (!body) return failure("INVALID_ARGUMENT", "`text` is required.");
      // `actor` is not forwarded: the host reads it from the surface, and this
      // surface is always the bot.
      return success(
        await deps.call("botItems.comment", { botSessionId, number, text: body }),
      );
    }
    case "link": {
      const number = count(input);
      const kind = text(input, "kind");
      const reference = text(input, "ref") ?? text(input, "url");
      if (!number) return failure("INVALID_ARGUMENT", "`number` is required.");
      if (kind !== "pr" && kind !== "url") {
        return failure("INVALID_ARGUMENT", "`kind` must be pr or url.");
      }
      if (!reference) return failure("INVALID_ARGUMENT", "`ref` is required.");
      return success(
        await deps.call("botItems.link", { botSessionId, number, kind, ref: reference }),
      );
    }
    case "done":
    case "cancel": {
      const number = count(input);
      if (!number) return failure("INVALID_ARGUMENT", "`number` is required.");
      return success(
        await deps.call("botItems.close", {
          botSessionId,
          number,
          outcome: action === "done" ? "done" : "canceled",
          ...(text(input, "reason") ? { reason: text(input, "reason") } : {}),
          ...(input.force === true ? { force: true } : {}),
        }),
      );
    }
    case "startWorker": {
      const number = count(input);
      if (!number) return failure("INVALID_ARGUMENT", "`number` is required.");
      const spec = text(input, "spec");
      if (!spec) return failure("INVALID_ARGUMENT", "`spec` is required.");
      const wanted = text(input, "project");
      if (!wanted) return failure("INVALID_ARGUMENT", "`project` is required.");
      if (signal.aborted) return failure("ABORTED", "The turn was cancelled.");
      const projects = await deps.projects();
      const project = matchProject(projects, wanted);
      if (!project) return failure("NOT_FOUND", projectListMessage(projects));
      const definition = text(input, "definition");
      if (definition && !deps.definitionExists(definition)) {
        return failure(
          "NOT_FOUND",
          `No role is named "${definition}". Dispatch without \`definition\`, or name one that exists.`,
        );
      }
      // Read the item first: the dispatch needs its row id, and an item that
      // vanished (or a number that was never one) must refuse before a worker
      // exists rather than after.
      const detail = await deps.call<{ item?: { id?: string } }>("botItems.get", {
        botSessionId,
        number,
      });
      const itemId = String(detail?.item?.id ?? "").trim();
      if (!itemId) {
        return failure("NOT_FOUND", `No item #${number} on this bot.`);
      }
      const started = await deps.startWorker({
        botSessionId,
        itemNumber: number,
        itemId,
        project,
        spec,
        ...(definition ? { definition } : {}),
        permission: deps.workerPermission(botSessionId, text(input, "permission")),
      });
      return success({ ...started });
    }
  }
}

/**
 * The permission a dispatched worker may run at.
 *
 * Two ceilings, and the stricter wins: what the model asked for, and what the
 * bot itself holds. `accept-edits` is the hard cap — a worker opened by a bot is
 * never `auto`, because the person never saw the request that produced it.
 *
 * A turn the host started (item mail, the greeting, slice 3's wake-up) is pinned
 * to `ask`: the person did not type the words that produced this dispatch, so
 * nothing in it may run unattended. Only a turn the owner typed can ask for more,
 * and even then never above the bot's own mode.
 */
export function workerPermission(
  requested: string | undefined,
  botMode: string | undefined,
  origin: "owner" | "host",
): string {
  const order = ["ask", "accept-edits", "auto"] as const;
  const rank = (mode: string | undefined) => {
    const index = order.indexOf((mode ?? "ask") as (typeof order)[number]);
    return index < 0 ? 0 : index;
  };
  if (origin === "host") return "ask";
  const wanted = rank(requested);
  const own = Math.min(rank(botMode), order.indexOf("accept-edits"));
  return order[Math.min(wanted, own)];
}
