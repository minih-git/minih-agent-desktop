/**
 * [INPUT]: 一个不再需要的 `Response`。
 * [OUTPUT]: 导出 releaseResponseBody，丢弃响应体且永不抛出。
 * [POS]: agent-runtime 侧释放响应体的唯一入口，**只在 Node 传输上安全**。侧车与注入 Node 传输的调用方
 *         （如主进程 GenerateImages 经由 lazyProviderFetch）使用它；未注入传输的主进程调用会退回
 *         Electron net.fetch，其 data pipe 只能 drain 或 abort 才释放（见
 *         apps/desktop/electron/main/http-response-body.ts）。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */
/**
 * Drop a response nobody will read.
 *
 * Safe only on a Node transport, where cancelling a body has no shared-memory
 * cost. A caller running on Electron's `net.fetch` must not reach this path:
 * Main injects the Node transport (`runtime/one-shot.ts`), and its own body
 * rules live in `http-response-body.ts` (drain, or abort the request). Draining
 * is not an option here — these callers reject oversized or failed answers and
 * must not download them.
 */
export async function releaseResponseBody(response: Pick<Response, "body">): Promise<void> {
  await response.body?.cancel().catch(() => undefined);
}
