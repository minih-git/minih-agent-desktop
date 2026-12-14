/**
 * [INPUT]: 无外部模块依赖；一个已返回的 `Response`，或一个用来中止请求的 `AbortController`。
 * [OUTPUT]: `readResponseBody` / `readResponseJson` / `readResponseText` / `readResponseExcerpt` /
 *           `abandonResponse`.
 * [POS]: 主进程 `fetch`（Electron `net.fetch`）响应体的唯一处理点。
 *
 * Why this exists: on desktop Chromium a `net.fetch` response body arrives through
 * a data-pipe allocation of 2 MB, mapped read-only in this process. Measured on
 * this build: N = 100 requests per shape, `global.gc()` three times before reading
 * the count (so a collected `Response` cannot be mistaken for a released pipe):
 *
 * | shape                                          | 2 MB RO regions after 100 requests |
 * | ---------------------------------------------- | ---------------------------------- |
 * | never touched                                  | 97-98                              |
 * | `response.body.cancel()`                       | 100                                |
 * | aborted mid-body (`AbortController.abort()`)    | 0                                  |
 * | drained / `text()` / `arrayBuffer()`            | 0                                  |
 *
 * So a status-only branch that "just cancels the body" still leaks, one 2 MB
 * mapping per request — cancelling does not release the pipe, only reading the
 * body to its end does. V8 never sees the cost, so nothing collects it either.
 * A request that is *aborted* does release its pipe, which is why the MCP
 * transport's timeout/close paths are not part of this leak.
 *
 * Every Main-side response therefore ends in one of these helpers.
 *
 * `abandonResponse` is the deliberate exception: a body too large to read (an
 * untrusted server answering with gigabytes) must be *rejected* rather than
 * downloaded, and the best way to do that is to abort the request, which
 * releases the pipe instead of leaking it. Bounded download always wins over a
 * wasted 2 MB.
 *
 * Scope, measured — do not read this file as the whole story. A long-lived SSE
 * body drained one small chunk per second leaks nothing (0 regions over 20 s),
 * and Main-to-renderer IPC leaks nothing either, at 2 KB or at 1 MB per message.
 * The live process still accumulates 2 MB read-only `SM=SHM` regions, and they are
 * never released: a process at the crash threshold held 16 094 of them, 31 GB of
 * reserved shared memory against a few MB resident. Low residency does not make
 * that harmless — Chromium's shared-memory quota counts the reservation, and
 * exhausting it is what makes a renderer's image-decode allocation fail "browser
 * side". Judge this leak by region count and reserved bytes, never by residency.
 * So this module fixes a real per-request leak on the Main `fetch` paths; it is
 * not a claim to have explained that growth.
 */
/** Read a body to the end and discard it. Never throws, never leaves a pipe mapped. */
export async function readResponseBody(response: Response): Promise<void> {
  if (!response.body) {
    // A reader-less response (an injected transport, a test double) still has
    // its text to consume; that is the same drain by another route.
    await readResponseText(response).catch(() => "");
    return;
  }
  try {
    // Draining (rather than cancelling) is what releases the data pipe.
    for await (const _chunk of response.body as unknown as AsyncIterable<unknown>) {
      // Discarding on purpose: only the status mattered to the caller.
    }
  } catch {
    // A stream that errors mid-read is already released by Chromium.
  }
}

/**
 * Parse a JSON body, reading it fully first. An unread body keeps its 2 MB pipe
 * mapped, and a failed parse would otherwise leave the stream untouched.
 */
export async function readResponseJson<T = unknown>(response: Response): Promise<T> {
  // `json()` reads the body to the end, which is what releases the pipe; the
  // text route exists only for a response that has no JSON reader at all.
  if (typeof response.json === "function") {
    return (await response.json()) as T;
  }
  const text = await readResponseText(response);
  return JSON.parse(text) as T;
}

/** Read a text body to the end; the only shape that releases the pipe. */
export async function readResponseText(response: Response): Promise<string> {
  return await response.text();
}

/**
 * An error body's first bytes, for a log line. Reads the whole body (that is
 * what releases the pipe) and keeps a bounded prefix.
 */
export async function readResponseExcerpt(
  response: Response,
  maxChars = 300,
): Promise<string> {
  try {
    const text = await readResponseText(response);
    return text.slice(0, maxChars);
  } catch {
    return "";
  }
}

/**
 * Give up on a response body that must not be read to its end: for an untrusted
 * server answering with gigabytes, a full download is the bug we are refusing.
 * Aborting the request releases the 2 MB data pipe (measured: 0 of 100 requests
 * leaked a region), unlike `body.cancel()`, which leaks every time — so pass the
 * request's controller whenever the caller has one.
 */
export async function abandonResponse(
  response: Response,
  controller?: AbortController,
): Promise<void> {
  if (controller) {
    controller.abort();
    return;
  }
  try {
    await response.body?.cancel();
  } catch {
    // The body is already gone; abandoning is best effort either way.
  }
}
