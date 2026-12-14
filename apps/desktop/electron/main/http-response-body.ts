/**
 * [INPUT]: 无外部模块依赖；一个已返回的 `Response`。
 * [OUTPUT]: `readResponseBody`（读完并丢弃）/ `readResponseJson` / `readResponseText` / `readResponseExcerpt`。
 * [POS]: 主进程 `fetch`（Electron `net.fetch`）响应体的唯一处理点。
 *
 * Why this exists: on desktop Chromium a `net.fetch` response body arrives through
 * a data-pipe allocation of 2 MB, mapped read-only in this process. Measured on
 * this build (12 round trips per shape, `global.gc()` after):
 *
 * | shape                        | 2 MB RO regions leaked |
 * | ---------------------------- | ---------------------- |
 * | never touched                | one per request        |
 * | `response.body.cancel()`     | one per request        |
 * | drained / `text()` / `arrayBuffer()` | none           |
 *
 * So a status-only branch that "just cancels the body" still leaks — the pipe is
 * only released by reading it to the end. Every Main-side response therefore has
 * to be read here, and `readResponseBody` is the way to say "the status was the
 * whole answer, throw the bytes away".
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
