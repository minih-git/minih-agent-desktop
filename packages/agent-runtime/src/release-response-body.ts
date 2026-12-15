/**
 * [INPUT]: 一个不再需要的 `Response`。
 * [OUTPUT]: 导出 releaseResponseBody，丢弃响应体且永不抛出。
 * [POS]: agent-runtime 侧释放响应体的唯一入口。运行时可能跑在侧车（Node 传输，取消体没有代价），
 *         也可能被主进程复用，因此这里只做“丢弃”，不改变请求语义；主进程自己的释放规则在
 *         apps/desktop/electron/main/http-response-body.ts，那里必须 drain 或 abort。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */
/**
 * Drop a response nobody will read.
 *
 * The runtime's model traffic goes through the host transport (Node `fetch`),
 * where cancelling a body has no shared-memory cost. Draining is not an option
 * for the callers here: they reject oversized or failed answers and must not
 * download them.
 */
export async function releaseResponseBody(response: Pick<Response, "body">): Promise<void> {
  await response.body?.cancel().catch(() => undefined);
}
