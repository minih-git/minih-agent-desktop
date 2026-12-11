import type { BotItemsChangedEvent } from "@minih-agent/shared";
import { DESKTOP_PRINCIPAL } from "../agent-host-bridge";
import type { Logger } from "../logger";
import type { RuntimeState } from "./context";
import { createItemMailRunner, type MailBatch } from "./bot-item-mail";
import { workerPermission, type ItemsProject } from "../services/bot-items-tools";

/**
 * The item ledger's Main-side wiring, assembled in one place (ADR
 * bot-home-items-waits §5).
 *
 * `electron/main/index.ts` is the composition root and long enough that another
 * inline block makes the next one harder to find. This module owns the four
 * things Main must do for a bot's items and nothing else:
 *
 * - drain the mail a write owes, and deliver it as the host's own turn;
 * - start a worker: create the task, attach it to the item, run the spec;
 * - decide the dispatch's permission from who started the turn;
 * - announce a change so every open surface re-reads.
 *
 * Everything it needs — the Agent Host, the host RPC, the project list, the role
 * catalog — is passed in, so it never reaches for the composition root's own
 * locals and cannot drift from them.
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
  /** Role names that exist, so a missing definition refuses the dispatch. */
  definitions: () => readonly string[];
  /** Whether one role exists, for the tool's own pre-dispatch check. */
  roleExists: (role: string) => boolean;
  /** The bot's own permission mode, from its profile. */
  botMode: (botSessionId: string) => string;
  /**
   * Who typed the words that produced the current turn.
   *
   * `owner` is a Home Chat message the person wrote; `host` is anything Main
   * started on its own — item mail, the greeting. The dispatch permission is
   * pinned to `ask` for the second kind.
   */
  turnOrigin: (botSessionId: string) => "owner" | "host";
  announce: (event: BotItemsChangedEvent) => void;
  notifyChanged: () => void;
};

/** What `startWorker` answers, and what the `Items` tool hands the model. */
export type StartedWorker = { taskId: string; sessionId: string };

export type BotItemsWiring = {
  /** Drain what the ledger owes. Safe to call after every write. */
  drainMail: () => void;
  /** Await the running drain, for a test or for shutdown. */
  mailSettled: () => Promise<{ delivered: number; settled: number; failed: number }>;
  /** Start a worker for one item, and move the item forward. */
  startWorker: (request: {
    botSessionId: string;
    itemNumber: number;
    /** The item's own row id, which the task row references. */
    itemId: string;
    project: ItemsProject;
    spec: string;
    definition?: string;
    permission: string;
  }) => Promise<StartedWorker>;
  /** The permission this dispatch may run at, given who started the turn. */
  workerPermissionFor: (botSessionId: string, requested: string | undefined) => string;
  /** Whether one role exists. */
  roleExists: (role: string) => boolean;
  /** `host.call`, for the `Items` tool's own reads and writes. */
  call: <T>(method: string, params?: Record<string, unknown>) => Promise<T>;
  /** The existing projects, for the tool's dispatch. */
  projects: () => Promise<readonly ItemsProject[]>;
};

export function createBotItemsWiring(deps: BotItemsWiringDeps): BotItemsWiring {
  const { runtimeState, logger, host } = deps;

  const mail = createItemMailRunner({
    owed: async (limit) => {
      const result = await host.call<{ batches?: MailBatch[] }>("botItems.mail.owed", {
        limit,
      });
      return result.batches ?? [];
    },
    sent: async (eventIds) => {
      const result = await host.call<{ settled?: number }>("botItems.mail.sent", {
        eventIds,
      });
      return result.settled ?? 0;
    },
    startTurn: async ({ sessionId, text, idempotencyKey }) => {
      const bridge = runtimeState.agentHostBridge;
      if (!bridge) throw new Error("Agent runtime unavailable");
      // The message is the host's own input, not the person's: the turn's origin
      // is what tells the dispatch path nothing in it was approved by a human.
      await bridge.agentHost.startTurn(DESKTOP_PRINCIPAL, {
        sessionId,
        admission: "queue",
        idempotencyKey,
        input: { text },
        context: { requestId: `item-mail-${Date.now().toString(36)}` },
      });
    },
    announce: deps.announce,
    log: (message, data) => logger.app("session", "warn", message, { data }),
  });

  return {
    drainMail: () => mail.request(),
    mailSettled: () => mail.settled(),
    call: deps.host.call,
    projects: deps.projects,
    roleExists: (role) => deps.roleExists(role),
    workerPermissionFor: (botSessionId, requested) =>
      workerPermission(requested, deps.botMode(botSessionId), deps.turnOrigin(botSessionId)),
    startWorker: async (request) => {
      const created = await host.call<{
        task?: { id?: string; sessionId?: string };
        session?: { id?: string };
      }>("task.create", {
        employeeSessionId: request.botSessionId,
        title: request.spec.split("\n")[0]?.slice(0, 120) || "Worker",
        origin: "direct",
        projectPath: request.project.path,
        sourceUtterance: request.spec,
        // The item this dispatch serves. Written with the task row, so the close
        // guard and the timeline read it from one place.
        itemId: request.itemId,
        permissionMode: request.permission,
        ...(request.definition ? { workerDefinition: request.definition } : {}),
      });
      const taskId = String(created.task?.id ?? "").trim();
      const sessionId = String(created.task?.sessionId ?? created.session?.id ?? "").trim();
      if (!taskId || !sessionId) {
        throw Object.assign(new Error("the task was created but its row came back empty"), {
          errorCode: "INTERNAL",
        });
      }
      // The ledger hears about the dispatch before the worker's first turn, so a
      // panel that opens in between already shows the worker.
      await host.call("botItems.workerStarted", {
        botSessionId: request.botSessionId,
        number: request.itemNumber,
        taskId,
        taskSessionId: sessionId,
        taskTitle: request.spec.split("\n")[0]?.slice(0, 120) || "Worker",
      });
      deps.announce({ botSessionId: request.botSessionId });
      const bridge = runtimeState.agentHostBridge;
      if (!bridge) throw new Error("Agent runtime unavailable");
      await bridge.queue.push({ sessionId, content: request.spec });
      return { taskId, sessionId };
    },
  };
}
