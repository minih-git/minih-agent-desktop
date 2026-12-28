/**
 * [INPUT]: Pi's existing Photon worker and packaged WASM assets.
 * [OUTPUT]: Bounded, abortable request-only image resizing.
 * [POS]: Runtime image preparation; owns worker lifetime and successful weak cache.
 * [PROTOCOL]: Update this header when dependencies or responsibility change.
 */
import { existsSync } from "node:fs";
import { Worker } from "node:worker_threads";
import type { ImageContent } from "@earendil-works/pi-ai";
import { probeBase64ImageDimensions } from "@minih-agent/shared";

declare const PI_BUNDLED_NODE: boolean;
const MAX_SOURCE_BYTES = 10 * 1024 * 1024;
const MAX_DECODE_PIXELS = 16_000_000;
const RESIZE_TIMEOUT_MS = 30_000;
const cache = new WeakMap<ImageContent, Map<number, { data: string; mimeType: string; image: ImageContent }>>();
// One Photon decode per process: concurrent delegates cannot multiply WASM memory.
let queue: Promise<void> = Promise.resolve();

function workerUrl(): URL {
  if (typeof PI_BUNDLED_NODE !== "undefined" && PI_BUNDLED_NODE) {
    const sibling = new URL("./image-resize-worker.js", import.meta.url);
    return existsSync(sibling) ? sibling : new URL("./chunks/image-resize-worker.js", import.meta.url);
  }
  return new URL("./utils/image-resize-worker.js", import.meta.resolve("@earendil-works/pi-coding-agent"));
}
function aborted(): Error {
  return Object.assign(new Error("Request aborted"), { name: "AbortError" });
}
export function checkImageRequestAbort(signal?: AbortSignal): void {
  if (signal?.aborted) throw aborted();
}

/** Worker replies are untrusted until the output geometry and byte size are checked. */
function runWorker(image: ImageContent, edge: number, signal?: AbortSignal): Promise<ImageContent | undefined> {
  checkImageRequestAbort(signal);
  return new Promise((resolve, reject) => {
    const worker = new Worker(workerUrl());
    let settled = false;
    const finish = (output?: ImageContent, error?: Error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      // Termination is owned here on success, failure, timeout and cancellation.
      void worker.terminate().then(() => {
        if (error) reject(error); else resolve(output);
      }, () => {
        if (error) reject(error); else resolve(undefined);
      });
    };
    const onAbort = () => finish(undefined, aborted());
    const timer = setTimeout(() => finish(), RESIZE_TIMEOUT_MS);
    signal?.addEventListener("abort", onAbort, { once: true });
    worker.on("message", (message: unknown) => {
      if (!message || typeof message !== "object" || Reflect.get(message, "type") !== "pi:image-resize-response") return;
      const result: unknown = Reflect.get(message, "result");
      if (!result || typeof result !== "object") return finish();
      const data: unknown = Reflect.get(result, "data"), mimeType: unknown = Reflect.get(result, "mimeType");
      if (typeof data !== "string" || typeof mimeType !== "string" || data.length > 4.5 * 1024 * 1024) return finish();
      const dimensions = probeBase64ImageDimensions(data);
      if (!dimensions || Math.max(dimensions.width, dimensions.height) > edge) return finish();
      finish({ type: "image", data, mimeType });
    });
    worker.once("error", () => finish());
    worker.once("exit", () => finish());
    const bytes = new Uint8Array(Buffer.from(image.data, "base64"));
    try {
      worker.postMessage({ inputBytes: bytes, mimeType: image.mimeType, options: {
        maxWidth: edge, maxHeight: edge, maxBytes: 4.5 * 1024 * 1024,
      } }, [bytes.buffer]);
    } catch {
      finish();
    }
  });
}

/** At most two sizes per live source object; failed/aborted work is never cached. */
export async function resizeRequestImage(image: ImageContent, edge: number, signal?: AbortSignal): Promise<ImageContent | undefined> {
  checkImageRequestAbort(signal);
  const hit = cache.get(image)?.get(edge);
  if (hit?.data === image.data && hit.mimeType === image.mimeType) return hit.image;
  const dimensions = probeBase64ImageDimensions(image.data);
  if (!dimensions || dimensions.width * dimensions.height > MAX_DECODE_PIXELS || image.data.length > Math.ceil(MAX_SOURCE_BYTES / 3) * 4) return undefined;
  const data = image.data, mimeType = image.mimeType;
  const task = queue.then(async () => {
    checkImageRequestAbort(signal);
    // Another request may have prepared this same live history block while queued.
    const cached = cache.get(image)?.get(edge);
    if (cached?.data === data && cached.mimeType === mimeType) return cached.image;
    const output = await runWorker({ ...image, data, mimeType }, edge, signal);
    checkImageRequestAbort(signal);
    if (output && image.data === data && image.mimeType === mimeType) {
      const entries = cache.get(image) ?? new Map();
      if (entries.size >= 2 && !entries.has(edge)) entries.clear();
      entries.set(edge, { data, mimeType, image: output });
      cache.set(image, entries);
    }
    return output;
  });
  queue = task.then(() => undefined, () => undefined);
  // Cancel queued callers immediately too; their queued task checks before decoding.
  if (!signal) return task;
  return new Promise((resolve, reject) => {
    const onAbort = () => reject(aborted());
    signal.addEventListener("abort", onAbort, { once: true });
    task.then(resolve, reject).finally(() => signal.removeEventListener("abort", onAbort));
    if (signal.aborted) onAbort();
  });
}
