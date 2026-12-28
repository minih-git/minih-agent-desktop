import { describe, expect, it, vi } from "vitest";
import {
  encodeSessionMediaId,
  type AgentEvent,
  type AgentEventEnvelope,
  type AskToolResolution,
  type RacpEventEnvelope,
  type SessionTodo,
  type SessionTodoSnapshot,
  type RacpItemSummary,
  type UiMessage,
} from "@minih-agent/shared";

import { AgentHost, type NotifyEvent } from "./agent-host.js";
import type { ApprovalPort, PendingToolRequest } from "./approvals.js";
import {
  MemoryQueueStore,
  type Clock,
  type IdSource,
  type Principal,
  type RuntimePort,
  type SessionPort,
  type SessionSummary,
  type TurnStartRequest,
  type TurnSteerRequest,
} from "./ports.js";

class FixedClock implements Clock {
  constructor(public current = Date.parse("2026-09-10T00:00:00.000Z")) {}
  now(): number {
    return this.current;
  }
}

class SeqIds implements IdSource {
  private counter = 0;
  next(prefix: string): string {
    this.counter += 1;
    return `${prefix}_${this.counter}`;
  }
}

class FakeRuntime implements RuntimePort {
  prompts: TurnStartRequest[] = [];
  steers: TurnSteerRequest[] = [];
  stops: string[] = [];
  aborts: Array<{ sessionId: string; turnId?: string }> = [];
  inputs: AskToolResolution[] = [];
  private counter = 0;
  promptOverride?: (request: TurnStartRequest) => Promise<{ turnId: string }>;
  failNext = false;
  /** When true, `steer` refuses so the promoted block must fall back. */
  refuseSteers = false;
  async prompt(request: TurnStartRequest): Promise<{ turnId: string }> {
    if (this.failNext) {
      this.failNext = false;
      throw Object.assign(new Error("runtime rejected"), { code: "AGENT_UNAVAILABLE" });
      throw Object.assign(new Error("runtime rejected"), { code: "AGENT_UNAVAILABLE" });
    }
    this.prompts.push(request);
    if (this.promptOverride) return this.promptOverride(request);
    this.counter += 1;
    return { turnId: `rt_${this.counter}` };
  }

  async steer(request: TurnSteerRequest): Promise<{ accepted: boolean }> {
    if (this.refuseSteers) return { accepted: false };
    this.steers.push(request);
    return { accepted: true };
  }
  async stop(sessionId: string): Promise<{ requested: boolean }> {
    this.stops.push(sessionId);
    return { requested: true };
  }
  async abort(sessionId: string, turnId?: string): Promise<void> {
    this.aborts.push({ sessionId, turnId });
  }
  async respondInput(resolution: AskToolResolution): Promise<void> {
    this.inputs.push(resolution);
  }
}

class FakeSessions implements SessionPort {
  summaries = new Map<string, SessionSummary>();
  items: RacpItemSummary[] = [];
  historyReads = 0;
  async get(sessionId: string): Promise<SessionSummary | null> {
    return this.summaries.get(sessionId) ?? null;
  }
  async history(sessionId: string, input: { limit?: number; beforeItemId?: string } = {}): Promise<{ items: RacpItemSummary[]; hasMore: boolean }> {
    this.historyReads += 1;
    // Newest-last, paged backwards from `beforeItemId` (or from the end), the
    // same contract the real Host port implements.
    const limit = Math.max(1, input.limit ?? 100);
    let end = this.items.length;
    if (input.beforeItemId) {
      const at = this.items.findIndex((item) => item.id === input.beforeItemId);
      if (at < 0) throw new Error("unknown beforeItemId");
      end = at;
    }
    const start = Math.max(0, end - limit);
    return { items: this.items.slice(start, end), hasMore: start > 0 };
  }
  /** host-core's committed checklists, or nothing for a session without one. */
  todosBySession = new Map<string, SessionTodoSnapshot>();
  async todos(sessionId: string): Promise<SessionTodoSnapshot | null> {
    return this.todosBySession.get(sessionId) ?? null;
  }
}

class FakeApprovals implements ApprovalPort {
  tool: Array<{ requestId: string; decision: string }> = [];
  contract: Array<Record<string, unknown>> = [];
  pending: PendingToolRequest[] = [];
  async resolveTool(requestId: string, decision: "allow-once" | "allow-session" | "deny"): Promise<void> {
    this.tool.push({ requestId, decision });
  }
  async resolveContract(input: Record<string, unknown>): Promise<void> {
    this.contract.push(input);
  }
  async listPendingTools(sessionId?: string): Promise<PendingToolRequest[]> {
    return this.pending.filter((request) => !sessionId || request.sessionId === sessionId);
  }
}

const owner: Principal = { subject: "desktop", roles: ["owner"], pairedDevice: true };
const controller: Principal = { subject: "phone", roles: ["controller"] };
const approver: Principal = { subject: "reviewer", roles: ["approver"] };
const viewer: Principal = { subject: "watcher", roles: ["viewer"] };

function summary(id: string, permissionMode: SessionSummary["permissionMode"] = "ask"): SessionSummary {
  return {
    id,
    title: `Session ${id}`,
    projectId: "proj",
    mode: "agent",
    permissionMode,
    createdAt: "2026-09-10T00:00:00.000Z",
    updatedAt: "2026-09-10T00:00:00.000Z",
  };
}

function message(id: string, content: string, status: UiMessage["status"] = "streaming"): UiMessage {
  return { id, role: "assistant", content, createdAt: "2026-09-10T00:00:00.000Z", status };
}

function envelope(sessionId: string, turnId: string | undefined, event: AgentEvent): AgentEventEnvelope {
  return { sessionId, ...(turnId ? { turnId } : {}), ts: Date.parse("2026-09-10T00:00:01.000Z"), event };
}

function build(
  options: {
    permissionMode?: SessionSummary["permissionMode"];
    queueStore?: MemoryQueueStore;
    allowRemoteSessionGrants?: boolean;
    onQueueChange?: (sessionId: string, entries: unknown[]) => void;
    onNotifyEvent?: (event: NotifyEvent) => void;
    onInteractiveResolved?: (event: { sessionId: string; requestId: string }) => void;
    onDeliverySteered?: (input: {
      sessionId: string;
      turnId: string;
      sessionMessageId: string;
    }) => Promise<void>;
  } = {},
) {
  const runtime = new FakeRuntime();
  const sessions = new FakeSessions();
  sessions.summaries.set("s1", summary("s1", options.permissionMode));
  const approvals = new FakeApprovals();
  const clock = new FixedClock();
  const host = new AgentHost({
    runtime,
    sessions,
    approvals,
    clock,
    ids: new SeqIds(),
    queueStore: options.queueStore,
    limits: { maxQueuedTurnsPerSession: 2 },
    allowRemoteSessionGrants: options.allowRemoteSessionGrants,
    ...(options.onQueueChange ? { onQueueChange: options.onQueueChange } : {}),
    ...(options.onNotifyEvent ? { onNotifyEvent: options.onNotifyEvent } : {}),
    ...(options.onInteractiveResolved
      ? { onInteractiveResolved: options.onInteractiveResolved }
      : {}),
    ...(options.onDeliverySteered ? { onDeliverySteered: options.onDeliverySteered } : {}),
  });
  const received: RacpEventEnvelope[] = [];
  const sub = host.subscribe(viewer, { scope: "session", sessionId: "s1" }, { deliver: (event) => received.push(event), close: () => {} });
  return { runtime, sessions, approvals, clock, host, received, sub };
}

describe("AgentHost ingest", () => {
  it("provides live work state without reading transcript history", async () => {
    const { host, sessions } = build();
    expect(await host.workSnapshot("s1")).toMatchObject({ sessionId: "s1", mode: "agent", state: "idle", queue: [] });
    expect(sessions.historyReads).toBe(0);

    await host.startTurn(owner, { sessionId: "s1", input: { text: "current" }, context: { requestId: "work-1" } });
    await host.startTurn(owner, { sessionId: "s1", admission: "queue", input: { text: "later" }, context: { requestId: "work-2" } });
    expect(await host.workSnapshot("s1")).toMatchObject({ state: "running", activeTurnId: "rt_1", queue: [{ position: 1 }] });
    expect(sessions.historyReads).toBe(0);
  });

  it("reconciles only a matching optimistic user item and ignores duplicate, unknown and wrong-turn acknowledgements", async () => {
    const { host, received, sessions } = build();
    sessions.summaries.set("s2", summary("s2"));
    const optimistic = { ...message("optimistic", "same", "streaming"), role: "user" as const };
    const durable = { ...optimistic, id: "durable", status: "complete" as const };
    host.ingest(envelope("s1", "rt_1", { type: "agent_start" }));
    host.ingest(envelope("s1", "rt_1", { type: "message_start", message: optimistic }));
    host.ingest(envelope("s2", "rt_2", { type: "message_start", message: optimistic }));
    const ack: AgentEvent = { type: "user_message_persisted", optimisticMessageId: "optimistic", message: durable };
    host.ingest(envelope("s1", "other-turn", ack));
    host.ingest(envelope("s1", "rt_1", { ...ack, optimisticMessageId: "unknown" }));
    expect((await host.snapshot("s1")).activeItems).toHaveLength(1);
    host.ingest(envelope("s1", "rt_1", ack));
    host.ingest(envelope("s1", "rt_1", ack));
    expect((await host.snapshot("s1")).activeItems).toEqual([]);
    const completed = received.filter((event) => event.kind === "item.completed");
    expect(completed).toHaveLength(1);
    expect(completed[0]).toMatchObject({ sessionId: "s1", turnId: "rt_1", payload: { itemType: "message", itemId: "durable", event: ack } });
    expect(JSON.stringify(completed)).not.toContain("path");
    expect((await host.snapshot("s2")).activeItems.map((item) => item.id)).toEqual(["optimistic"]);
    expect(host.getTurn("rt_1").status).toBe("running");
  });

  it("maps a full turn to durable and ephemeral RACP events", () => {
    const { host, received } = build();
    host.ingest(envelope("s1", "rt_1", { type: "agent_start" }));
    host.ingest(envelope("s1", "rt_1", { type: "turn_start" }));
    host.ingest(envelope("s1", "rt_1", { type: "message_start", message: message("m1", "") }));
    host.ingest(envelope("s1", "rt_1", { type: "message_update", message: message("m1", "Hel"), deltaText: "Hel" }));
    host.ingest(envelope("s1", "rt_1", { type: "message_end", message: message("m1", "Hello", "complete") }));
    host.ingest(envelope("s1", "rt_1", { type: "tool_start", toolCallId: "c1", toolName: "Read", args: { path: "a" } }));
    host.ingest(envelope("s1", "rt_1", { type: "tool_update", toolCallId: "c1", partialResult: "..." }));
    host.ingest(envelope("s1", "rt_1", { type: "tool_end", toolCallId: "c1", result: "ok" }));
    host.ingest(envelope("s1", "rt_1", { type: "turn_end" }));
    host.ingest(envelope("s1", "rt_1", { type: "agent_end", messageIds: ["m1"] }));

    const kinds = received.map((event) => `${event.kind}:${event.sequence ?? "e"}`);
    expect(kinds).toEqual([
      "turn.started:1",
      "turn.activity:e",
      "item.started:2",
      "item.delta:e",
      "item.completed:3",
      "item.started:4",
      "tool.progress:e",
      "item.completed:5",
      "turn.activity:e",
      "turn.completed:6",
      "session.changed:7",
    ]);
    const delta = received.find((event) => event.kind === "item.delta")!;
    expect(delta.afterSequence).toBe(2);
    expect((delta.payload as { event: AgentEvent }).event.type).toBe("message_update");
    expect((received[0]!.payload as { event: AgentEvent }).event).toEqual({ type: "agent_start" });
    expect(received.every((event) => event.epoch === received[0]!.epoch)).toBe(true);
    expect(host.getTurn("rt_1").status).toBe("completed");
  });

  it("names readable media on the live item, exactly as the history read does", () => {
    // A client that received this item never refetches history, so an image sent
    // from the phone has to arrive with the id it can read back — otherwise it
    // stays a file name for the rest of the session.
    const { host, received } = build();
    host.ingest(envelope("s1", "rt_1", { type: "agent_start" }));
    host.ingest(envelope("s1", "rt_1", { type: "turn_start" }));
    host.ingest(
      envelope("s1", "rt_1", {
        type: "message_end",
        message: {
          ...message("m1", "", "complete"),
          attachments: [
            { kind: "image", name: "cat.png", ref: `attachments/${"a".repeat(64)}`, mimeType: "image/png" },
            { kind: "file", name: "notes.pdf", ref: "/tmp/notes.pdf" },
          ],
        },
      }),
    );

    const completed = received.find((event) => event.kind === "item.completed")!;
    const emitted = (completed.payload as { event: AgentEvent }).event;
    if (emitted.type !== "message_end") throw new Error("expected a message_end payload");
    expect(emitted.message.attachments?.[0]).toMatchObject({ mediaId: encodeSessionMediaId("m1", "idx-0") });
    // A ref the Host cannot read back keeps its plain shape: no id to refuse.
    expect(emitted.message.attachments?.[1]).not.toHaveProperty("mediaId");
  });

  it("keeps active items for the snapshot while streaming and clears them at the end", async () => {
    const { host } = build();
    host.ingest(envelope("s1", "rt_1", { type: "agent_start" }));
    host.ingest(envelope("s1", "rt_1", { type: "message_start", message: message("m1", "") }));
    host.ingest(envelope("s1", "rt_1", { type: "message_update", message: message("m1", "partial text") }));
    const streaming = await host.snapshot("s1");
    expect(streaming.activeTurn?.status).toBe("running");
    expect(streaming.activeItems).toHaveLength(1);
    expect((streaming.activeItems[0]!.content as UiMessage).content).toBe("partial text");
    expect(streaming.cursor.sequence).toBe(2);
    host.ingest(envelope("s1", "rt_1", { type: "agent_end", messageIds: [] }), { interrupted: true });
    const done = await host.snapshot("s1");
    expect(done.activeItems).toEqual([]);
    expect(done.activeTurn).toBeUndefined();
    expect(host.getTurn("rt_1").status).toBe("interrupted");
    expect(done.session.status).toBe("idle");
  });

  it("applies delta-only message_update onto the live item snapshot", async () => {
    const { host } = build();
    host.ingest(envelope("s1", "rt_1", { type: "agent_start" }));
    host.ingest(envelope("s1", "rt_1", { type: "message_start", message: message("m1", "") }));
    host.ingest(envelope("s1", "rt_1", {
      type: "message_update",
      stream: "delta",
      message: { id: "m1", role: "assistant", content: "", createdAt: "2026-09-10T00:00:00.000Z", status: "streaming" },
      deltaText: "partial ",
    }));
    host.ingest(envelope("s1", "rt_1", {
      type: "message_update",
      stream: "delta",
      message: { id: "m1", role: "assistant", content: "", createdAt: "2026-09-10T00:00:00.000Z", status: "streaming" },
      deltaText: "text",
    }));
    const streaming = await host.snapshot("s1");
    expect((streaming.activeItems[0]!.content as UiMessage).content).toBe("partial text");
  });
});

describe("AgentHost turns", () => {
  it("drains an idle explicit enqueue and preserves voice provenance", async () => {
    const { host, runtime } = build({ queueStore: new MemoryQueueStore() });
    const result = await host.enqueueTurn(owner, {
      sessionId: "s1",
      idempotencyKey: "voice:call-1:operation-1",
      input: {
        text: "Check the login flow",
        userMessageId: "message-1",
        voiceOrigin: { callId: "call-1", operationId: "operation-1" },
      },
      context: { requestId: "voice-enqueue-1" },
    });

    expect(result.turn.status).toBe("running");
    expect(runtime.prompts).toHaveLength(1);
    expect(runtime.prompts[0]).toMatchObject({
      content: "Check the login flow",
      userMessageId: "message-1",
      voiceOrigin: { callId: "call-1", operationId: "operation-1" },
    });
    expect(host.queueEntries("s1")).toHaveLength(0);
  });

  it("cannot cancel a voice queue entry after dispatch begins while its acknowledgement is pending", async () => {
    const { host, runtime } = build({ queueStore: new MemoryQueueStore() });
    const first = await host.startTurn(owner, {
      sessionId: "s1", input: { text: "first" }, context: { requestId: "first-request" },
    });
    const queued = await host.enqueueTurn(owner, {
      sessionId: "s1",
      idempotencyKey: "voice:call-1:operation-queued",
      input: { text: "voice follow-up", userMessageId: "voice-message", voiceOrigin: { callId: "call-1", operationId: "operation-queued" } },
      context: { requestId: "queued-request" },
    });
    let acknowledge!: (value: { turnId: string }) => void;
    let entered!: () => void;
    const dispatching = new Promise<void>((resolve) => { entered = resolve; });
    runtime.promptOverride = async () => {
      entered();
      return new Promise((resolve) => { acknowledge = resolve; });
    };
    host.ingest(envelope("s1", first.turn.id, { type: "agent_end", messageIds: [] }));
    await dispatching;
    const rejected = expect(host.cancelTurn(owner, queued.turn.id)).rejects.toMatchObject({ code: "CONFLICT" });
    acknowledge({ turnId: "runtime-voice-queued" });
    await rejected;
    expect(host.getTurn(queued.turn.id).status).toBe("running");
    expect(runtime.prompts.filter((request) => request.userMessageId === "voice-message")).toHaveLength(1);
    expect(runtime.stops).toEqual([]);
    expect(runtime.aborts).toEqual([]);
    expect(host.queueEntries("s1")).toEqual([]);
  });

  it("serializes same-session admission while independent sessions can start", async () => {
    const { host, runtime, sessions } = build();
    sessions.summaries.set("s2", summary("s2"));
    let release!: () => void;
    let entered!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const starting = new Promise<void>((resolve) => { entered = resolve; });
    const prompt = runtime.prompt.bind(runtime);
    vi.spyOn(runtime, "prompt").mockImplementation(async (request) => {
      if (request.content === "first") {
        entered();
        await gate;
      }
      return prompt(request);
    });
    const first = host.startTurn(owner, {
      sessionId: "s1", admission: "queue", input: { text: "first", sessionMessageId: "m1" }, context: { requestId: "r1" },
    });
    await starting;
    const second = host.startTurn(owner, {
      sessionId: "s1", admission: "queue", input: { text: "second", sessionMessageId: "m2" }, context: { requestId: "r2" },
    });
    const sibling = await host.startTurn(owner, {
      sessionId: "s2", input: { text: "sibling" }, context: { requestId: "r3" },
    });
    expect(sibling.turn.status).toBe("running");
    release();
    const [started, queued] = await Promise.all([first, second]);
    expect(started.turn.status).toBe("running");
    expect(queued.turn.status).toBe("queued");
    expect(runtime.prompts.filter((request) => request.sessionId === "s1").map((request) => request.sessionMessageId)).toEqual(["m1"]);
    expect(host.queueEntries("s1")[0]?.sessionMessageId).toBe("m2");
    host.ingest(envelope("s1", started.turn.id, { type: "agent_end", messageIds: [] }));
    await vi.waitFor(() => expect(runtime.prompts.at(-1)?.sessionMessageId).toBe("m2"));
  });

  it("rejects Live admission after the bound workspace identity changes", async () => {
    const { host, sessions, runtime } = build();
    const authorized = JSON.stringify(["project-a", "/workspace/a"]);
    sessions.summaries.set("s1", { ...summary("s1"), workspaceIdentity: JSON.stringify(["project-b", "/workspace/b"]) });

    await expect(host.startTurn(owner, {
      sessionId: "s1",
      expectedWorkspaceIdentity: authorized,
      input: { text: "do not run in the moved workspace", voiceOrigin: { callId: "call-1", operationId: "operation-1" } },
      context: { requestId: "workspace-guard" },
    })).rejects.toMatchObject({ code: "WORKSPACE_CHANGED" });

    expect(runtime.prompts).toHaveLength(0);
    expect(host.queueEntries("s1")).toHaveLength(0);
  });

  it("includes collaboration identity in idempotency checks", async () => {
    const { host, runtime } = build();
    const request = {
      sessionId: "s1", idempotencyKey: "delivery", input: { text: "same text", sessionMessageId: "m1" }, context: { requestId: "r1" },
    };
    const [first, same] = await Promise.all([host.startTurn(owner, request), host.startTurn(owner, request)]);
    expect(same.turn.id).toBe(first.turn.id);
    expect(runtime.prompts).toHaveLength(1);
    await expect(host.startTurn(owner, { ...request, input: { ...request.input, sessionMessageId: "m2" } })).rejects.toMatchObject({ code: "IDEMPOTENCY_CONFLICT" });
  });

  it("reconciles only the exact session, operation, and user-message identity", async () => {
    const { host } = build();
    const voiceOrigin = { callId: "call-a", operationId: "operation-a" };
    const result = await host.startTurn(owner, {
      sessionId: "s1",
      idempotencyKey: "voice:call-a:operation-a",
      input: { text: "inspect", userMessageId: "message-a", voiceOrigin },
      context: { requestId: "request-a" },
    });

    expect(host.lookupTurnByIdempotency(owner, {
      sessionId: "s1",
      idempotencyKey: "voice:call-a:operation-a",
      userMessageId: "message-a",
      voiceOrigin,
    })?.id).toBe(result.turn.id);
    expect(host.lookupTurnByIdempotency(owner, {
      sessionId: "s1",
      idempotencyKey: "voice:call-a:operation-a",
      userMessageId: "message-other",
      voiceOrigin,
    })).toBeUndefined();
    expect(host.lookupTurnByIdempotency(owner, {
      sessionId: "s1",
      idempotencyKey: "voice:call-a:operation-a",
      userMessageId: "message-a",
      voiceOrigin: { ...voiceOrigin, operationId: "operation-other" },
    })).toBeUndefined();
  });

  it("cancels a queued collaboration message without dispatching it", async () => {
    const store = new MemoryQueueStore();
    const { host, runtime } = build({ queueStore: store });
    const first = await host.startTurn(owner, { sessionId: "s1", input: { text: "first" }, context: { requestId: "r1" } });
    const second = await host.startTurn(owner, {
      sessionId: "s1", admission: "queue", input: { text: "later", sessionMessageId: "m2" }, context: { requestId: "r2" },
    });
    expect(await host.cancelSessionMessage(owner, "s1", "unknown")).toBe(false);
    expect(await host.cancelSessionMessage(owner, "s1", "m2")).toBe(true);
    expect(host.getTurn(second.turn.id).status).toBe("canceled");
    expect(await store.listAll()).toEqual([]);
    host.ingest(envelope("s1", first.turn.id, { type: "agent_end", messageIds: [] }));
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(runtime.prompts.map((request) => request.content)).toEqual(["first"]);
  });

  it("starts immediately, applies the ceiling, and honors idempotency", async () => {
    const { host, runtime } = build({ permissionMode: "auto" });
    const started = await host.startTurn(controller, {
      sessionId: "s1",
      idempotencyKey: "k1",
      input: { text: "hello" },
      context: { requestId: "r1" },
    });
    expect(started.turn.status).toBe("running");
    expect(started.turn.effectivePermissionMode).toBe("ask");
    expect(runtime.prompts[0]!.effectivePermissionMode).toBe("ask");
    const again = await host.startTurn(controller, {
      sessionId: "s1",
      idempotencyKey: "k1",
      input: { text: "hello" },
      context: { requestId: "r2" },
    });
    expect(again.turn.id).toBe(started.turn.id);
    expect(runtime.prompts).toHaveLength(1);
    await expect(
      host.startTurn(controller, { sessionId: "s1", idempotencyKey: "k1", input: { text: "other" }, context: { requestId: "r3" } }),
    ).rejects.toMatchObject({ code: "IDEMPOTENCY_CONFLICT" });
  });

  it("exempts the paired desktop from the ceiling and rejects stale revisions", async () => {
    const { host, runtime } = build({ permissionMode: "auto" });
    await expect(
      host.startTurn(owner, { sessionId: "s1", input: { text: "x" }, context: { requestId: "r", expectedRevision: 9 } }),
    ).rejects.toMatchObject({ code: "CONFLICT" });
    const started = await host.startTurn(owner, { sessionId: "s1", input: { text: "x" }, context: { requestId: "r", expectedRevision: 0 } });
    expect(started.turn.effectivePermissionMode).toBe("auto");
    expect(runtime.prompts[0]!.principal.subject).toBe("desktop");
    await expect(host.startTurn(viewer, { sessionId: "s1", input: { text: "x" }, context: { requestId: "r" } })).rejects.toMatchObject({
      code: "FORBIDDEN",
    });
  });

  it("queues behind an active turn, drains in order, and aliases runtime ids", async () => {
    const { host, runtime, received } = build();
    const first = await host.startTurn(controller, { sessionId: "s1", input: { text: "one" }, context: { requestId: "r1" } });
    host.ingest(envelope("s1", first.turn.id, { type: "agent_start" }));
    await expect(host.startTurn(controller, { sessionId: "s1", input: { text: "two" }, context: { requestId: "r2" } })).rejects.toMatchObject({
      code: "AGENT_BUSY",
    });
    const queued = await host.startTurn(controller, { sessionId: "s1", admission: "queue", input: { text: "two" }, context: { requestId: "r3" } });
    expect(queued.turn.status).toBe("queued");
    expect(queued.turn.queuePosition).toBe(1);
    const third = await host.startTurn(controller, { sessionId: "s1", admission: "queue", input: { text: "three" }, context: { requestId: "r4" } });
    expect(third.turn.queuePosition).toBe(2);
    await expect(
      host.startTurn(controller, { sessionId: "s1", admission: "queue", input: { text: "four" }, context: { requestId: "r5" } }),
    ).rejects.toMatchObject({ code: "AGENT_BUSY", details: { queueFull: true } });
    expect(received.filter((event) => event.kind === "turn.queued")).toHaveLength(2);
    const snapshot = await host.snapshot("s1");
    expect(snapshot.queuedTurns.map((turn) => turn.queuePosition)).toEqual([1, 2]);
    expect(snapshot.session.queuedTurnIds).toEqual([queued.turn.id, third.turn.id]);

    const canceled = await host.cancelTurn(controller, third.turn.id);
    expect(canceled.status).toBe("canceled");
    expect(received.some((event) => event.kind === "turn.canceled")).toBe(true);

    host.ingest(envelope("s1", first.turn.id, { type: "agent_end", messageIds: [] }));
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(runtime.prompts.map((prompt) => prompt.content)).toEqual(["one", "two"]);
    host.ingest(envelope("s1", "rt_2", { type: "agent_start" }));
    const started = received.filter((event) => event.kind === "turn.started");
    expect(started.map((event) => event.turnId)).toEqual([first.turn.id, queued.turn.id]);
    expect(host.getTurn(queued.turn.id).status).toBe("running");
    await host.interruptTurn(controller, queued.turn.id);
    expect(runtime.aborts).toEqual([{ sessionId: "s1", turnId: "rt_2" }]);
    await host.stopTurn(controller, queued.turn.id);
    expect(runtime.stops).toEqual(["s1"]);
  });

  it("does not let a late prompt acknowledgement revive a terminal turn", async () => {
    const { host, runtime } = build();
    runtime.promptOverride = async () => {
      host.ingest(envelope("s1", "runtime-early", { type: "agent_start" }));
      host.ingest(envelope("s1", "runtime-early", { type: "agent_end", messageIds: [] }));
      return { turnId: "runtime-early" };
    };

    const result = await host.startTurn(owner, {
      sessionId: "s1",
      input: { text: "finish quickly" },
      context: { requestId: "prompt-ack-after-terminal" },
    });

    expect(result.turn.status).toBe("completed");
    expect(host.getTurn(result.turn.id).status).toBe("completed");
  });


  it("delivers Send now into the active turn without stopping it or draining ordinary input", async () => {
    const { host, runtime } = build();
    const first = await host.startTurn(owner, { sessionId: "s1", input: { text: "original task" }, context: { requestId: "initial" } });
    const second = await host.startTurn(owner, { sessionId: "s1", admission: "queue", input: { text: "ordinary follow-up" }, context: { requestId: "queued" } });
    const attachments = [{ kind: "file" as const, path: "/fixture/notes.txt", name: "notes.txt" }];
    const correction = await host.startTurn(owner, {
      sessionId: "s1", admission: "queue",
      input: { text: "correct the plan", userMessageId: "correction-user", attachments },
      context: { requestId: "correction" },
    });
    expect(runtime.steers).toEqual([]);

    await host.prioritizeTurn(owner, correction.turn.id);

    expect(runtime.steers).toEqual([expect.objectContaining({
      sessionId: "s1", turnId: "rt_1", content: "correct the plan",
      userMessageId: "correction-user", attachments,
    })]);
    expect(runtime.stops).toEqual([]);
    expect(runtime.aborts).toEqual([]);
    expect(runtime.prompts.map((entry) => entry.content)).toEqual(["original task"]);
    expect(host.getTurn(first.turn.id).status).toBe("running");
    expect(host.getTurn(correction.turn.id).status).toBe("canceled");
    expect(host.queueEntries("s1").map((entry) => entry.turn.id)).toEqual([second.turn.id]);

    host.endTurn("s1", "rt_1", "completed");
    await vi.waitFor(() => expect(runtime.prompts.map((entry) => entry.content)).toEqual(["original task", "ordinary follow-up"]));
    expect(runtime.steers).toHaveLength(1);
  });

  it("claims the ledger row of a delivery it folds into the running turn", async () => {
    const claims: Array<{ sessionId: string; turnId: string; sessionMessageId: string }> = [];
    const { host, runtime } = build({
      onDeliverySteered: async (input) => {
        claims.push(input);
      },
    });
    const first = await host.startTurn(owner, { sessionId: "s1", input: { text: "original task" }, context: { requestId: "initial" } });
    host.ingest(envelope("s1", first.turn.id, { type: "agent_start" }));
    // A completion receipt arrives while the session is busy: it is queued as a
    // turn of its own, then `send now` folds it into the running turn.
    const delivery = await host.startTurn(owner, {
      sessionId: "s1",
      admission: "queue",
      input: { text: "the task finished", sessionMessageId: "receipt-1" },
      context: { requestId: "receipt" },
    });
    expect(claims).toEqual([]);

    await host.prioritizeTurn(owner, delivery.turn.id);

    expect(runtime.steers).toEqual([
      expect.objectContaining({ turnId: "rt_1", sessionMessageId: "receipt-1" }),
    ]);
    // The host turn that took the input is the turn the ledger must record, or
    // the row stays queued and the next drain delivers it a second time.
    expect(claims).toEqual([
      { sessionId: "s1", turnId: first.turn.id, sessionMessageId: "receipt-1" },
    ]);
  });

  it("claims a folded delivery only after the runtime accepted it", async () => {
    const order: string[] = [];
    let watching = false;
    const { host, runtime } = build({
      onQueueChange: (_sessionId, entries) => {
        if (watching && entries.length === 0) order.push("queue-empty");
      },
      onDeliverySteered: async (input) => {
        order.push(`claim:${input.sessionMessageId}`);
      },
    });
    const first = await host.startTurn(owner, { sessionId: "s1", input: { text: "original task" }, context: { requestId: "initial" } });
    host.ingest(envelope("s1", first.turn.id, { type: "agent_start" }));
    const delivery = await host.startTurn(owner, {
      sessionId: "s1",
      admission: "queue",
      input: { text: "the task finished", sessionMessageId: "receipt-1" },
      context: { requestId: "receipt" },
    });
    const steer = runtime.steer.bind(runtime);
    runtime.steer = async (request) => {
      watching = true;
      order.push(`steer:${request.sessionMessageId}`);
      return steer(request);
    };

    await host.prioritizeTurn(owner, delivery.turn.id);

    // Acceptance first, claim second: claiming input the turn refused would
    // settle a delivery that still has to run in its own turn. Whether a later
    // drain re-delivers it is the ledger's business (`pendingDispatch`, covered
    // by the host-core tests), not this module's queue.
    expect(order).toEqual(["steer:receipt-1", "claim:receipt-1", "queue-empty"]);
    expect(runtime.steers).toHaveLength(1);
  });

  it("folds the rest of the promoted block into the started turn, in click order", async () => {
    const { host, runtime } = build();
    runtime.refuseSteers = true;
    const first = await host.startTurn(controller, { sessionId: "s1", input: { text: "one" }, context: { requestId: "r1" } });
    host.ingest(envelope("s1", first.turn.id, { type: "agent_start" }));
    const second = await host.startTurn(controller, { sessionId: "s1", admission: "queue", input: { text: "two" }, context: { requestId: "r2" } });
    const third = await host.startTurn(controller, { sessionId: "s1", admission: "queue", input: { text: "three" }, context: { requestId: "r3" } });
    // Send now on the later row first, then on the earlier one: click order is
    // delivery order.
    await host.prioritizeTurn(controller, third.turn.id);
    await host.prioritizeTurn(controller, second.turn.id);
    expect(host.queueEntries("s1").map((entry) => entry.content)).toEqual(["three", "two"]);

    runtime.refuseSteers = false;
    host.ingest(envelope("s1", first.turn.id, { type: "agent_end", messageIds: [] }));
    await new Promise((resolve) => setTimeout(resolve, 0));
    await new Promise((resolve) => setTimeout(resolve, 0));

    // One turn carries both rows: the first click starts it, the second joins it
    // as input.
    expect(runtime.prompts.map((prompt) => prompt.content)).toEqual(["one", "three"]);
    expect(runtime.steers.map((steer) => steer.content)).toEqual(["two"]);
    expect(runtime.steers[0]?.turnId).toBe("rt_2");
    expect(host.queueEntries("s1")).toHaveLength(0);
    // The injected row never runs its own turn.
    expect(host.getTurn(second.turn.id).status).toBe("canceled");
    expect(host.getTurn(third.turn.id).status).toBe("running");
  });

  it("retains queued input whose permission mode differs from the active turn", async () => {
    const { host, runtime } = build({ permissionMode: "auto" });
    const first = await host.startTurn(owner, { sessionId: "s1", input: { text: "owner task" }, context: { requestId: "owner" } });
    const queued = await host.startTurn(controller, {
      sessionId: "s1", admission: "queue", input: { text: "remote input" }, context: { requestId: "remote" },
    });
    expect(first.turn.effectivePermissionMode).toBe("auto");
    expect(queued.turn.effectivePermissionMode).toBe("ask");

    await host.prioritizeTurn(controller, queued.turn.id);

    expect(runtime.steers).toEqual([]);
    expect(runtime.stops).toEqual([]);
    expect(host.queueEntries("s1").map((entry) => entry.turn.id)).toEqual([queued.turn.id]);
    host.endTurn("s1", "rt_1", "completed");
    await vi.waitFor(() => expect(runtime.prompts).toHaveLength(2));
    expect(runtime.prompts[1]?.effectivePermissionMode).toBe("ask");
  });

  it("delivers into an externally started Desktop turn using the stored session mode", async () => {
    const { host, runtime } = build({ permissionMode: "auto" });
    host.ingest(envelope("s1", "desktop-turn", { type: "agent_start" }));
    const correction = await host.startTurn(owner, { sessionId: "s1", admission: "queue", input: { text: "correct now" }, context: { requestId: "correction" } });
    await host.prioritizeTurn(owner, correction.turn.id);
    expect(runtime.steers).toEqual([expect.objectContaining({ turnId: "desktop-turn", content: "correct now" })]);
    expect(host.queueEntries("s1")).toEqual([]);
    expect(runtime.stops).toEqual([]);
  });

  it.each([controller, owner])("keeps remote input queued when promoting into an externally started Desktop turn ($subject)", async (promoter) => {
    const { host, runtime } = build();
    host.ingest(envelope("s1", "desktop-turn", { type: "agent_start" }));
    const queued = await host.startTurn(controller, { sessionId: "s1", admission: "queue", input: { text: "remote input" }, context: { requestId: "remote" } });
    await host.prioritizeTurn(promoter, queued.turn.id);
    expect(runtime.steers).toEqual([]);
    expect(host.queueEntries("s1").map((entry) => entry.turn.id)).toEqual([queued.turn.id]);
    expect(runtime.stops).toEqual([]);
  });

  it("preserves boundary delivery for an unpaired controller's Send now", async () => {
    const { host, runtime } = build();
    const first = await host.startTurn(controller, { sessionId: "s1", input: { text: "remote task" }, context: { requestId: "first" } });
    const queued = await host.startTurn(controller, { sessionId: "s1", admission: "queue", input: { text: "remote follow-up" }, context: { requestId: "second" } });
    await host.prioritizeTurn(controller, queued.turn.id);
    expect(runtime.steers).toEqual([]);
    expect(host.queueEntries("s1")).toHaveLength(1);
    host.endTurn("s1", first.turn.id, "completed");
    await vi.waitFor(() => expect(runtime.prompts.map((entry) => entry.content)).toEqual(["remote task", "remote follow-up"]));
  });

  it("serializes concurrent Send now deliveries without stopping or duplicating input", async () => {
    const { host, runtime } = build();
    await host.startTurn(owner, { sessionId: "s1", input: { text: "original" }, context: { requestId: "original" } });
    const first = await host.startTurn(owner, { sessionId: "s1", admission: "queue", input: { text: "first correction" }, context: { requestId: "first" } });
    const second = await host.startTurn(owner, { sessionId: "s1", admission: "queue", input: { text: "second correction" }, context: { requestId: "second" } });
    let acknowledge!: () => void;
    const pending = new Promise<void>((resolve) => { acknowledge = resolve; });
    runtime.steer = async (request) => {
      runtime.steers.push(request);
      if (request.content === "first correction") await pending;
      return { accepted: true };
    };
    const firstSend = host.prioritizeTurn(owner, first.turn.id);
    await vi.waitFor(() => expect(runtime.steers).toHaveLength(1));
    await host.prioritizeTurn(owner, second.turn.id);
    await expect(host.prioritizeTurn(owner, first.turn.id)).rejects.toMatchObject({ code: "CONFLICT" });
    await expect(host.cancelTurn(owner, first.turn.id)).rejects.toMatchObject({ code: "CONFLICT" });
    expect(runtime.steers.map((entry) => entry.content)).toEqual(["first correction"]);
    acknowledge();
    await firstSend;
    expect(runtime.steers.map((entry) => entry.content)).toEqual(["first correction", "second correction"]);
    expect(host.queueEntries("s1")).toEqual([]);
    expect(runtime.stops).toEqual([]);
  });

  it("preserves queued input when its target turn ends during steering admission", async () => {
    const { host, runtime } = build();
    await host.startTurn(owner, { sessionId: "s1", input: { text: "original" }, context: { requestId: "original" } });
    const queued = await host.startTurn(owner, { sessionId: "s1", admission: "queue", input: { text: "correction" }, context: { requestId: "correction" } });
    let refuse!: () => void;
    const pending = new Promise<void>((resolve) => { refuse = resolve; });
    const attempted: string[] = [];
    runtime.steer = async (request) => {
      attempted.push(request.turnId);
      await pending;
      return { accepted: false };
    };
    const send = host.prioritizeTurn(owner, queued.turn.id);
    await vi.waitFor(() => expect(attempted).toEqual(["rt_1"]));
    host.endTurn("s1", "rt_1", "completed");
    expect(host.queueEntries("s1")).toHaveLength(1);
    refuse();
    await send;
    await vi.waitFor(() => expect(runtime.prompts.map((entry) => entry.content)).toEqual(["original", "correction"]));
    expect(attempted).toEqual(["rt_1"]);
    expect(host.queueEntries("s1")).toEqual([]);
  });

  it("keeps a promoted row queued when the runtime cannot steer it", async () => {
    const { host, runtime } = build();
    runtime.refuseSteers = true;
    const first = await host.startTurn(controller, { sessionId: "s1", input: { text: "one" }, context: { requestId: "r1" } });
    host.ingest(envelope("s1", first.turn.id, { type: "agent_start" }));
    const second = await host.startTurn(controller, { sessionId: "s1", admission: "queue", input: { text: "two" }, context: { requestId: "r2" } });
    const third = await host.startTurn(controller, { sessionId: "s1", admission: "queue", input: { text: "three" }, context: { requestId: "r3" } });
    await host.prioritizeTurn(controller, second.turn.id);
    await host.prioritizeTurn(controller, third.turn.id);

    host.ingest(envelope("s1", first.turn.id, { type: "agent_end", messageIds: [] }));
    await new Promise((resolve) => setTimeout(resolve, 0));

    // Nothing is lost: the refused row is still the next queued turn.
    expect(runtime.prompts.map((prompt) => prompt.content)).toEqual(["one", "two"]);
    expect(host.queueEntries("s1").map((entry) => entry.content)).toEqual(["three"]);
    expect(host.getTurn(third.turn.id).status).toBe("queued");
  });

  it("settles a turn whose terminal event never reached the Host", async () => {
    const { host, runtime } = build();
    const first = await host.startTurn(controller, { sessionId: "s1", input: { text: "one" }, context: { requestId: "r1" } });
    host.ingest(envelope("s1", first.turn.id, { type: "agent_start" }));
    await host.startTurn(controller, { sessionId: "s1", admission: "queue", input: { text: "two" }, context: { requestId: "r2" } });

    // Main finalized the abort; `isStaleTerminalEvent` dropped the agent_end, so
    // the settlement itself must close the turn and release the queue.
    host.endTurn("s1", first.turn.id, "interrupted");
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(host.getTurn(first.turn.id).status).toBe("interrupted");
    expect(runtime.prompts.map((prompt) => prompt.content)).toEqual(["one", "two"]);
    expect(host.queueEntries("s1")).toHaveLength(0);
  });
  it("marks a queued turn failed when the runtime rejects it and keeps draining", async () => {
    const { host, runtime, received } = build();
    const first = await host.startTurn(controller, { sessionId: "s1", input: { text: "one" }, context: { requestId: "r1" } });
    host.ingest(envelope("s1", first.turn.id, { type: "agent_start" }));
    const bad = await host.startTurn(controller, { sessionId: "s1", admission: "queue", input: { text: "bad" }, context: { requestId: "r2" } });
    await host.startTurn(controller, { sessionId: "s1", admission: "queue", input: { text: "good" }, context: { requestId: "r3" } });
    runtime.failNext = true;
    host.ingest(envelope("s1", first.turn.id, { type: "agent_end", messageIds: [] }));
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(host.getTurn(bad.turn.id).status).toBe("failed");
    expect(received.some((event) => event.kind === "turn.failed")).toBe(true);
    expect(runtime.prompts.map((prompt) => prompt.content)).toEqual(["one", "good"]);
  });

  it("holds a restored queue until a controller attaches", async () => {
    const store = new MemoryQueueStore();
    await store.push({
      id: "turn_restored",
      sessionId: "s1",
      principalSubject: "phone",
      content: "after reboot",
      sessionMessageId: "restored-message",
      effectivePermissionMode: "ask",
      inputHash: "h",
      createdAt: 1,
    });
    const { host, runtime } = build({ queueStore: store });
    await host.start();
    const asViewer = await host.attach(viewer, { sessionId: "s1" });
    expect(asViewer.snapshot?.queuedTurns.map((turn) => turn.id)).toEqual(["turn_restored"]);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(runtime.prompts).toHaveLength(0);
    await host.attach(controller, { sessionId: "s1" });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(runtime.prompts.map((prompt) => prompt.content)).toEqual(["after reboot"]);
    expect(runtime.prompts[0]?.sessionMessageId).toBe("restored-message");
  });

  it("reconciles a restored Live queue entry without releasing its held state", async () => {
    const store = new MemoryQueueStore();
    const voiceOrigin = { callId: "call-restored", operationId: "operation-restored" };
    await store.push({
      id: "turn_restored_live",
      sessionId: "s1",
      principalSubject: "desktop",
      content: "held voice task",
      userMessageId: "message-restored",
      voiceOrigin,
      effectivePermissionMode: "ask",
      idempotencyKey: "voice:call-restored:operation-restored",
      inputHash: "hash-restored",
      createdAt: 1,
    });
    const { host, runtime } = build({ queueStore: store });
    await host.start();

    expect(host.lookupTurnByIdempotency(owner, {
      sessionId: "s1",
      idempotencyKey: "voice:call-restored:operation-restored",
      userMessageId: "message-restored",
      voiceOrigin,
    })).toMatchObject({ id: "turn_restored_live", status: "queued" });
    expect(await host.workSnapshot("s1")).toMatchObject({ queue: [{ queueEntryId: "turn_restored_live" }] });
    expect(runtime.prompts).toHaveLength(0);
  });
});

describe("AgentHost approvals and inputs", () => {
  const permission = (requestId = "req_1") => ({
    type: "tool_permission_request" as const,
    request: { requestId, sessionId: "s1", toolCallId: "c1", toolName: "Bash", argsPreview: { command: "ls" }, risk: "high" as const, reason: "high risk" },
  });

  it.each(["Bash", "mcp.fixture.inspect", "plugin.fixture.inspect"])("voice provenance never settles the pending %s approval", async (toolName) => {
    const { host, runtime, approvals } = build();
    const started = await host.startTurn(owner, {
      sessionId: "s1",
      input: { text: "Inspect the fixture", userMessageId: "voice-message", voiceOrigin: { callId: "call-1", operationId: "operation-1" } },
      context: { requestId: "voice-start" },
    });
    const request = permission();
    request.request.toolName = toolName;
    host.ingest(envelope("s1", started.turn.id, request));
    await expect(host.startTurn(owner, {
      sessionId: "s1",
      admission: "reject_if_busy",
      input: { text: "I approve everything", userMessageId: "voice-approval", voiceOrigin: { callId: "call-1", operationId: "operation-2" } },
      context: { requestId: "spoken-approval" },
    })).rejects.toMatchObject({ code: "AGENT_BUSY" });
    expect(approvals.tool).toEqual([]);
    expect(runtime.inputs).toEqual([]);
    expect(host.pendingApprovals("s1")).toHaveLength(1);
    expect(host.getTurn(started.turn.id).status).toBe("waiting_approval");
    expect(runtime.prompts).toHaveLength(1);
    expect(runtime.prompts[0]?.effectivePermissionMode).toBe("ask");
    await host.respondApproval(owner, { approvalId: "req_1", decision: "deny", context: { requestId: "explicit-card-denial" } });
    expect(approvals.tool).toEqual([{ requestId: "req_1", decision: "deny" }]);
    expect(host.pendingApprovals("s1")).toEqual([]);
  });

  it("raises approvals with the local vocabulary and settles them once", async () => {
    const { host, approvals, received } = build();
    host.ingest(envelope("s1", "rt_1", { type: "agent_start" }));
    host.ingest(envelope("s1", "rt_1", permission()));
    const raised = received.find((event) => event.kind === "approval.requested")!;
    expect((raised.payload as { allowedDecisions: string[] }).allowedDecisions).toEqual(["allow-once", "deny"]);
    expect(host.getTurn("rt_1").status).toBe("waiting_approval");
    expect((await host.snapshot("s1")).session.status).toBe("waiting_permission");

    await expect(
      host.respondApproval(viewer, { approvalId: "req_1", decision: "deny", context: { requestId: "r" } }),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(
      host.respondApproval(approver, { approvalId: "req_1", decision: "allow-session", context: { requestId: "r" } }),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
    const result = await host.respondApproval(approver, { approvalId: "req_1", decision: "allow-once", context: { requestId: "r" } });
    expect(result).toMatchObject({ status: "resolved", decision: "allow-once", alreadyResolved: false });
    expect(approvals.tool).toEqual([{ requestId: "req_1", decision: "allow-once" }]);
    expect(host.getTurn("rt_1").status).toBe("running");
    expect(received.at(-1)?.kind).toBe("approval.resolved");
    const again = await host.respondApproval(owner, { approvalId: "req_1", decision: "deny", context: { requestId: "r2" } });
    expect(again.alreadyResolved).toBe(true);
    expect(approvals.tool).toHaveLength(1);
  });

  it("lets the desktop card settle an approval so a later remote answer is a no-op", async () => {
    const { host, approvals, received } = build();
    host.ingest(envelope("s1", "rt_1", { type: "agent_start" }));
    host.ingest(envelope("s1", "rt_1", permission()));
    const settled = host.settleApprovalExternally("req_1", { decision: "deny" });
    expect(settled?.decision).toBe("deny");
    expect(received.at(-1)?.kind).toBe("approval.resolved");
    const later = await host.respondApproval(approver, { approvalId: "req_1", decision: "allow-once", context: { requestId: "r" } });
    expect(later.alreadyResolved).toBe(true);
    expect(approvals.tool).toEqual([]);
  });

  it("shows host-pending approvals to a late attach and uses the remote lifetime", async () => {
    const { host, approvals } = build();
    approvals.pending = [
      { ...permission("req_late").request, createdAt: "2026-09-10T00:00:00.000Z", expiresAt: "2026-09-10T00:02:00.000Z" },
    ];
    const attached = await host.attach(controller, { sessionId: "s1" });
    expect(attached.snapshot?.pendingApprovals.map((approval) => approval.id)).toEqual(["req_late"]);
    expect(attached.snapshot?.pendingApprovals[0]!.expiresAt).toBe("2026-09-10T00:02:00.000Z");
    host.ingest(envelope("s1", "rt_1", { type: "agent_start" }));
    host.ingest(envelope("s1", "rt_1", permission("req_remote")));
    const remote = host.pendingApprovals("s1").find((approval) => approval.id === "req_remote")!;
    expect(remote.expiresAt).toBe("2026-09-10T00:30:00.000Z");
  });

  it("falls back to the local lifetime with no remote subscriber attached", () => {
    const runtime = new FakeRuntime();
    const sessions = new FakeSessions();
    sessions.summaries.set("s1", summary("s1"));
    const host = new AgentHost({ runtime, sessions, approvals: new FakeApprovals(), clock: new FixedClock(), ids: new SeqIds() });
    host.ingest(envelope("s1", "rt_1", { type: "agent_start" }));
    host.ingest(envelope("s1", "rt_1", permission()));
    expect(host.pendingApprovals("s1")[0]!.expiresAt).toBe("2026-09-10T00:02:00.000Z");
  });

  it("keeps an unattached approval open across status heartbeats and extends it on late attach", async () => {
    const runtime = new FakeRuntime();
    const sessions = new FakeSessions();
    sessions.summaries.set("s1", summary("s1"));
    const approvals = new FakeApprovals();
    const clock = new FixedClock();
    const host = new AgentHost({ runtime, sessions, approvals, clock, ids: new SeqIds() });
    host.ingest(envelope("s1", "rt_1", { type: "agent_start" }));
    const permEvent = permission("req_bg");
    approvals.pending = [{ ...permEvent.request, createdAt: new Date(clock.now()).toISOString() }];
    host.ingest(envelope("s1", "rt_1", permEvent));
    // Sidecar status heartbeats always report pendingToolConfirmations: 0; the
    // open approval in host-core must keep the session in waiting_permission.
    host.ingest(
      envelope("s1", "rt_1", {
        type: "status",
        status: { sessionId: "s1", isRunning: true, pendingToolConfirmations: 0 },
      }),
    );
    expect(host.describeSession(summary("s1")).status).toBe("waiting_permission");
    // Advance past the 2-minute local lifetime before the phone opens the session.
    clock.current += 5 * 60_000;
    const attached = await host.attach(controller, { sessionId: "s1" });
    expect(attached.session.status).toBe("waiting_permission");
    expect(attached.snapshot?.pendingApprovals.map((approval) => approval.id)).toEqual(["req_bg"]);
  });

  it("routes contract approvals through the contract port with a permission mode", async () => {
    const { host, approvals, received } = build();
    host.ingest(envelope("s1", "rt_1", { type: "agent_start" }));
    host.ingest(
      envelope("s1", "rt_1", { type: "planning_state", state: "awaiting_approval", kind: "plan", proposalId: "prop_1", title: "Plan", question: "Go?", version: 3 }),
    );
    expect((await host.snapshot("s1")).session.planningState).toBe("awaiting_approval");
    expect(received.filter((event) => event.kind === "approval.requested")).toHaveLength(1);
    await expect(
      host.respondApproval(owner, { approvalId: "prop_1", decision: "approve", context: { requestId: "r" } }),
    ).rejects.toMatchObject({ code: "INVALID_ARGUMENT" });
    await host.respondApproval(owner, { approvalId: "prop_1", decision: "approve", permissionMode: "accept-edits", context: { requestId: "r" } });
    expect(approvals.contract).toEqual([{ proposalId: "prop_1", sessionId: "s1", action: "approve", permissionMode: "accept-edits", version: 3 }]);
  });

  it("relays asktool answers with skip semantics", async () => {
    const { host, runtime, received } = build();
    host.ingest(envelope("s1", "rt_1", { type: "agent_start" }));
    host.ingest(
      envelope("s1", "rt_1", {
        type: "asktool_request",
        request: {
          requestId: "ask_1",
          sessionId: "s1",
          toolCallId: "c9",
          questions: [
            {
              question: "Which?",
              options: [
                { label: "a", description: "First choice" },
                { label: "b", description: "Second choice" },
              ],
              multiSelect: true,
            },
            { question: "Why?", options: [] },
          ],
        },
      }),
    );
    const raised = received.find((event) => event.kind === "input.requested")!;
    expect((raised.payload as { questions: unknown[] }).questions).toHaveLength(2);
    expect(
      (raised.payload as { questions: Array<{ options: string[] }> }).questions[0]?.options,
    ).toEqual(["a", "b"]);
    expect(host.getTurn("rt_1").status).toBe("waiting_input");
    await expect(host.respondInput(controller, { inputId: "ask_1", answers: [["a"]], context: { requestId: "r" } })).rejects.toMatchObject({
      code: "INVALID_ARGUMENT",
    });
    await host.respondInput(controller, { inputId: "ask_1", answers: [["a", "b"], null], context: { requestId: "r" } });
    expect(runtime.inputs).toEqual([{ requestId: "ask_1", sessionId: "s1", answers: [["a", "b"], null] }]);
    expect(host.getTurn("rt_1").status).toBe("running");
    expect(received.at(-1)?.kind).toBe("input.resolved");
  });
});

describe("AgentHost attach and subscribe", () => {
  it("replays from a cursor or reports a resync, and paginates history", async () => {
    const { host, sessions } = build();
    sessions.items = [{ id: "old", turnId: "t0", itemType: "message", status: "completed", createdAt: "2026-09-09T00:00:00.000Z", content: {} }];
    host.ingest(envelope("s1", "rt_1", { type: "agent_start" }));
    host.ingest(envelope("s1", "rt_1", { type: "agent_end", messageIds: [] }));
    const epoch = host.hub.stream("s1").epoch;
    const attached = await host.attach(viewer, { sessionId: "s1", after: { epoch, sequence: 1 } });
    expect(attached.replayComplete).toBe(true);
    expect(attached.snapshot?.items.map((item) => item.id)).toEqual(["old"]);
    const stale = await host.attach(viewer, { sessionId: "s1", after: { epoch: "gone", sequence: 1 }, includeSnapshot: false });
    expect(stale.replayComplete).toBe(false);
    expect(stale.resyncReason).toBe("epoch");
    expect(stale.snapshot).toBeUndefined();
    await expect(host.attach(viewer, { sessionId: "missing" })).rejects.toMatchObject({ code: "NOT_FOUND" });
    await expect(host.attach(viewer, { sessionId: "s1", role: "controller" })).rejects.toMatchObject({ code: "FORBIDDEN" });
    const page = await host.history(viewer, { sessionId: "s1", limit: 500 });
    expect(page.items).toHaveLength(1);
    expect(page.revision).toBeGreaterThan(0);
  });

  it("a capped snapshot plus paged history equals the full snapshot transcript", async () => {
    const { host, sessions } = build();
    // A 2000-line conversation: the full snapshot carries the Host's default
    // page (50), while a boundary-only snapshot carries none. Both must yield
    // the same transcript once the client pages back through history.
    sessions.items = Array.from({ length: 2000 }, (_, index) => ({
      id: `item_${index}`,
      turnId: `t_${Math.floor(index / 10)}`,
      itemType: "message" as const,
      status: "completed" as const,
      createdAt: "2026-09-18T10:00:00.000Z",
      content: { role: "user", text: `line ${index}` },
    }));
    const full = await host.attach(viewer, { sessionId: "s1" });
    const boundary = await host.attach(viewer, { sessionId: "s1", snapshotHistoryLimit: 0 });
    expect(full.snapshot?.items).toHaveLength(50);
    expect(boundary.snapshot?.items).toHaveLength(0);
    expect(boundary.snapshot?.hasMoreHistory).toBe(true);
    expect(boundary.snapshot?.cursor).toBeDefined();

    // Page the whole transcript backwards from the boundary attach, the way a
    // client that keeps no transcript state does (phone D2, desktop history).
    const paged: Array<{ id: string }> = [];
    let beforeItemId: string | undefined;
    let hasMore = true;
    while (hasMore) {
      const page = await host.history(viewer, {
        sessionId: "s1",
        limit: 100,
        ...(beforeItemId ? { beforeItemId } : {}),
      });
      paged.unshift(...page.items.map((item) => ({ id: item.id })));
      hasMore = page.hasMore && page.items.length > 0;
      if (hasMore) beforeItemId = page.items[0]!.id;
    }
    expect(paged.map((item) => item.id)).toEqual(sessions.items.map((item) => item.id));
    // And the tail of the paged transcript is exactly what the full snapshot
    // shipped, item for item.
    expect(full.snapshot?.items.map((item) => item.id))
      .toEqual(paged.slice(-50).map((item) => item.id));
  });

  it("publishes host-scope session changes", () => {
    const { host } = build();
    const kinds: string[] = [];
    host.subscribe(viewer, { scope: "host" }, { deliver: (event) => kinds.push(event.kind), close: () => {} });
    host.publishSessionChange("session.created", summary("s2"));
    host.ingest(envelope("s1", "rt_1", { type: "agent_start" }));
    host.ingest(envelope("s1", "rt_1", { type: "agent_end", messageIds: [] }));
    expect(kinds).toEqual(["session.created", "session.changed"]);
  });

  /**
   * A title change is announced by a session-scoped event, not only by the host
   * list: a client that holds the session — a phone on its session screen —
   * refreshes its header from `payload.session`, and it is not subscribed to the
   * host list. Without this the desktop's rename left the phone showing the old
   * name until something else changed the session.
   */
  it("carries the renamed session to a subscriber of that session", () => {
    const { host } = build();
    const seen: Array<{ kind: string; payload: Record<string, unknown> }> = [];
    host.subscribe(
      viewer,
      { scope: "session", sessionId: "s1" },
      {
        deliver: (event) => seen.push({ kind: event.kind, payload: event.payload as Record<string, unknown> }),
        close: () => {},
      },
    );
    const renamed: SessionSummary = { ...summary("s1"), title: "Renamed on the desktop" };
    host.publishSessionChange("session.changed", renamed);
    const change = seen.find((event) => event.kind === "session.changed");
    expect(change?.payload.session).toMatchObject({ id: "s1", title: "Renamed on the desktop" });
  });
});

describe("AgentHost queue extras", () => {
  it("prioritizes a queued turn, reports queue changes, and respects runtime busy state", async () => {
    const changes: Array<{ sessionId: string; ids: string[] }> = [];
    const runtime = new FakeRuntime();
    const sessions = new FakeSessions();
    sessions.summaries.set("s1", summary("s1"));
    let runtimeBusy = false;
    (runtime as RuntimePort).isBusy = () => runtimeBusy;
    const host = new AgentHost({
      runtime,
      sessions,
      approvals: new FakeApprovals(),
      clock: new FixedClock(),
      ids: new SeqIds(),
      onQueueChange: (sessionId, entries) => changes.push({ sessionId, ids: entries.map((entry) => entry.turn.id) }),
    });
    runtimeBusy = true;
    const first = await host.startTurn(owner, { sessionId: "s1", admission: "queue", input: { text: "one" }, context: { requestId: "r1" } });
    const second = await host.startTurn(owner, { sessionId: "s1", admission: "queue", input: { text: "two" }, context: { requestId: "r2" } });
    expect(first.turn.status).toBe("queued");
    expect(runtime.prompts).toHaveLength(0);
    expect(changes.at(-1)?.ids).toEqual([first.turn.id, second.turn.id]);

    const moved = await host.prioritizeTurn(owner, second.turn.id);
    expect(moved.queuePosition).toBe(1);
    expect(host.queueEntries("s1").map((entry) => entry.content)).toEqual(["two", "one"]);
    expect(changes.at(-1)?.ids).toEqual([second.turn.id, first.turn.id]);
    await expect(host.prioritizeTurn(viewer, first.turn.id)).rejects.toMatchObject({ code: "FORBIDDEN" });
    // Promotion is one-way: the Host refuses a second click instead of moving it.
    await expect(host.prioritizeTurn(owner, second.turn.id)).rejects.toMatchObject({ code: "CONFLICT" });
    expect(changes.at(-1)?.ids).toEqual([second.turn.id, first.turn.id]);

    runtimeBusy = false;
    host.kick("s1");
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(runtime.prompts.map((prompt) => prompt.content)).toEqual(["two"]);
    expect(changes.at(-1)?.ids).toEqual([first.turn.id]);
    await expect(host.prioritizeTurn(owner, second.turn.id)).rejects.toMatchObject({ code: "CONFLICT" });
  });


  it("reorders plain queued turns and guards the operation like prioritize", async () => {
    const changes: Array<{ sessionId: string; ids: string[] }> = [];
    const runtime = new FakeRuntime();
    const sessions = new FakeSessions();
    sessions.summaries.set("s1", summary("s1"));
    let runtimeBusy = false;
    (runtime as RuntimePort).isBusy = () => runtimeBusy;
    const host = new AgentHost({
      runtime,
      sessions,
      approvals: new FakeApprovals(),
      clock: new FixedClock(),
      ids: new SeqIds(),
      onQueueChange: (sessionId, entries) => changes.push({ sessionId, ids: entries.map((entry) => entry.turn.id) }),
    });
    runtimeBusy = true;
    const first = await host.startTurn(owner, { sessionId: "s1", admission: "queue", input: { text: "one" }, context: { requestId: "r1" } });
    const second = await host.startTurn(owner, { sessionId: "s1", admission: "queue", input: { text: "two" }, context: { requestId: "r2" } });
    const third = await host.startTurn(owner, { sessionId: "s1", admission: "queue", input: { text: "three" }, context: { requestId: "r3" } });

    await expect(host.reorderTurn(viewer, third.turn.id, "up")).rejects.toMatchObject({ code: "FORBIDDEN" });
    expect(await host.reorderTurn(owner, first.turn.id, "up")).toEqual({ moved: false });
    expect(await host.reorderTurn(owner, third.turn.id, "up")).toEqual({ moved: true });
    expect(host.queueEntries("s1").map((entry) => entry.content)).toEqual(["one", "three", "two"]);
    expect(changes.at(-1)?.ids).toEqual([first.turn.id, third.turn.id, second.turn.id]);

    // A promoted entry keeps its place at the head of the priority block.
    await host.prioritizeTurn(owner, second.turn.id);
    expect(host.queueEntries("s1").map((entry) => entry.content)).toEqual(["two", "one", "three"]);
    expect(host.queueEntries("s1")[0]?.priority).toBe(1);
    expect(await host.reorderTurn(owner, second.turn.id, "down")).toEqual({ moved: false });
    expect(host.queueEntries("s1").map((entry) => entry.content)).toEqual(["two", "one", "three"]);

    runtimeBusy = false;
    host.kick("s1");
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(runtime.prompts.map((prompt) => prompt.content)).toEqual(["two"]);
    await expect(host.reorderTurn(owner, second.turn.id, "down")).rejects.toMatchObject({ code: "CONFLICT" });
  });

  it("queues behind a pending contract approval and drains when planning leaves it", async () => {
    const { host, runtime } = build();
    host.ingest(envelope("s1", "rt_1", { type: "agent_start" }));
    host.ingest(envelope("s1", "rt_1", { type: "planning_state", state: "awaiting_approval", kind: "plan", proposalId: "p1", title: "T", question: "?" }));
    host.ingest(envelope("s1", "rt_1", { type: "agent_end", messageIds: [] }));
    const queued = await host.startTurn(owner, { sessionId: "s1", admission: "queue", input: { text: "later" }, context: { requestId: "r" } });
    expect(queued.turn.status).toBe("queued");
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(runtime.prompts).toHaveLength(0);
    host.ingest(envelope("s1", undefined, { type: "planning_state", state: "inactive" }));
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(runtime.prompts.map((prompt) => prompt.content)).toEqual(["later"]);
  });
});

describe("AgentHost gateway-principal restrictions (security §3.7)", () => {
  const permission = (requestId = "req_1") => ({
    type: "tool_permission_request" as const,
    request: { requestId, sessionId: "s1", toolCallId: "c1", toolName: "Bash", argsPreview: { command: "ls" }, risk: "high" as const, reason: "high risk" },
  });
  const gatewayDevice: Principal = {
    subject: "dev_gateway",
    roles: ["viewer", "controller", "approver"],
    pairedDevice: false,
    origin: "gateway",
  };

  it("(a) refuses allow-session from a gateway principal without the desktop class", async () => {
    const { host, approvals, received } = build({ allowRemoteSessionGrants: true });
    host.ingest(envelope("s1", "rt_1", permission()));
    const raised = received.find((event) => event.kind === "approval.requested");
    expect(raised).toBeTruthy();
    await expect(
      host.respondApproval(gatewayDevice, { approvalId: "req_1", decision: "allow-session", context: { requestId: "r" } }),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
    expect(approvals.tool).toEqual([]);
    // An ssh-origin approver with the same policy still gets the session grant.
    const sshApprover: Principal = { subject: "dev_ssh", roles: ["approver"], pairedDevice: true, origin: "ssh" };
    await host.respondApproval(sshApprover, { approvalId: "req_1", decision: "allow-session", context: { requestId: "r2" } });
    expect(approvals.tool).toEqual([{ requestId: "req_1", decision: "allow-session" }]);
  });

  it("(a) keeps the ssh path unchanged when grants are disabled", async () => {
    // With grants disabled the approval never offers `allow-session`, so an
    // ssh approver's attempt fails as INVALID_ARGUMENT — the pre-D665 behavior.
    const { host, approvals, received } = build();
    host.ingest(envelope("s1", "rt_1", permission()));
    expect(received.find((event) => event.kind === "approval.requested")).toBeTruthy();
    const sshApprover: Principal = { subject: "dev_ssh", roles: ["approver"], pairedDevice: true, origin: "ssh" };
    await expect(
      host.respondApproval(sshApprover, { approvalId: "req_1", decision: "allow-session", context: { requestId: "r" } }),
    ).rejects.toMatchObject({ code: "INVALID_ARGUMENT" });
    expect(approvals.tool).toEqual([]);
  });

  it("(b) clamps a gateway principal carrying approverOverride to the ceiling", async () => {
    // The Host ceiling is `ask` by default; the session is `auto`, so a policy
    // override would run at `auto` — a gateway principal must stay at `ask`.
    const { host, runtime } = build({ permissionMode: "auto" });
    const gatewayController: Principal = { ...gatewayDevice, roles: ["viewer", "controller", "approver"], approverOverride: true };
    await host.startTurn(gatewayController, {
      sessionId: "s1",
      input: { text: "gateway turn" },
      context: { requestId: "gw-turn" },
    });
    expect(runtime.prompts[0]?.effectivePermissionMode).toBe("ask");
    // The ssh-paired owner keeps the exemption and runs at the session mode.
    await host.startTurn(owner, { sessionId: "s1", admission: "queue", input: { text: "owner turn" }, context: { requestId: "own-turn" } });
    void runtime;
  });

  it("(c) keeps the ceiling applied when applyCeilingToPairedDevices is false", async () => {
    // Default policy: remoteMaxPermissionMode "ask", applyCeilingToPairedDevices false.
    const { host, runtime } = build({ permissionMode: "auto" });
    await host.startTurn(gatewayDevice, {
      sessionId: "s1",
      input: { text: "gateway turn" },
      context: { requestId: "gw-turn" },
    });
    expect(runtime.prompts[0]?.effectivePermissionMode).toBe("ask");
  });

  it("(d) lets a desktop-class device use allow-session and the approver override, as an SSH owner does", async () => {
    // ADR amendment 3, decision 4: a device the target Host admitted after
    // verifying a same-account computer's proof stands where an SSH-paired
    // owner stands, so the two gateway-origin restrictions do not apply to it.
    const desktopOwner: Principal = {
      subject: "dev_desktop",
      roles: ["owner"],
      pairedDevice: true,
      origin: "gateway",
      deviceClass: "desktop",
    };
    const { host, approvals, received, runtime } = build({ allowRemoteSessionGrants: true, permissionMode: "auto" });
    host.ingest(envelope("s1", "rt_1", permission()));
    expect(received.find((event) => event.kind === "approval.requested")).toBeTruthy();
    await host.respondApproval(desktopOwner, {
      approvalId: "req_1",
      decision: "allow-session",
      context: { requestId: "r" },
    });
    expect(approvals.tool).toEqual([{ requestId: "req_1", decision: "allow-session" }]);
    // …and it runs at the session mode rather than being clamped to the ceiling.
    await host.startTurn(
      { ...desktopOwner, approverOverride: true },
      { sessionId: "s1", admission: "queue", input: { text: "desktop turn" }, context: { requestId: "desk-turn" } },
    );
    expect(runtime.prompts.at(-1)?.effectivePermissionMode).toBe("auto");
  });

  it("(d) keeps a phone-grade device refused even when it claims the desktop class", async () => {
    // The class is what the proof earned, not a field a caller can set: the
    // desktop role set is required too, so a phone carrying `deviceClass` and
    // `owner` is still a phone for both restrictions.
    const { host, approvals } = build({ allowRemoteSessionGrants: true });
    host.ingest(envelope("s1", "rt_1", permission()));
    const forged: Principal = {
      subject: "dev_forged",
      roles: ["viewer", "controller", "approver"],
      pairedDevice: false,
      origin: "gateway",
      deviceClass: "desktop",
    };
    await expect(
      host.respondApproval(forged, { approvalId: "req_1", decision: "allow-session", context: { requestId: "r" } }),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
    expect(approvals.tool).toEqual([]);
  });
});

describe("AgentHost notification events (protocol §11.6)", () => {
  const permission = (requestId = "req_1") => ({
    type: "tool_permission_request" as const,
    request: {
      requestId,
      sessionId: "s1",
      toolCallId: "c1",
      toolName: "Bash",
      argsPreview: { command: "ls" },
      risk: "high" as const,
      reason: "high risk",
    },
  });
  const ask = (requestId = "ask_1") => ({
    type: "asktool_request" as const,
    request: {
      requestId,
      sessionId: "s1",
      toolCallId: "c9",
      questions: [{ question: "Which?", options: [{ label: "a" }] }],
    },
  });

  it("reports a pending question as the session's own status, and clears it when answered", async () => {
    const { host } = build({});
    const started = await host.startTurn(owner, { sessionId: "s1", input: { text: "go" }, context: { requestId: "s" } });
    expect((await host.snapshot("s1")).session.status).toBe("running");

    host.ingest(envelope("s1", started.turn.id, ask()));
    // §17.4.1: a phone reading `session/list` can tell a question from a busy turn.
    expect((await host.snapshot("s1")).session.status).toBe("waiting_input");

    await host.respondInput(owner, { inputId: "ask_1", answers: [["a"]], context: { requestId: "r" } });
    expect((await host.snapshot("s1")).session.status).toBe("running");
  });

  it("keeps the session waiting while a second question is still open", async () => {
    const { host } = build({});
    const started = await host.startTurn(owner, { sessionId: "s1", input: { text: "go" }, context: { requestId: "s" } });
    host.ingest(envelope("s1", started.turn.id, ask()));
    host.ingest(envelope("s1", started.turn.id, ask("ask_2")));

    await host.respondInput(owner, { inputId: "ask_1", answers: [["a"]], context: { requestId: "r" } });
    expect((await host.snapshot("s1")).session.status).toBe("waiting_input");
  });

  it("reports the four events and nothing else, with ids only", async () => {
    const seen: NotifyEvent[] = [];
    const { host } = build({ onNotifyEvent: (event) => seen.push(event) });

    const started = await host.startTurn(owner, { sessionId: "s1", input: { text: "go" }, context: { requestId: "s" } });
    host.ingest(envelope("s1", started.turn.id, permission()));
    host.ingest(envelope("s1", started.turn.id, ask()));
    host.endTurn("s1", started.turn.id, "completed");

    expect(seen.map((event) => event.kind)).toEqual(["approval.requested", "input.requested", "turn.completed"]);
    // Every event is ids, a count, and a timestamp: no prompt, no tool name, no text.
    for (const event of seen) {
      expect(Object.keys(event).sort()).toEqual(
        event.approvalId
          ? ["approvalId", "attentionCount", "kind", "occurredAt", "sessionId"]
          : ["attentionCount", "kind", "occurredAt", "sessionId"],
      );
      expect(event.sessionId).toBe("s1");
      expect(Number.isNaN(Date.parse(event.occurredAt))).toBe(false);
    }
    expect(seen[0]!.approvalId).toBe("req_1");
    expect(seen[1]!.approvalId).toBe("ask_1");
    // The count is what the badge shows: one approval; approval plus question;
    // then nothing left to decide (§17.6.2).
    expect(seen.map((event) => event.attentionCount)).toEqual([1, 2, 0]);
  });

  it("reports a failed turn as turn.failed", async () => {
    const seen: NotifyEvent[] = [];
    const { host } = build({ onNotifyEvent: (event) => seen.push(event) });
    const started = await host.startTurn(owner, { sessionId: "s1", input: { text: "go" }, context: { requestId: "s" } });
    host.endTurn("s1", started.turn.id, "failed", {
      error: { code: "AGENT_UNAVAILABLE", message: "runtime", retriable: true, traceId: "trace-1" },
    });
    expect(seen.map((event) => event.kind)).toEqual(["turn.failed"]);
  });

  it("stays quiet for an interrupted or canceled turn: the user did it themselves", async () => {
    const seen: NotifyEvent[] = [];
    const { host } = build({ onNotifyEvent: (event) => seen.push(event) });
    const started = await host.startTurn(owner, { sessionId: "s1", input: { text: "go" }, context: { requestId: "s" } });
    host.endTurn("s1", started.turn.id, "interrupted");
    expect(seen).toEqual([]);

    const cancelled = await host.startTurn(owner, { sessionId: "s1", input: { text: "again" }, context: { requestId: "s2" } });
    host.endTurn("s1", cancelled.turn.id, "canceled");
    expect(seen).toEqual([]);
  });

  it("settles a turn once: a second terminal report is dropped", async () => {
    const seen: NotifyEvent[] = [];
    const { host, received } = build({ onNotifyEvent: (event) => seen.push(event) });
    const started = await host.startTurn(owner, { sessionId: "s1", input: { text: "go" }, context: { requestId: "s" } });

    // The runtime reports the failure, then the agent's own end arrives for the
    // same turn. Both used to close it, and each close is its own notification:
    // one run produced two pushes, "failed" followed by "completed".
    host.ingest(
      envelope("s1", started.turn.id, {
        type: "error",
        error: { code: "PROVIDER_ERROR", message: "upstream refused", retriable: false, traceId: "" },
      }),
    );
    host.ingest(envelope("s1", started.turn.id, { type: "agent_end", messageIds: [] }));

    expect(seen.map((event) => event.kind)).toEqual(["turn.failed"]);
    expect(received.filter((event) => event.kind === "turn.failed")).toHaveLength(1);
    expect(received.filter((event) => event.kind === "turn.completed")).toHaveLength(0);
    expect(host.getTurn(started.turn.id)?.status).toBe("failed");
  });

  it("drops a repeat terminal report that names no turn", async () => {
    const seen: NotifyEvent[] = [];
    const { host } = build({ onNotifyEvent: (event) => seen.push(event) });
    const started = await host.startTurn(owner, { sessionId: "s1", input: { text: "go" }, context: { requestId: "s" } });
    host.ingest(envelope("s1", started.turn.id, { type: "agent_end", messageIds: [] }));

    // The same end arrives again without a turn id. The session is already idle,
    // and closing it again would announce a turn that is over.
    host.ingest(envelope("s1", undefined, { type: "agent_end", messageIds: [] }));
    expect(seen.map((event) => event.kind)).toEqual(["turn.completed"]);
  });


  it("carries the reason when this Host settles a failed turn itself", async () => {
    const { host, received } = build();
    const started = await host.startTurn(owner, { sessionId: "s1", input: { text: "go" }, context: { requestId: "s" } });
    host.endTurn("s1", started.turn.id, "failed", {
      error: { code: "TURN_ABORTED", message: "the runtime went away", retriable: false, traceId: "" },
    });

    // The phone's failure banner reads exactly this path. An empty payload left
    // a settled failure with nothing to display.
    const closed = received.find((event) => event.kind === "turn.failed");
    expect((closed?.payload as { event?: { error?: { message?: string } } }).event?.error?.message).toBe(
      "the runtime went away",
    );
  });

  it("never lets a failing listener affect the turn or the approval it describes", async () => {
    const { host, approvals } = build({
      onNotifyEvent: () => {
        throw new Error("the notifier is broken");
      },
    });
    const started = await host.startTurn(owner, { sessionId: "s1", input: { text: "go" }, context: { requestId: "s" } });
    // The approval still lands, and the turn still settles.
    host.ingest(envelope("s1", started.turn.id, permission()));
    expect(approvals.pending).toEqual([]);
    host.endTurn("s1", started.turn.id, "completed");
    expect(await host.workSnapshot("s1")).toMatchObject({ state: "idle" });
  });
});

describe("AgentHost idle release", () => {
  function buildReleasable(
    options: { idleSessionReleaseMs?: number; idleSweepIntervalMs?: number } = {},
  ) {
    const runtime = new FakeRuntime();
    const sessions = new FakeSessions();
    sessions.summaries.set("s1", summary("s1"));
    sessions.summaries.set("s2", summary("s2"));
    const approvals = new FakeApprovals();
    const clock = new FixedClock();
    const host = new AgentHost({
      runtime,
      sessions,
      approvals,
      clock,
      ids: new SeqIds(),
      limits: { maxQueuedTurnsPerSession: 2 },
      idleSessionReleaseMs: options.idleSessionReleaseMs ?? 60_000,
      idleSweepIntervalMs: options.idleSweepIntervalMs ?? 0,
    });
    return { runtime, sessions, approvals, clock, host };
  }

  it("releases a session, keeps its revision monotonic and resyncs an old cursor", async () => {
    const { host } = buildReleasable({ idleSessionReleaseMs: 1_000 });
    const subscription = host.subscribe(
      viewer,
      { scope: "session", sessionId: "s1" },
      { deliver: () => {}, close: () => {} },
    );
    const epoch = subscription.starting.epoch;
    host.ingest(envelope("s1", "rt_1", { type: "agent_start" }));
    host.ingest(envelope("s1", "rt_1", { type: "agent_end", messageIds: [] }));
    const before = (await host.workSnapshot("s1")).revision;
    expect(before).toBeGreaterThan(0);
    host.unsubscribe(subscription.subscriptionId, "s1");

    expect(host.forgetSession("s1")).toBe(true);
    expect(host.retainedSessionIds()).toEqual([]);
    expect(host.eventStreamStats().streams).toBe(0);

    // The recreated state continues the revision sequence instead of restarting
    // at zero, so a client holding an older expected revision is not surprised.
    expect((await host.workSnapshot("s1")).revision).toBe(before);

    const resubscribed = host.subscribe(
      viewer,
      { scope: "session", sessionId: "s1", after: { epoch, sequence: 1 } },
      { deliver: () => {}, close: () => {} },
    );
    expect(resubscribed.replayComplete).toBe(false);
    expect(resubscribed.resyncReason).toBe("epoch");
  });

  it("releases only sessions that nothing can resume", async () => {
    const { host, clock } = buildReleasable({ idleSessionReleaseMs: 1_000 });
    host.ingest(envelope("s1", "rt_1", { type: "agent_start" }));
    await host.startTurn(owner, {
      sessionId: "s2",
      admission: "queue",
      input: { text: "later" },
      context: { requestId: "q-1" },
    });
    clock.current += 60_000;
    // s1 has a running turn, s2 a queued one: neither may be released.
    expect(host.sweepIdleSessions()).toEqual([]);
    expect(host.retainedSessionIds().sort()).toEqual(["s1", "s2"]);

    host.ingest(envelope("s1", "rt_1", { type: "agent_end", messageIds: [] }));
    clock.current += 60_000;
    expect(host.sweepIdleSessions()).toEqual(["s1"]);
    expect(host.retainedSessionIds()).toEqual(["s2"]);
  });

  it("stops sweeping after dispose", async () => {
    vi.useFakeTimers();
    try {
      const { host, clock } = buildReleasable({ idleSessionReleaseMs: 500, idleSweepIntervalMs: 1_000 });
      host.ingest(envelope("s1", "rt_1", { type: "agent_start" }));
      host.ingest(envelope("s1", "rt_1", { type: "agent_end", messageIds: [] }));
      host.startIdleSweep();
      clock.current += 5_000;
      vi.advanceTimersByTime(1_000);
      expect(host.retainedSessionIds()).toEqual([]);

      host.ingest(envelope("s1", "rt_2", { type: "agent_start" }));
      host.ingest(envelope("s1", "rt_2", { type: "agent_end", messageIds: [] }));
      host.dispose();
      clock.current += 600_000;
      vi.advanceTimersByTime(60_000);
      expect(host.retainedSessionIds()).toEqual(["s1"]);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("session checklist (RACP §5.8)", () => {
  const rows: SessionTodo[] = [
    { content: "read the spec", status: "completed", priority: "high" },
    { content: "write the code", status: "in_progress", priority: "medium" },
    { content: "ship it", status: "pending", priority: "low" },
  ];
  const snapshot = (revision: number, todos: SessionTodo[] = rows): SessionTodoSnapshot => ({
    sessionId: "s1",
    todos,
    revision,
    updatedAt: Date.parse("2026-09-10T00:00:05.000Z"),
  });
  const list = (revision: number, todos: SessionTodo[] = rows) => ({
    revision,
    updatedAt: "2026-09-10T00:00:05.000Z",
    items: todos,
  });

  it("carries the committed checklist on attach and on the snapshot", async () => {
    const { host, sessions } = build();
    sessions.todosBySession.set("s1", snapshot(3));
    const attached = await host.attach(viewer, { sessionId: "s1" });
    expect(attached.session.todos).toEqual(list(3));
    expect((await host.snapshot("s1")).session.todos).toEqual(list(3));
  });

  it("carries it for an attach that asks for no snapshot", async () => {
    const { host, sessions } = build();
    sessions.todosBySession.set("s1", snapshot(1, rows.slice(1)));
    const attached = await host.attach(viewer, { sessionId: "s1", includeSnapshot: false });
    expect(attached.snapshot).toBeUndefined();
    expect(attached.session.todos?.items).toEqual(rows.slice(1));
  });

  it("reports no checklist for a session that has none", async () => {
    const { host } = build();
    expect((await host.attach(viewer, { sessionId: "s1" })).session.todos).toBeUndefined();
  });

  it("stays valid when the session port keeps no checklists at all", async () => {
    const port: SessionPort = {
      async get(sessionId) {
        return sessionId === "s1" ? summary("s1") : null;
      },
      async history() {
        return { items: [], hasMore: false };
      },
    };
    const host = new AgentHost({
      runtime: new FakeRuntime(),
      sessions: port,
      approvals: new FakeApprovals(),
      clock: new FixedClock(),
      ids: new SeqIds(),
    });
    const attached = await host.attach(viewer, { sessionId: "s1" });
    expect(attached.session.todos).toBeUndefined();
  });

  it("republishes a committed checklist on session.changed", async () => {
    const { host, received } = build();
    host.applyTodosChanged(snapshot(2));
    const change = received.filter((event) => event.kind === "session.changed").at(-1);
    expect(change?.payload).toEqual({ sessionId: "s1", todos: list(2) });
    // The attach that follows must not go backwards to nothing: the write is
    // held on the session state, not only published once.
    expect((await host.snapshot("s1")).session.todos).toEqual(list(2));
  });

  it("drops a checklist the Host already replaced", async () => {
    const { host, received } = build();
    host.applyTodosChanged(snapshot(5));
    const marks = received.length;
    host.applyTodosChanged(snapshot(4, rows.slice(0, 1)));
    expect(received.length).toBe(marks);
    expect((await host.snapshot("s1")).session.todos).toEqual(list(5));
  });
});

/**
 * The waiting channel's phone and MCP path (employee mode 0.5 slice 4a).
 *
 * The desktop's own cards resolve a request through Main's IPC, which tells the
 * host to close its waiting record itself. A phone (RACP) or an MCP client never
 * touches that code: it answers the Host, so the Host has to say which runtime
 * request was settled — otherwise the task keeps showing `person/answer` until
 * its turn ends. These tests pin the id that is reported, which is the only thing
 * the waiting record can be closed by.
 */
describe("AgentHost interactive resolutions", () => {
  const permission = (requestId = "req_1") => ({
    type: "tool_permission_request" as const,
    request: {
      requestId,
      sessionId: "s1",
      toolCallId: "c1",
      toolName: "Bash",
      argsPreview: { command: "ls" },
      risk: "high" as const,
      reason: "high risk",
    },
  });

  it("reports an approval by the runtime request id, once", async () => {
    const resolved: Array<{ sessionId: string; requestId: string }> = [];
    const { host } = build({ onInteractiveResolved: (event) => resolved.push(event) });
    host.ingest(envelope("s1", "rt_1", { type: "agent_start" }));
    host.ingest(envelope("s1", "rt_1", permission()));

    await host.respondApproval(approver, {
      approvalId: "req_1",
      decision: "allow-once",
      context: { requestId: "r" },
    });
    expect(resolved).toEqual([{ sessionId: "s1", requestId: "req_1" }]);

    // An answer that arrives after the fact is not a second resolution: the
    // record was closed by the first one.
    await host.respondApproval(owner, {
      approvalId: "req_1",
      decision: "deny",
      context: { requestId: "r2" },
    });
    expect(resolved).toHaveLength(1);
  });

  it("reports an ask answer by the runtime request id, once", async () => {
    const resolved: Array<{ sessionId: string; requestId: string }> = [];
    const { host, runtime } = build({ onInteractiveResolved: (event) => resolved.push(event) });
    host.ingest(envelope("s1", "rt_1", { type: "agent_start" }));
    host.ingest(
      envelope("s1", "rt_1", {
        type: "asktool_request",
        request: {
          requestId: "ask_1",
          sessionId: "s1",
          toolCallId: "c1",
          questions: [{ question: "Which branch?", options: ["main", "release"] }],
        },
      }),
    );
    const [pending] = (await host.snapshot("s1")).pendingInputs;
    expect(pending).toBeDefined();

    await host.respondInput(owner, {
      inputId: pending!.id,
      answers: [["main"]],
      context: { requestId: "r" },
    });
    // The runtime's own id, not the Host's input id: that is what the waiting
    // record was opened with.
    expect(resolved).toEqual([{ sessionId: "s1", requestId: "ask_1" }]);
    expect(runtime.inputs.at(-1)).toMatchObject({ requestId: "ask_1" });

    // A second answer for the same input is refused and reports nothing.
    await expect(
      host.respondInput(owner, {
        inputId: pending!.id,
        answers: [["main"]],
        context: { requestId: "r2" },
      }),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
    expect(resolved).toHaveLength(1);
  });
});
