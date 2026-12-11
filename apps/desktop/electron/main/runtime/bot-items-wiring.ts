import type { BotItemsChangedEvent } from "@minih-agent/shared";
import { DESKTOP_PRINCIPAL } from "../agent-host-bridge";
import type { Logger } from "../logger";
import type { RuntimeState } from "./context";
import { createWakeRunner, type WakeItemBatch, type WakeWaitBatch } from "./bot-wake";
import type { ItemsProject } from "../services/bot-items-tools";

/**
 * The item ledger's Main-side wiring, assembled in one place (ADR
 * bot-home-items-waits §7).
 *
 * `electron/main/index.ts` is the composition root and long enough that another
 * inline block makes the next one harder to find. This module owns the three
 * things Main must do for a bot's items and nothing else:
 *
 * - drain the mail a write owes, and deliver it as the host's own turn;
 * - start a worker: one `botItems.startWorker` call, then the spec as its turn;
 * - announce a change so every open surface re-reads.
 *
 * It computes no permission and states no origin. The ceiling needs the bot's
 * own mode and the task session's row; the origin is the host's own turn record.
 * Both are the host's, and a copy here would be the second set of rules this
 * change exists to remove.
 */

export type BotItemsWiringDeps = {
  runtimeState: RuntimeState;
  logger: Logger;
  /** `host.call`, as the IPC handlers use it. */
  host: {
    call: <T>(method: string, params?: Record<string, unknown>) => Promise<T>;
  };
  /** The existing projects; the dispatch never creates one. */
  projects: () => Promise<readonly ItemsProject[]>;
  /**
   * The role names a dispatch may name, read fresh for each dispatch.
   *
   * The subagent documents live in the project and the user's settings, which
   * Main is the only reader of; the host validates a name against this list
   * inside the dispatch's own transaction.
   */
  definitions: (projectPath: string) => Promise<readonly string[]>;
  announce: (event: BotItemsChangedEvent) => void;
};

/** What a dispatch answers, and what the `Items` tool hands the model. */
export type StartedWorker = { taskId: string; sessionId: string };

export type BotItemsWiring = {
  /** Drain what the ledger owes. Safe to call after every write. */
  drainMail: () => void;
  /** Await the running drain, for a test or for shutdown. */
  mailSettled: () => Promise<{ delivered: number; settled: number; failed: number }>;
  /** Start a worker for one item: the host's transaction, then the first turn. */
  startWorker: (request: {
    botSessionId: string;
    itemNumber: number;
    project: ItemsProject;
    spec: string;
    definition?: string;
    permission?: string;
  }) => Promise<StartedWorker>;
  /** `host.call`, for the `Items` tool's own reads and writes. */
  call: <T>(method: string, params?: Record<string, unknown>) => Promise<T>;
  /** The existing projects, for the tool's dispatch. */
  projects: () => Promise<readonly ItemsProject[]>;
};

export function createBotItemsWiring(deps: BotItemsWiringDeps): BotItemsWiring {
  const { runtimeState, logger, host } = deps;

  const wake = createWakeRunner({
    owedItems: async (limit) => {
      const result = await host.call<{ batches?: WakeItemBatch[] }>("botItems.mail.owed", {
        limit,
      });
      return result.batches ?? [];
    },
    owedWaits: async (limit) => {
      const result = await host.call<{ batches?: WakeWaitBatch[] }>("botWaits.mail.owed", {
        limit,
      });
      return result.batches ?? [];
    },
    sentItems: async (eventIds) => {
      const result = await host.call<{ settled?: number }>("botItems.mail.sent", {
        eventIds,
      });
      return result.settled ?? 0;
    },
    sentWaits: async (waitIds) => {
      const result = await host.call<{ settled?: number }>("botWaits.mail.sent", {
        ids: waitIds,
      });
      return result.settled ?? 0;
    },

    startTurn: async ({ sessionId, text, idempotencyKey }) => {
      const bridge = runtimeState.agentHostBridge;
      if (!bridge) throw new Error("Agent runtime unavailable");
      // The message is the host's own input, not the person's. `startHostTurn`
      // is the only entry that says so, and the turn row it opens is what pins
      // any dispatch inside this turn to `ask`.
      await bridge.agentHost.startHostTurn(DESKTOP_PRINCIPAL, {
        sessionId,
        admission: "queue",
        idempotencyKey,
        input: { text },
        context: { requestId: `wake-${Date.now().toString(36)}` },
      });
    },
    announce: deps.announce,
    log: (message, data) => logger.app("session", "warn", message, { data }),
  });

  return {
    drainMail: () => wake.request(),
    mailSettled: () => wake.settled(),
    call: deps.host.call,
    projects: deps.projects,
    startWorker: async (request) => {
      const title = request.spec.split("\n")[0]?.slice(0, 120) || "Worker";
      const definitions = await deps.definitions(request.project.path);
      // One call. The host validates the item's ownership and its open state,
      // checks the role name against `definitions`, computes the permission from
      // the bot's own mode and this turn's origin, and creates the task at that
      // permission — all in one transaction, so a failure leaves no orphan task
      // and no orphan link.
      // A `Task` serialises camelCase, so the worker's session is `sessionId`.
      const started = await host.call<{
        task?: { id?: string; sessionId?: string };
        permissionMode?: string;
      }>("botItems.startWorker", {
        botSessionId: request.botSessionId,
        number: request.itemNumber,
        projectPath: request.project.path,
        title,
        spec: request.spec,
        definitions,
        // No origin: the host reads it from the turn row it wrote itself, so a
        // caller cannot claim who typed the words (ADR bot-home-items-waits §7).
        ...(request.definition ? { definition: request.definition } : {}),
        ...(request.permission ? { permission: request.permission } : {}),
      });
      const taskId = String(started.task?.id ?? "").trim();
      const sessionId = String(started.task?.sessionId ?? "").trim();
      if (!taskId || !sessionId) {
        throw Object.assign(new Error("the dispatch answered without a task"), {
          errorCode: "INTERNAL",
        });
      }
      deps.announce({ botSessionId: request.botSessionId });
      const bridge = runtimeState.agentHostBridge;
      if (!bridge) throw new Error("Agent runtime unavailable");
      await bridge.queue.push({ sessionId, content: request.spec });
      return { taskId, sessionId };
    },
  };
}
