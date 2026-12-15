/**
 * [INPUT]: 依赖 @minih-agent/agent-runtime 的 completeOneShot 与其参数类型；按需动态加载 ../network-proxy.ts 的 fetchProvider（Node 侧模型传输）。
 * [OUTPUT]: 导出 completeOneShot，签名与 agent-runtime 的实现一致，默认注入 fetchProvider。
 * [POS]: 主进程所有 one-shot 模型调用的唯一入口。主进程 globalThis.fetch 是 Electron net.fetch，
 *         其响应体经 Chromium data pipe 传输，未读/取消会留下 2 MB 共享内存映射（见 http-response-body.ts）；
 *         模型 HTTP 必须走 Node 传输（network-proxy.ts 的设计约定），因此服务层不得直接 import 运行时的 completeOneShot。
 *         network-proxy 依赖 electron：这里按需动态加载，纯 Node 测试环境才能导入本模块。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */
import {
  completeOneShot as completeOneShotImpl,
} from "@minih-agent/agent-runtime";

type ProviderTransport = typeof fetch;

let resolved: ProviderTransport | null = null;

/** Load the Node provider transport once, on the first real completion. */
async function providerTransport(): Promise<ProviderTransport> {
  if (!resolved) {
    resolved = (await import("../network-proxy.ts")).fetchProvider;
  }
  return resolved;
}

/**
 * The Node provider transport, resolved on first use.
 *
 * Callers that hold a `fetch`-shaped option (the image tool, for one) need the
 * transport object rather than a one-shot call; resolving it lazily keeps
 * `electron` out of modules that pure-Node tests import.
 */
export const lazyProviderFetch: typeof fetch = async (input, init) =>
  (await providerTransport())(input, init);

/**
 * One-shot completion on the Node provider transport.
 *
 * The runtime's own default would inherit whatever `globalThis.fetch` is; in
 * Main that is Electron `net.fetch`, whose unread bodies keep 2 MB data-pipe
 * regions mapped. Every Main caller goes through here so the transport is
 * decided once, and a caller may still pass its own `fetch` explicitly.
 */
export async function completeOneShot(
  ...args: Parameters<typeof completeOneShotImpl>
): ReturnType<typeof completeOneShotImpl> {
  const [provider, context, thinkingLevel, options = {}] = args;
  const transport = options.fetch ?? (await providerTransport());
  return completeOneShotImpl(provider, context, thinkingLevel, {
    ...options,
    fetch: transport,
  });
}
