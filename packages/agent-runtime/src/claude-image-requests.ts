/**
 * [INPUT]: Final provider transcript, actual model identity and bounded Photon resize.
 * [OUTPUT]: Claude-only request copies and one pre-stream dimension repair.
 * [POS]: Shared adapter decoration for parent, delegates, one-shot and keep-warm.
 * [PROTOCOL]: Update this header when dependencies or responsibility change.
 */
import {
  createAssistantMessageEventStream,
  type Api, type AssistantMessage, type ImageContent, type Message, type Model,
  type ProviderStreams, type StreamFunction, type StreamOptions, type TranscriptContext,
} from "@earendil-works/pi-ai";
import { probeBase64ImageDimensions } from "@minih-agent/shared";
import { omitOversizedImages } from "./image-admission.js";
import { checkImageRequestAbort, resizeRequestImage } from "./request-image-resize.js";
import { imageRequestState } from "./image-request-policy.js";

const MANY_IMAGE_EDGE = 3000;
const REPAIR_EDGE = 2000;
const DIMENSION_FAILURE = "400: Claude rejected image dimensions. Use /compact to reduce historical images, or start a new conversation with smaller images.";
const OMITTED = "[Image omitted from this model request: safe resizing failed or exceeded resource limits. The original is unchanged. Tell the user this image was omitted; suggest /compact or a smaller image if needed.]";

/** Model identity, not wire protocol: Router and other gateways can serve non-Claude. */
function isClaude(model: Model<Api>): boolean {
  return /(?:^|[/.:_-])claude(?:$|[/.:_-]|\d)/i.test(model.id);
}
function images(messages: Message[]): ImageContent[] {
  return messages.flatMap((message) =>
    (message.role === "user" || message.role === "toolResult") && Array.isArray(message.content)
      ? message.content.filter((block): block is ImageContent => block.type === "image") : []);
}
function exceeds(image: ImageContent, edge: number): boolean {
  const dimensions = probeBase64ImageDimensions(image.data);
  return dimensions !== undefined && Math.max(dimensions.width, dimensions.height) > edge;
}
/** Only exact image-size rejection shapes may change a request. */
function dimensionRejection(message: AssistantMessage): boolean {
  const match = message.errorMessage?.match(/^\s*400\b\s*:?\s*([\s\S]*)$/);
  if (message.stopReason !== "error" || !match) return false;
  let text = match[1]!.trim();
  if (text.startsWith("{")) {
    try {
      const body: unknown = JSON.parse(text);
      if (!body || typeof body !== "object") return false;
      const detail: unknown = Reflect.get(body, "error");
      const error = detail && typeof detail === "object" ? detail : body;
      if (Reflect.get(error, "code") === "image_dimensions_too_large" || Reflect.get(error, "error_code") === "image_dimensions_too_large") return true;
      const reported: unknown = Reflect.get(error, "message");
      if (typeof reported !== "string") return false;
      text = reported.trim();
    } catch { return false; }
  }
  if (text === "Claude image dimensions exceed the allowed limit (image_dimensions_too_large). Resize the images and retry.") return true;
  const native = text.replace(/^messages\.\d+\.content\.\d+(?:\.tool_result\.content\.\d+)*(?:\.image(?:\.source(?:\.base64(?:\.data)?)?)?)?:\s*/i, "");
  return /^At least one of the image dimensions exceed max allowed size for many-image requests: [1-9]\d* pixels$/i.test(native) ||
    /^image exceeds [1-9]\d* pixels maximum for many-image requests$/i.test(native);
}
async function project(context: TranscriptContext, edge: number, signal?: AbortSignal): Promise<TranscriptContext> {
  // Keep the existing >8000 gate before the stricter many-image gate.
  const admitted = omitOversizedImages(context.messages);
  const replacements = new Map<ImageContent, ImageContent | { type: "text"; text: string }>();
  for (const image of images(admitted)) {
    checkImageRequestAbort(signal);
    if (!exceeds(image, edge) || replacements.has(image)) continue;
    let resized: ImageContent | undefined;
    try {
      resized = await resizeRequestImage(image, edge, signal);
    } catch {
      checkImageRequestAbort(signal);
      // Decoder/worker details can contain paths or source data. Never forward them.
    }
    replacements.set(image, resized ?? { type: "text", text: OMITTED });
  }
  checkImageRequestAbort(signal);
  if (replacements.size === 0) return admitted === context.messages ? context : { ...context, messages: admitted };
  return { ...context, messages: admitted.map((message) => {
    if ((message.role !== "user" && message.role !== "toolResult") || !Array.isArray(message.content)) return message;
    if (!message.content.some((block) => block.type === "image" && replacements.has(block))) return message;
    return { ...message, content: message.content.map((block) => block.type === "image" ? replacements.get(block) ?? block : block) } as Message;
  }) };
}
function preparationFailure(model: Model<Api>, signal?: AbortSignal): AssistantMessage {
  return {
    role: "assistant", api: model.api, provider: model.provider, model: model.id, content: [], timestamp: Date.now(),
    stopReason: signal?.aborted ? "aborted" : "error",
    errorMessage: signal?.aborted ? "Request aborted" : "Image request preparation failed. Use /compact or smaller images.",
    usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
  };
}

function protectedStream<T extends StreamOptions>(stream: StreamFunction<Api, T>): StreamFunction<Api, T> {
  return (model, context, options) => {
    if (!isClaude(model) || images(context.messages).length === 0) return stream(model, context, options);
    const outer = createAssistantMessageEventStream();
    void (async () => {
      const state = imageRequestState(options);
      const admitted = omitOversizedImages(context.messages);
      const source = admitted === context.messages ? context : { ...context, messages: admitted };
      let request = await project(source, state.repairTried ? REPAIR_EDGE : images(admitted).length > 20 ? MANY_IMAGE_EDGE : 8000, options?.signal);
      for (let attempt = 0; attempt < 2; attempt++) {
        checkImageRequestAbort(options?.signal);
        const inner = stream(model, request, options);
        let started = false, repair = false;
        let terminal: AssistantMessage | undefined;
        for await (const event of inner) {
          if (event.type !== "error") started = true;
          if (event.type === "error" && event.reason === "error" && dimensionRejection(event.error)) {
            if (!started && state.allowRepair && !state.repairTried && attempt === 0 && images(request.messages).some((image) => exceeds(image, REPAIR_EDGE))) {
              state.repairTried = true;
              repair = true;
              break;
            }
            terminal = { ...event.error, errorMessage: DIMENSION_FAILURE };
            outer.push({ ...event, error: terminal });
          } else outer.push(event);
        }
        const result = await inner.result();
        if (!repair) {
          outer.end(terminal ?? result);
          return;
        }
        checkImageRequestAbort(options?.signal);
        // Resize from the original to avoid repeated lossy encoding and reuse weak cache.
        const smaller = await project(source, REPAIR_EDGE, options?.signal);
        request = smaller;
      }
    })().catch(() => {
      const error = preparationFailure(model, options?.signal);
      outer.push({ type: "error", reason: error.stopReason === "aborted" ? "aborted" : "error", error });
      outer.end(error);
    });
    return outer;
  };
}

export function withClaudeImageRequests(api: ProviderStreams): ProviderStreams {
  return { ...api, stream: protectedStream(api.stream.bind(api)), streamSimple: protectedStream(api.streamSimple.bind(api)) };
}
