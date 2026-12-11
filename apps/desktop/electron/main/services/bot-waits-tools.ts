import { rpcErrorCode } from "@minih-agent/shared";
import type { LocalToolHandler, LocalToolResult } from "../agent-sidecar";

/**
 * `Wait`: a bot's own promise to come back, as a Main-local tool.
 *
 * Every rule is host-core's — the event shapes, the deadline bounds, the fifty
 * armed waits, the credential detector, the item it may name — so this file is
 * argument reading and one host call. The bot session comes from the local-tool
 * context, never from an argument, so a call cannot arm a wait on another bot's
 * ledger.
 */

/** The tool's own name, spelled as the catalog and the runtime declare it. */
export const WAIT_TOOL = "Wait";

const ACTIONS = ["create", "list", "cancel"] as const;
type WaitAction = (typeof ACTIONS)[number];

export type WaitToolDeps = {
  call: <T>(method: string, params?: Record<string, unknown>) => Promise<T>;
  /** The panel that shows Auto-run has no other way to hear about a change. */
  announce: (botSessionId: string) => void;
  log: (message: string, data?: Record<string, unknown>) => void;
};

export function createWaitTool(deps: WaitToolDeps): LocalToolHandler {
  return async ({ sessionId, args, signal }) => {
    const input = (args ?? {}) as Record<string, unknown>;
    const action = text(input, "action") as WaitAction | undefined;
    if (!action || !ACTIONS.includes(action)) {
      return failure("INVALID_ARGUMENT", `\`action\` must be one of: ${ACTIONS.join(", ")}.`);
    }
    if (signal.aborted) return failure("ABORTED", "The turn was cancelled.");

    try {
      const result = await run(deps, sessionId, action, input);
      if (action !== "list") deps.announce(sessionId);
      return result;
    } catch (error) {
      const code = rpcErrorCode(error) ?? "FAILED";
      deps.log("wait tool refused", { action, code, message: messageOf(error) });
      return failure(code, messageOf(error));
    }
  };
}

async function run(
  deps: WaitToolDeps,
  botSessionId: string,
  action: WaitAction,
  input: Record<string, unknown>,
): Promise<LocalToolResult> {
  switch (action) {
    case "list":
      return success(
        await deps.call("botWaits.list", {
          botSessionId,
          includeEnded: input.includeEnded !== false,
        }),
      );
    case "cancel": {
      const id = text(input, "id");
      if (!id) return failure("INVALID_ARGUMENT", "`id` is required: `list` returns it.");
      return success(await deps.call("botWaits.cancel", { botSessionId, id }));
    }
    case "create": {
      const title = text(input, "title");
      const prompt = text(input, "prompt");
      if (!title) return failure("INVALID_ARGUMENT", "`title` is required.");
      if (!prompt) return failure("INVALID_ARGUMENT", "`prompt` is required.");
      const by = text(input, "by");
      const on = input.on && typeof input.on === "object" ? input.on : undefined;
      if (!by && !on) {
        return failure("INVALID_ARGUMENT", "A wait needs `on` (an event) or `by` (a time).");
      }
      const item = count(input, "item");
      return success(
        await deps.call("botWaits.create", {
          botSessionId,
          title,
          prompt,
          ...(by ? { by } : {}),
          ...(on ? { on } : {}),
          ...(item ? { itemNumber: item } : {}),
        }),
      );
    }
  }
}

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

function text(args: Record<string, unknown>, key: string): string | undefined {
  const value = args[key];
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

function count(args: Record<string, unknown>, key: string): number | undefined {
  const value = args[key];
  const parsed = typeof value === "number" ? value : Number(value);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : undefined;
}
