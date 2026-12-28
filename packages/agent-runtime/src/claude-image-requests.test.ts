/**
 * [INPUT]: Real provider binding/Anthropic adapter, generated PNGs and mock HTTP.
 * [OUTPUT]: Request-boundary regressions for Claude many-image history and repair.
 * [POS]: Offline integration coverage; no user history or real model traffic.
 * [PROTOCOL]: Update this header when dependencies or responsibility change.
 */
import { deflateSync, zstdDecompressSync } from "node:zlib";
import { describe, expect, it, vi } from "vitest";
import { createAssistantMessageEventStream, normalizeContext, type Message, type SimpleStreamOptions } from "@earendil-works/pi-ai";
import { probeBase64ImageDimensions } from "@minih-agent/shared";
import { buildProviderModel, createProviderModels, type RuntimeProviderConfig } from "./provider-binding.js";
import { withClaudeImageRequests } from "./claude-image-requests.js";
import { resizeRequestImage } from "./request-image-resize.js";
import { runKeepWarmRequest } from "./keep-warm.js";
import { assembleProviderRequest } from "./provider-request.js";
import { createProviderRetryStream } from "./provider-retry.js";
import { subagentModelBinding } from "./subagent-model-binding.js";
import { modelConfigFromPi } from "./model-capabilities.js";

const routerSizeError = "Claude image dimensions exceed the allowed limit (image_dimensions_too_large). Resize the images and retry.";

const workers = vi.hoisted(() => ({ starts: 0, onStart: undefined as (() => void) | undefined }));
vi.mock("node:worker_threads", async (original) => {
  const real = await original<typeof import("node:worker_threads")>();
  return { ...real, Worker: class extends real.Worker {
    constructor(...args: ConstructorParameters<typeof real.Worker>) {
      super(...args);
      workers.starts++;
      workers.onStart?.();
    }
  } };
});

function png(width: number, height: number): string {
  function chunk(name: string, data: Buffer): Buffer {
    const body = Buffer.concat([Buffer.from(name), data]);
    let crc = 0xffffffff;
    for (const byte of body) {
      crc ^= byte;
      for (let i = 0; i < 8; i++) crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
    }
    const prefix = Buffer.alloc(4), suffix = Buffer.alloc(4);
    prefix.writeUInt32BE(data.length);
    suffix.writeUInt32BE((crc ^ 0xffffffff) >>> 0);
    return Buffer.concat([prefix, body, suffix]);
  }
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width); header.writeUInt32BE(height, 4);
  header.set([8, 6, 0, 0, 0], 8);
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk("IHDR", header),
    chunk("IDAT", deflateSync(Buffer.alloc((width * 4 + 1) * height))), chunk("IEND", Buffer.alloc(0)),
  ]).toString("base64");
}
const small = png(12, 10);
// Most cases need real pixels, not a large decode. One case below keeps the reported geometry.
const large = png(3708, 40);
const portrait = png(2828, 30);
const image = (data: string) => ({ type: "image" as const, data, mimeType: "image/png" });
const provider: RuntimeProviderConfig = {
  id: "fixture", name: "Fixture", vendorKey: "minih-router", baseUrl: "https://fixture.invalid/v1",
  modelId: "claude-sonnet-4-6", apiStyle: "anthropic_messages", apiKey: "fixture",
  supportsReasoning: false, supportedThinkingLevels: ["off"],
};
function history(count: number): Message[] {
  const model = buildProviderModel(provider);
  return [
    { role: "user", timestamp: 1, content: [ { type: "text", text: "original prompt" }, image(large), image(portrait) ] },
    { role: "assistant", timestamp: 2, api: model.api, provider: model.provider, model: model.id,
      content: [{ type: "toolCall", id: "read_1", name: "Read", arguments: {} }], stopReason: "toolUse",
      usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } } },
    { role: "toolResult", timestamp: 3, toolCallId: "read_1", toolName: "Read", isError: false,
      content: [{ type: "text", text: "Read text stays" }, ...Array.from({ length: count - 2 }, () => image(small))] },
    { role: "user", timestamp: 4, content: "continue with text only" },
  ];
}
type WireImage = { type: "image"; source: { data: string } };
function wireImages(value: unknown): WireImage[] {
  if (Array.isArray(value)) return value.flatMap(wireImages);
  if (!value || typeof value !== "object") return [];
  if (Reflect.get(value, "type") === "image") return [value as WireImage];
  return Object.values(value).flatMap(wireImages);
}
const ok = () => new Response('event: message_start\ndata: {"type":"message_start","message":{"id":"m","model":"claude-sonnet-4-6","usage":{"input_tokens":1,"output_tokens":0}}}\n\nevent: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":1}}\n\nevent: message_stop\ndata: {"type":"message_stop"}\n\n', { headers: { "content-type": "text/event-stream" } });
async function request(messages: Message[], config = provider, reject?: (attempt: number) => string | { message: string; code?: string; error_code?: string } | undefined, lowLevel = false, extra: SimpleStreamOptions = {}) {
  const model = { ...buildProviderModel(config), input: ["text", "image"] as ("text" | "image")[] };
  const bodies: unknown[] = [];
  const models = createProviderModels(config, model);
  const options = { ...extra, maxRetries: 0, fetch: async (_url: unknown, init?: RequestInit) => {
    bodies.push(JSON.parse(String(init?.body)));
    const error = reject?.(bodies.length);
    return error ? new Response(JSON.stringify({ type: "error", error: { type: "invalid_request_error", ...(typeof error === "string" ? { message: error } : error) } }), { status: 400 }) : ok();
  } };
  const result = await (lowLevel ? models.stream(model, { messages }, options) : models.streamSimple(model, { messages }, options)).result();
  return { result, bodies };
}

describe("Claude request image projection", () => {
  it.each([20, 21, 24, 32])("counts user + nested tool images in restored text-only continuation: %i", async (count) => {
    const messages = history(count), original = structuredClone(messages);
    const { result, bodies } = await request(messages);
    expect(result.stopReason).toBe("stop");
    expect(bodies).toHaveLength(1);
    const images = wireImages(bodies[0]);
    expect(images).toHaveLength(count);
    const limit = count > 20 ? 3000 : 8000;
    for (const block of images) {
      const dimensions = probeBase64ImageDimensions(block.source.data)!;
      expect(Math.max(dimensions.width, dimensions.height)).toBeLessThanOrEqual(limit);
    }
    expect(images[0]?.source.data === large).toBe(count <= 20);
    expect(images[1]?.source.data).toBe(portrait);
    expect(images[2]?.source.data).toBe(small);
    expect(JSON.stringify(bodies[0])).toContain("read_1");
    expect(JSON.stringify(bodies[0])).toContain("Read text stays");
    expect(messages).toEqual(original);
  });
  it("repairs a precise Router dimensions 400 once through the low-level stream", async () => {
    const { result, bodies } = await request(history(21), provider, (attempt) => attempt === 1 ? routerSizeError : undefined, true);
    expect(result.stopReason).toBe("stop");
    expect(bodies).toHaveLength(2);
    expect(probeBase64ImageDimensions(wireImages(bodies[0])[0]!.source.data)?.width).toBe(3000);
    expect(probeBase64ImageDimensions(wireImages(bodies[1])[0]!.source.data)?.width).toBe(2000);
  });
  it("leaves a non-Claude on the Anthropic protocol untouched", async () => {
    const { result, bodies } = await request(history(21), { ...provider, modelId: "kimi-k2" });
    expect(result.stopReason).toBe("stop");
    expect(wireImages(bodies[0])[0]!.source.data).toBe(large);
  });
  it("repairs the native many-image error but never an ordinary 400", async () => {
    const native = "messages.3.content.2.image.source.base64.data: At least one of the image dimensions exceed max allowed size for many-image requests: 2000 pixels";
    const restored = history(21);
    const repaired = await request(restored, provider, (attempt) => attempt === 1 ? native : undefined);
    expect(repaired.result.stopReason).toBe("stop");
    expect(repaired.bodies).toHaveLength(2);
    const ordinary = await request(restored, provider, () => "invalid tool schema");
    expect(ordinary.result.stopReason).toBe("error");
    expect(ordinary.bodies).toHaveLength(1);
    expect(ordinary.result.errorMessage).toContain("invalid tool schema");
  });
  it("stops after one unsuccessful image repair with a safe /compact hint", async () => {
    const failed = await request(history(21), provider, () => routerSizeError);
    expect(failed.bodies).toHaveLength(2);
    expect(failed.result.stopReason).toBe("error");
    expect(failed.result.errorMessage).toContain("/compact");
    expect(failed.result.errorMessage).not.toContain("private-provider-detail");
  });
  it("does not resend when images cannot be made smaller", async () => {
    const failed = await request([{ role: "user", timestamp: 1, content: [image(small)] }], provider, () => routerSizeError);
    expect(failed.bodies).toHaveLength(1);
    expect(failed.result.errorMessage).toContain("/compact");
  });
  it("keeps the >8000 gate and degrades undecodable or costly images in place", async () => {
    const header = Buffer.from(large, "base64").subarray(0, 33);
    const corrupt = header.toString("base64");
    const oversized = Buffer.from(header); oversized.writeUInt32BE(8001, 16);
    const costly = Buffer.from(header); costly.writeUInt32BE(7999, 16); costly.writeUInt32BE(7999, 20);
    const messages: Message[] = [{ role: "user", timestamp: 1, content: [
      { type: "text", text: "before" }, image(corrupt), image(oversized.toString("base64")), image(costly.toString("base64")),
      ...Array.from({ length: 20 }, () => image(small)), { type: "text", text: "after" },
    ] }];
    const original = structuredClone(messages);
    const { result, bodies } = await request(messages);
    expect(result.stopReason).toBe("stop");
    expect(wireImages(bodies[0])).toHaveLength(20);
    expect(JSON.stringify(bodies[0])).toContain("safe resizing failed");
    expect(JSON.stringify(bodies[0])).toContain("8000 px longest-edge limit");
    expect(JSON.stringify(bodies[0])).toContain("before");
    expect(JSON.stringify(bodies[0])).toContain("after");
    expect(messages).toEqual(original);
  });
  it("reuses successful weak-cache pixels for keep-warm and previous-model summary suffixes", async () => {
    const messages = history(21), before = workers.starts;
    const original = structuredClone(messages);
    const first = await request(messages);
    const afterFirst = workers.starts;
    expect(afterFirst - before).toBe(1);
    const warm = await request([...messages, { role: "user", timestamp: 5, content: "Reply with OK." }]);
    const summary = await request([...messages, { role: "user", timestamp: 6, content: "Summarize the conversation." }]);
    expect(workers.starts).toBe(afterFirst);
    expect(wireImages(warm.bodies[0])).toEqual(wireImages(first.bodies[0]));
    expect(wireImages(summary.bodies[0])).toEqual(wireImages(first.bodies[0]));
    expect(messages).toEqual(original);
    const firstImage = (messages[0]!.content as ReturnType<typeof image>[])[1]!;
    firstImage.data = png(3600, 100);
    await request(messages);
    expect(workers.starts).toBe(afterFirst + 1);
  });
  it("does not cache failed decoding and cancels active preparation before any HTTP request", async () => {
    const corrupt = image(Buffer.from(large, "base64").subarray(0, 33).toString("base64"));
    const before = workers.starts;
    expect(await resizeRequestImage(corrupt, 3000)).toBeUndefined();
    expect(await resizeRequestImage(corrupt, 3000)).toBeUndefined();
    expect(workers.starts).toBe(before + 2);
    const abort = new AbortController();
    workers.onStart = () => queueMicrotask(() => abort.abort());
    const messages = history(21);
    try {
      const cancelled = await request(messages, provider, undefined, false, { signal: abort.signal });
      expect(cancelled.result.stopReason).toBe("aborted");
      expect(cancelled.bodies).toHaveLength(0);
    } finally { workers.onStart = undefined; }
    const afterAbort = workers.starts;
    expect((await request(messages)).result.stopReason).toBe("stop");
    expect(workers.starts).toBe(afterAbort + 1);
  });
  it("never repairs after a start or tool event has escaped", async () => {
    const model = buildProviderModel(provider);
    let calls = 0;
    const prior = (await request(history(20), provider, () => routerSizeError)).result;
    const wrapped = withClaudeImageRequests({ stream: () => { throw new Error("unused"); }, streamSimple: () => {
      calls++;
      const stream = createAssistantMessageEventStream();
      stream.push({ type: "start", partial: prior });
      stream.push({ type: "toolcall_start", contentIndex: 0, partial: prior });
      stream.push({ type: "error", reason: "error", error: { ...prior, errorMessage: `400 ${routerSizeError}` } });
      stream.end(prior);
      return stream;
    } });
    const result = await wrapped.streamSimple(model, normalizeContext({ messages: history(21) })).result();
    expect(calls).toBe(1);
    expect(result.stopReason).toBe("error");
    expect(result.errorMessage).toContain("/compact");
  });
  it("does not mistake a tool example containing a size-code token for an image rejection", async () => {
    const failed = await request(history(21), provider, () => "invalid tool argument example image_dimensions_too_large");
    expect(failed.bodies).toHaveLength(1);
    expect(failed.result.errorMessage).toContain("invalid tool argument example");
  });
  it("recognizes the second native dimensions error shape", async () => {
    const native = "messages.3.content.2.image.source.base64.data: image exceeds 2000 pixels maximum for many-image requests";
    const repaired = await request(history(21), provider, (attempt) => attempt === 1 ? native : undefined);
    expect(repaired.result.stopReason).toBe("stop");
    expect(repaired.bodies).toHaveLength(2);
  });
  it("marks the real keep-warm entry so it sends one request even on a precise dimensions 400", async () => {
    const model = { ...buildProviderModel(provider), input: ["text", "image"] as ("text" | "image")[] };
    const models = createProviderModels(provider, model);
    const bodies: unknown[] = [];
    const assembled = assembleProviderRequest({ provider, model,
      context: normalizeContext({ messages: history(21) }), sessionId: "warm-fixture", base: {},
      baseFetch: async (_url, init) => {
        const bytes = await new Response(init?.body).arrayBuffer();
        bodies.push(JSON.parse((new Headers(init?.headers).get("content-encoding") === "zstd" ? zstdDecompressSync(bytes) : Buffer.from(bytes)).toString("utf8")));
        return new Response(JSON.stringify({ error: { message: routerSizeError, type: "invalid_request_error" } }), { status: 400 });
      }, maxRetries: 0, omitThinking: false, withHooks: (options) => options, capture: () => {},
    });
    const outcome = await runKeepWarmRequest({ options: assembled.options, earlyUsage: true, abort: () => {},
      stream: (options) => models.streamSimple(model, assembled.context, options),
    });
    expect(outcome.ok).toBe(false);
    expect(bodies).toHaveLength(1);
    expect(probeBase64ImageDimensions(wireImages(bodies[0])[0]!.source.data)?.width).toBe(3000);
  });
  it("retains the once-only repair budget across an outer 503 retry", async () => {
    const model = { ...buildProviderModel(provider), input: ["text", "image"] as ("text" | "image")[] };
    const models = createProviderModels(provider, model), messages = history(21);
    const edges: number[] = [];
    let transient = 0;
    const options: SimpleStreamOptions = { fetch: async (_url, init) => {
      const body: unknown = JSON.parse(String(init?.body));
      edges.push(probeBase64ImageDimensions(wireImages(body)[0]!.source.data)!.width);
      const status = edges.length === 2 ? 503 : 400;
      return new Response(JSON.stringify({ error: { type: "invalid_request_error", message: status === 400 ? routerSizeError : "temporarily unavailable" } }), { status });
    } };
    const result = await createProviderRetryStream(model, { messages }, options,
      (attempt) => models.streamSimple(model, { messages }, attempt), {
        claim: (error) => error.retriable && transient++ < 1 ? 1 : undefined,
        headers: () => undefined, sleep: async () => {},
      }).result();
    expect(edges).toEqual([3000, 2000, 2000]);
    expect(result.stopReason).toBe("error");
    expect(result.errorMessage).toContain("/compact");
  });
  it.each(["messages.3.content.2.tool_result.content.1.image.source.base64.data", "messages.3.content.2.tool_result.content.1"])("repairs an oversized tool-result image for the native path %s", async (path) => {
    const messages = history(21);
    const user = messages[0]!, tool = messages[2]!;
    if (user.role !== "user" || !Array.isArray(user.content) || tool.role !== "toolResult") throw new Error("fixture shape");
    user.content = [{ type: "text", text: "user text" }, image(small), image(small)];
    tool.content[1] = image(large);
    const original = structuredClone(messages);
    const result = await request(messages, provider, (attempt) => attempt === 1 ? `${path}: At least one of the image dimensions exceed max allowed size for many-image requests: 2000 pixels` : undefined);
    expect(result.result.stopReason).toBe("stop");
    expect(result.bodies).toHaveLength(2);
    expect(wireImages(result.bodies[1]).some((block) => probeBase64ImageDimensions(block.source.data)?.width === 2000)).toBe(true);
    expect(messages).toEqual(original);
  });
  it("counts after >8000 omission so twenty remaining images are not resized", async () => {
    const tooTall = Buffer.from(large, "base64").subarray(0, 33);
    tooTall.writeUInt32BE(8001, 20);
    const messages: Message[] = [{ role: "user", timestamp: 1, content: [image(large), ...Array.from({ length: 19 }, () => image(small)), image(tooTall.toString("base64"))] }];
    const { bodies } = await request(messages);
    expect(wireImages(bodies[0])).toHaveLength(20);
    expect(wireImages(bodies[0])[0]!.source.data).toBe(large);
    expect(JSON.stringify(bodies[0])).toContain("8000 px longest-edge limit");
  });
  it("proportionally prepares the reported full-size attachments once", async () => {
    const messages = history(24), user = messages[0]!;
    if (user.role !== "user") throw new Error("fixture shape");
    user.content = [{ type: "text", text: "full-size attachments" }, image(png(3708, 1782)), image(png(2828, 1970))];
    const { bodies, result } = await request(messages);
    expect(result.stopReason).toBe("stop");
    const outgoing = wireImages(bodies[0]);
    expect(probeBase64ImageDimensions(outgoing[0]!.source.data)).toEqual({ width: 3000, height: 1442 });
    expect(probeBase64ImageDimensions(outgoing[1]!.source.data)).toEqual({ width: 2828, height: 1970 });
  }, 20_000);
  it.each(["code", "error_code"])("accepts exact structured %s without exposing private provider text", async (field) => {
    const failed = await request(history(21), provider, () => ({ message: "private-provider-detail", [field]: "image_dimensions_too_large" }));
    expect(failed.bodies).toHaveLength(2);
    expect(failed.result.errorMessage).toContain("/compact");
    expect(failed.result.errorMessage).not.toContain("private-provider-detail");
  });
  it.each(["0", "-1", "1.5"])("does not repair native errors with invalid pixel limit %s", async (pixels) => {
    const failed = await request(history(21), provider, () => `image exceeds ${pixels} pixels maximum for many-image requests`);
    expect(failed.bodies).toHaveLength(1);
  });
  it("protects the delegate public stream with the same real adapter and Router fetch", async () => {
    const config = { ...provider, modelConfig: modelConfigFromPi({ ...buildProviderModel(provider), input: ["text", "image"] }) };
    const binding = subagentModelBinding({ provider: config, thinkingLevel: "off", sessionId: "delegate-fixture" }, { claim: () => undefined });
    const bodies: unknown[] = [];
    const messages = history(21), original = structuredClone(messages);
    const stream = await binding.streamFn(binding.model, normalizeContext({ messages }), { fetch: async (_url, init) => {
      const bytes = await new Response(init?.body).arrayBuffer();
      bodies.push(JSON.parse((new Headers(init?.headers).get("content-encoding") === "zstd" ? zstdDecompressSync(bytes) : Buffer.from(bytes)).toString("utf8")));
      return ok();
    } });
    expect((await stream.result()).stopReason).toBe("stop");
    expect(bodies).toHaveLength(1);
    expect(wireImages(bodies[0])).toHaveLength(21);
    expect(probeBase64ImageDimensions(wireImages(bodies[0])[0]!.source.data)?.width).toBe(3000);
    expect(messages).toEqual(original);
  });
});
