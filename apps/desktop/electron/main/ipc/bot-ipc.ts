import {
  IPC,
  type BotHomeChangedEvent,
  type BotItemsChangedEvent,
  type BotsChangedEvent,
  type BotWaitsChangedEvent,
  type SessionCollaborationMessage,
  type TaskArchiveResult,
  type TaskCreateResult,
  type TaskDeliveryMergeResult,
  type TaskRelayDetachResult,
  type TaskRelayHandoffResult,
  type TaskReassignResult,
  type TaskView,
} from "@minih-agent/shared";
import type { HostProcess } from "../host-process";
import type { SessionCollaborationService } from "../services/session-collaboration";
import type { IpcRegistrar } from "./types";
import type { TaskChangeAnnouncer } from "../services/task-changes";

/**
 * The item and wait methods the renderer may call.
 *
 * Each one is a read a surface draws or a write a person makes. The delivery
 * ledgers (`mail.*`), the poller's `botWaits.due` and the dispatch
 * (`startWorker`) are Main's own and stay out: a renderer that could settle a
 * delivery would silently drop the bot's mail, and one that could dispatch
 * would bypass the ceiling the host applies inside that call.
 *
 * `botWaits.create` is absent for the same reason `botItems.answer` is the only
 * write a model may not make, read the other way round: arming a wait is the
 * bot's own promise (`Wait` tool), and a panel that could arm one would be
 * promising on the bot's behalf.
 */
export const RENDERER_ITEM_METHODS: ReadonlySet<string> = new Set([
  "botItems.list",
  "botItems.get",
  "botItems.needsYou",
  "botItems.answer",
  "botItems.comment",
  "botItems.close",
  "botWaits.list",
  "botWaits.cancel",
]);

/** Employee, task, relay and notification IPC handlers. */
export function registerBotIpc({
  registrar,
  getHost,
  sendToRenderer,
  sessionCollaboration,
  onTaskArchived,
  tasks,
  startGreeting,
  log,
}: {
  registrar: IpcRegistrar;
  getHost: () => HostProcess | null;
  sendToRenderer: (channel: string, payload: unknown) => void;
  /**
   * The one dispatcher for a confirmed delivery. Confirming only writes the
   * ledger row, so the click also has to start it — through the same path an
   * ordinary send uses, never a second starter.
   */
  sessionCollaboration: SessionCollaborationService;
  /**
   * The one writer of the task channel. Every direction a task can change —
   * this module's own calls, and the delivery settlements `session.collaboration`
   * performs — goes through this same object.
   */
  tasks: TaskChangeAnnouncer;
  /**
   * A task left the open list — archived by the person, or archive-as-cleanup
   * after a merge. The lesson extractor drains what that archive owes; absent,
   * the archive is simply not announced to an extractor.
   */
  onTaskArchived?: () => void;
  /**
   * The greeting turn a created bot starts with, when Main can start one.
   *
   * Injected rather than imported so this module stays a wire: the turn needs the
   * sidecar, the launch resolution, and the durable turn row, all of which belong
   * to the runtime layer. Absent, a created bot simply opens an empty chat.
   */
  startGreeting?: (
    sessionId: string,
  ) => Promise<{ started: true } | { started: false; reason: string }>;
  /** Why a greeting did not start, at `info`: not an error the person must see. */
  log: (level: "info" | "warn", message: string, data?: Record<string, unknown>) => void;
}): void {
  const { handle } = registrar;
  const { announce: announceTask, reconcileStages: reconcileTaskStages } = tasks;
  const host = (): HostProcess => {
    const current = getHost();
    if (!current?.isAvailable()) throw new Error("host unavailable");
    return current;
  };

  handle(IPC.invoke.botList, async () => host().call("bot.list", {}));

  handle(IPC.invoke.botCreate, async (request) => {
    const result = await host().call<{ session?: { id?: string } }>(
      "bot.create",
      (request ?? {}) as Record<string, unknown>,
    );
    const event: BotsChangedEvent = { reason: "created" };
    sendToRenderer(IPC.event.botsChanged, event);
    // A created bot greets on its own (ADR bot-home-items-waits §2.5). The turn
    // is started here rather than by the renderer because it is not the
    // renderer's message: it has no user row, and starting it from Main means a
    // closed window does not decide whether the bot says hello.
    const createdSessionId = result?.session?.id;
    if (createdSessionId && startGreeting) {
      void startGreeting(createdSessionId).then((outcome) => {
        if (!outcome.started) {
          // A greeting that cannot start leaves an empty chat the person can
          // type in, which is a smaller failure than a create that errors after
          // the bot already exists.
          log("info", "bot greeting not started", {
            sessionId: createdSessionId,
            reason: outcome.reason,
          });
        }
      });
    }
    return result;
  });
  /**
   * One bot-home call, forwarded to the host method it names.
   *
   * The method whitelist lives in host-core's own dispatcher, which is the only
   * place that knows what exists; this handler therefore checks the prefix and
   * nothing else. Every write answers the renderer with a `botHomeChanged`
   * event, so any mounted memory panel re-reads rather than keeping a copy that
   * a bot wrote over in the meantime.
   */
  handle(IPC.invoke.botHomeCall, async (request: { botSessionId?: string; method?: string; params?: Record<string, unknown> }) => {
    const method = String(request?.method ?? "").trim();
    const botSessionId = String(request?.botSessionId ?? "").trim();
    if (!method.startsWith("botHome.") || !botSessionId) {
      throw Object.assign(new Error("a bot home call needs botSessionId and a botHome. method"), {
        errorCode: "INVALID_ARGUMENT",
      });
    }
    const result = await host().call(method, {
      ...(request.params ?? {}),
      botSessionId,
    });
    if (!method.endsWith(".read") && !method.endsWith(".list") && !method.endsWith(".ensure")) {
      sendToRenderer(IPC.event.botHomeChanged, { botSessionId } satisfies BotHomeChangedEvent);
      // A SOUL write changes the bot's name line, its profile page and its next
      // prompt, so the roster is refreshed too; a memory write does not.
      if (method.startsWith("botHome.soul") || method.startsWith("botHome.history")) {
        sendToRenderer(IPC.event.botsChanged, { reason: "updated" } satisfies BotsChangedEvent);
      }
    }
    return result;
  });

  /**
   * One item-ledger call, from the five the renderer is allowed to make.
   *
   * It was a prefix forwarder, which meant the renderer could reach
   * `botItems.mail.owed`, `botItems.mail.sent` and `botItems.startWorker` — the
   * host's own delivery and dispatch plumbing. Marking an owed event `sent` from a
   * mis-wired component would swallow the bot's message, so the list is explicit
   * and closed: every entry here is a call a surface actually makes, and
   * `apps/desktop/test/bot-items-renderer-surface.test.mjs` proves the rest are
   * refused.
   *
   * Two facts are this module's own:
   *
   * - `botItems.answer` is reachable *only* here. The `Items` tool has no
   *   `answer` action, and this handler is what the host trusts when it decides a
   *   question may be settled;
   * - every write announces `botItemsChanged`, so a mounted panel, the sidebar
   *   badge and the notification centre all drop the question that was just
   *   answered without a reload.
   */
  handle(IPC.invoke.botItemsCall, async (request: { botSessionId?: string; method?: string; params?: Record<string, unknown> }) => {
    const method = String(request?.method ?? "").trim();
    const botSessionId = String(request?.botSessionId ?? "").trim();
    if (!RENDERER_ITEM_METHODS.has(method) || !botSessionId) {
      throw Object.assign(
        new Error(`the renderer may not call ${method || "an unnamed method"} on a bot's items`),
        { errorCode: "INVALID_ARGUMENT" },
      );
    }
    const params = { ...(request.params ?? {}), botSessionId };
    const result = await host().call(method, params);
    // A wait write answers its own event: the automatic-run group and the item
    // detail both draw waits, and neither re-reads a ledger nothing changed.
    if (method.startsWith("botWaits.")) {
      sendToRenderer(IPC.event.botWaitsChanged, { botSessionId } satisfies BotWaitsChangedEvent);
      return result;
    }
    if (!method.endsWith(".list") && !method.endsWith(".get") && !method.endsWith(".needsYou")) {
      sendToRenderer(IPC.event.botItemsChanged, { botSessionId } satisfies BotItemsChangedEvent);
      // An answer ends the inbox line the notification centre drew, so the badge
      // beside the bell has to re-read as well as the panel.
      if (method === "botItems.answer") {
        sendToRenderer(IPC.event.notificationChanged, { reason: "items.answered" });
      }
    }
    return result;
  });

  handle(IPC.invoke.botUpdate, async (request) => {
    const result = await host().call("bot.update", (request ?? {}) as Record<string, unknown>);
    sendToRenderer(IPC.event.botsChanged, { reason: "updated" } satisfies BotsChangedEvent);
    // Renaming an employee also rewrites its session title, and the renderer
    // only re-reads the session list on this event — the conversation topbar
    // kept showing the old name until something else refreshed it.
    sendToRenderer(IPC.event.sessionsChanged, { reason: "bot.updated" });
    return result;
  });

  handle(IPC.invoke.botDismiss, async (request) => {
    const result = await host().call("bot.dismiss", (request ?? {}) as Record<string, unknown>);
    sendToRenderer(IPC.event.botsChanged, { reason: "dismissed" } satisfies BotsChangedEvent);
    return result;
  });




  // Tasks under an employee (ADR bot-sessions-and-steward §7). Creating one also
  // makes its session, so the renderer opens the session the host returned; the
  // first user message is sent afterwards through the normal send path.
  handle(IPC.invoke.taskCreate, async (request) => {
    const result = (await host().call("task.create", (request ?? {}) as Record<string, unknown>)) as
      TaskCreateResult;
    announceTask(result.task, "created");
    return result;
  });

  handle(IPC.invoke.taskList, async (request) =>
    host().call("task.list", (request ?? {}) as Record<string, unknown>),
  );

  handle(IPC.invoke.taskGet, async (request) =>
    host().call("task.get", (request ?? {}) as Record<string, unknown>),
  );

  handle(IPC.invoke.taskArchive, async (request) => {
    const result = (await host().call("task.archive", (request ?? {}) as Record<string, unknown>)) as
      TaskArchiveResult;
    announceTask(result.task, "archived");
    // The archive owed one lesson extraction; this is the only place that knows
    // a person's click produced it.
    onTaskArchived?.();
    return result;
  });

  // A failed workspace preparation is retried from the task's own header; the
  // host prepares again in the same folder and answers with the row.
  handle(IPC.invoke.taskWorkspaceRetry, async (request) => {
    const result = (await host().call("task.workspace.retry", (request ?? {}) as Record<
      string,
      unknown
    >)) as { task?: TaskView };
    if (result?.task) announceTask(result.task, "stage");
    return result;
  });

  // Start a task again after the startup fence interrupted it (employee mode
  // 0.5 slice 3). The host writes a new delivery from the same mandate; starting
  // it is the same dispatch a confirmed card uses, and the person's click is the
  // authorization that it resumes.
  handle(IPC.invoke.taskRestart, async (request) => {
    const { taskId } = (request ?? {}) as { taskId?: string };
    if (!taskId) throw new Error("taskId is required");
    const result = (await host().call("task.restart", { taskId })) as {
      task?: TaskView;
      delivery?: SessionCollaborationMessage;
    };
    let startError: string | undefined;
    if (result.delivery) {
      try {
        await sessionCollaboration.dispatchConfirmed(result.delivery);
      } catch (error) {
        startError = error instanceof Error ? error.message : String(error);
      }
    }
    if (result.task) announceTask(result.task, "stage");
    await reconcileTaskStages();
    return { task: result.task, ...(startError ? { startError } : {}) };
  });

  // Hand a stuck task's work to another employee. The host writes the new task
  // and the delivery that starts it in one transaction, exactly as `task.restart`
  // does, so this handler only starts that delivery: a second `send` from here
  // would need a turn the client does not have, and the host refuses it.
  handle(IPC.invoke.taskReassign, async (request) => {
    const { taskId, employeeSessionId, reason } = (request ?? {}) as {
      taskId?: string;
      employeeSessionId?: string;
      reason?: string;
    };
    if (!taskId || !employeeSessionId) throw new Error("taskId and employeeSessionId are required");
    const result = (await host().call("task.reassign", {
      taskId,
      employeeSessionId,
      ...(reason ? { reason } : {}),
    })) as TaskReassignResult & { reassignedFrom?: TaskView };
    if (!result.task || !result.reassignedFrom) {
      throw new Error("the host returned an incomplete reassignment");
    }
    let startError: string | undefined;
    if (result.delivery) {
      try {
        await sessionCollaboration.dispatchConfirmed(result.delivery);
      } catch (error) {
        startError = error instanceof Error ? error.message : String(error);
      }
    } else {
      // A task without its delivery is a task nobody starts. Saying so is the
      // whole difference between a person who can retry and a silent no-op.
      startError = "the host returned no delivery for the reassigned task";
    }
    announceTask(result.task, "created");
    await reconcileTaskStages();
    sendToRenderer(IPC.event.botsChanged, { reason: "status" } satisfies BotsChangedEvent);
    return { task: result.task, reassignedFrom: result.reassignedFrom, ...(startError ? { startError } : {}) };
  });

  // The completion card (employee mode 0.5 slice 4b). Accepting is the person's
  // own click and nothing else: the host writes `accepted_at`, which is what
  // takes the task out of the sidebar's count without archiving it.
  handle(IPC.invoke.taskAccept, async (request) => {
    const { taskId } = (request ?? {}) as { taskId?: string };
    if (!taskId) throw new Error("taskId is required");
    const result = (await host().call("task.accept", { taskId })) as { task?: TaskView };
    if (result?.task) announceTask(result.task, "stage");
    return result;
  });

  // What the card shows, read once when it opens and again when the person
  // clicks 刷新. There is no poll: `gh` costs a round trip nobody asked for.
  handle(IPC.invoke.taskDeliveryCheck, async (request) => {
    const { taskId } = (request ?? {}) as { taskId?: string };
    if (!taskId) throw new Error("taskId is required");
    return host().call("task.delivery.check", { taskId });
  });

  // 「接受并合并」: the click is the confirmation, so the host runs its own fixed
  // steps and no permission card interrupts them. A failure comes back as a
  // blocked task rather than as a thrown error, because the person's next
  // action is the blocked card's own 重试.
  handle(IPC.invoke.taskDeliveryMerge, async (request) => {
    const { taskId } = (request ?? {}) as { taskId?: string };
    if (!taskId) throw new Error("taskId is required");
    const result = (await host().call(
      "task.delivery.merge",
      { taskId },
    )) as TaskDeliveryMergeResult;
    if (result?.task) announceTask(result.task, result.merged ? "archived" : "stage");
    // A merge archives the task as its cleanup step, so the lesson extraction it
    // owes is scheduled here too.
    if (result?.merged) onTaskArchived?.();
    await reconcileTaskStages();
    sendToRenderer(IPC.event.botsChanged, { reason: "status" } satisfies BotsChangedEvent);
    return result;
  });

  // Relay between steps (employee mode 0.5 slice 7). 「接受并交给下一棒」 is the
  // person's click on a finished step's card: the host records the handoff and
  // answers with the delivery of the step behind it, which was authorized when
  // that card was confirmed. Starting it is the ordinary dispatch, so a handoff
  // never asks the same person twice.
  handle(IPC.invoke.taskRelayHandoff, async (request) => {
    const { taskId } = (request ?? {}) as { taskId?: string };
    if (!taskId) throw new Error("taskId is required");
    const result = (await host().call("task.relay.handoff", { taskId })) as
      TaskRelayHandoffResult & { deliveries?: SessionCollaborationMessage[] };
    // The delivery of the step that follows this one, if it exists and has not
    // started. A start failure must not undo the handoff: the next step's card
    // shows what happened, and the person can start it from there.
    let startError: string | undefined;
    for (const delivery of result.deliveries ?? []) {
      try {
        await sessionCollaboration.dispatchConfirmed(delivery);
      } catch (error) {
        startError = error instanceof Error ? error.message : String(error);
      }
    }
    if (result?.task) announceTask(result.task, "stage");
    await reconcileTaskStages();
    sendToRenderer(IPC.event.botsChanged, { reason: "status" } satisfies BotsChangedEvent);
    return {
      task: result.task,
      handedOffAt: result.handedOffAt,
      unlocked: result.unlocked ?? [],
      ...(startError ? { startError } : {}),
    } satisfies TaskRelayHandoffResult;
  });

  // 「改从 main 开工」 on a step whose predecessor is gone: the edge is dropped, the
  // workspace is built from the project's own main, and the delivery that was
  // waiting starts again. The person's own decision — nothing here is automatic.
  handle(IPC.invoke.taskRelayDetach, async (request) => {
    const { taskId } = (request ?? {}) as { taskId?: string };
    if (!taskId) throw new Error("taskId is required");
    const result = (await host().call("task.relay.detach", { taskId })) as
      TaskRelayDetachResult & { deliveries?: SessionCollaborationMessage[] };
    let startError: string | undefined;
    for (const delivery of result.deliveries ?? []) {
      try {
        await sessionCollaboration.dispatchConfirmed(delivery);
      } catch (error) {
        startError = error instanceof Error ? error.message : String(error);
      }
    }
    if (result?.task) announceTask(result.task, "stage");
    await reconcileTaskStages();
    sendToRenderer(IPC.event.botsChanged, { reason: "status" } satisfies BotsChangedEvent);
    return { task: result.task, ...(startError ? { startError } : {}) };
  });

  // Which other open tasks in this repository are changing files. A hint the
  // card shows before work starts; it never blocks anything.
  handle(IPC.invoke.taskOverlap, async (request) =>
    host().call("task.overlap", (request ?? {}) as Record<string, unknown>),
  );


}
