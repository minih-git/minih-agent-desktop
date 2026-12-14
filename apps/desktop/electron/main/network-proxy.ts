/**
 * Apply the persisted network proxy to Chromium sessions, Node env, and
 * Electron `net.fetch` (D340 / ADR 0177).
 *
 * Chromium `proxyRules` cannot carry userinfo and cannot speak SOCKS5
 * username/password, so credentialed custom proxies are applied through a
 * loopback SOCKS5 relay (issue #490). Sidecar and curl keep the canonical
 * URL with credentials.
 */
import { app, net, session, type Session } from "electron";
import {
  applyBrowserProxyRoutingWithFallback,
  applyProxyEnvAssignments,
  chromiumProxyConfig,
  normalizeNetworkProxy,
  parseProxyUrl,
  proxyEnvAssignments,
  proxyHasCredentials,
  restoreProxyEnv,
  snapshotProxyEnv,
  validateNetworkProxy,
  type ChromiumProxyConfig,
  type NetworkProxySettings,
} from "@minih-agent/shared";
import {
  startAuthenticatedProxyRelay,
  createSystemProxyFetch,
  type AuthenticatedProxyRelay,
} from "@minih-agent/agent-runtime";
import { applyUserEndpointPolicyFromAppSettings } from "./endpoint-policy";
import { WORK_BROWSER_PARTITION } from "../shared/work-browser-partition";
import {
  activeWorkBrowserProxyConfig,
  configureBrowserProxyRouting,
  isWorkBrowserSession,
} from "./browser-proxy-routing";
import {
  startSystemProxyRelay,
  type SystemProxyRelay,
} from "@minih-agent/agent-runtime/system-proxy-relay";
import { readResponseBody } from "./http-response-body.ts";

const originalEnv = snapshotProxyEnv(process.env);
let applied: NetworkProxySettings = { mode: "system" };
let fetchPatched = false;
let sessionHookInstalled = false;
let activeRelay: AuthenticatedProxyRelay | null = null;
let relayUpstreamHref: string | null = null;
let systemProxyRelay: SystemProxyRelay | null = null;
let systemProxyRelayStart: Promise<SystemProxyRelay> | null = null;
let providerTransport: ReturnType<typeof createSystemProxyFetch> | null = null;
let providerTransportStopped = false;

/** Keep model HTTP on Node while Chromium still owns proxy/PAC decisions. */
export const fetchProvider: typeof fetch = async (input, init) => {
  const signal = init?.signal ?? (input instanceof Request ? input.signal : undefined);
  signal?.throwIfAborted();
  if (providerTransportStopped) throw new Error("provider transport is stopped");
  const relayUrl = await ensureSystemProxyRelay();
  signal?.throwIfAborted();
  if (providerTransportStopped) throw new Error("provider transport is stopped");
  providerTransport ??= createSystemProxyFetch(relayUrl);
  return providerTransport.fetch(input, init);
};
/** Sessions registered through registerNetworkProxySession (updater traffic). */
const registeredSessions = new Set<Session>();

export async function ensureSystemProxyRelay(): Promise<string> {
  if (!systemProxyRelay) {
    const starting =
      systemProxyRelayStart ??
      (systemProxyRelayStart = startSystemProxyRelay((url) =>
        session.defaultSession.resolveProxy(url),
      ));
    try {
      systemProxyRelay = await starting;
    } finally {
      if (systemProxyRelayStart === starting) systemProxyRelayStart = null;
    }
  }
  return systemProxyRelay.url;
}

export function currentSystemProxyRelayUrl(): string | null {
  return systemProxyRelay?.url ?? null;
}

export async function disposeSystemProxyRelay(): Promise<void> {
  providerTransportStopped = true;
  const transport = providerTransport;
  providerTransport = null;
  await transport?.destroy();
  const pending = systemProxyRelayStart;
  const relay = systemProxyRelay ?? (pending ? await pending : null);
  systemProxyRelay = null;
  if (systemProxyRelayStart === pending) systemProxyRelayStart = null;
  await relay?.close();
}

export function currentNetworkProxy(): NetworkProxySettings {
  return applied;
}

export async function applyNetworkProxy(
  settings: unknown,
): Promise<NetworkProxySettings> {
  const next = normalizeNetworkProxy(
    settings && typeof settings === "object"
      ? (settings as { networkProxy?: unknown }).networkProxy ?? settings
      : settings,
  );
  applied = next;
  if (next.mode === "system") restoreProxyEnv(originalEnv, process.env);
  else applyProxyEnvAssignments(proxyEnvAssignments(next), process.env);
  if (next.mode === "custom") {
    process.env.MINIH_AGENT_PROXY_JSON = JSON.stringify(next);
  } else {
    delete process.env.MINIH_AGENT_PROXY_JSON;
  }

  installSessionHook();
  const previous = activeRelay;
  const previousHref = relayUpstreamHref;
  let started: AuthenticatedProxyRelay | null = null;
  try {
    const resolved = await chromiumConfigFor(next, true);
    started = resolved.relay;
    activeRelay = started;
    relayUpstreamHref = credentialedHref(next);
    await applyResolvedConfig(resolved.config);
  } catch (error) {
    activeRelay = previous;
    relayUpstreamHref = previousHref;
    if (started && started !== previous) await started.close();
    throw error;
  }
  if (previous && previous !== started) await previous.close();
  const transport = providerTransport;
  providerTransport = null;
  if (transport) {
    // Graceful close lets in-flight model streams finish without retaining the
    // old proxy route for the next completion.
    void transport.close().catch((error: unknown) => {
      process.stderr.write(`[provider-transport] close failed: ${error instanceof Error ? error.name : "unknown error"}\n`);
    });
  }
  installMainFetch();
  return next;
}

export type ApplyNetworkProxyOptions = {
  /**
   * Settings writes report a failed built-in browser routing to the caller, so
   * the settings page can say the switch did not take effect. Startup paths
   * leave this off: they only log, and must not block on a proxy problem.
   */
  reportRoutingFailure?: boolean;
};

export async function applyNetworkProxyFromAppSettings(
  settings: unknown,
  options: ApplyNetworkProxyOptions = {},
): Promise<NetworkProxySettings> {
  // The network policy, the proxy, and the built-in browser's routing ride the
  // same settings write, so one call site mirrors all three.
  applyUserEndpointPolicyFromAppSettings(settings);
  const record =
    settings && typeof settings === "object"
      ? (settings as { networkProxy?: unknown; browserProxyRouting?: unknown })
      : {};
  // A write that does not carry the routing section keeps what is in force:
  // settings writes are patches, and the startup fallback carries only `mode`.
  let routingFailure: Error | null = null;
  if ("browserProxyRouting" in record) {
    // Both directions publish the session config themselves and only then
    // retire relays, so no request resolves to a port that just closed.
    const outcome = await applyBrowserProxyRoutingWithFallback({
      apply: () =>
        configureBrowserProxyRouting(
          record.browserProxyRouting,
          publishWorkBrowserProxy,
        ),
      revert: () =>
        configureBrowserProxyRouting({ enabled: false }, publishWorkBrowserProxy),
      log: (message) => {
        process.stderr.write(`${message}\n`);
      },
    });
    if (!outcome.ok) routingFailure = outcome.error;
  }
  const next = await applyNetworkProxy(record.networkProxy ?? { mode: "system" });
  // The write landed and the global proxy is applied; only the routing section
  // did not take effect, and the settings page has to hear about it.
  if (routingFailure && options.reportRoutingFailure) throw routingFailure;
  return next;
}

/** Hand the work-browser session to the routing table, or back to the global proxy. */
async function publishWorkBrowserProxy(
  config: ChromiumProxyConfig | null,
): Promise<void> {
  await applyToSession(
    session.fromPartition(WORK_BROWSER_PARTITION),
    config ?? chromiumConfigFromApplied(),
  );
}

function installSessionHook(): void {
  if (sessionHookInstalled) return;
  sessionHookInstalled = true;
  app.on("session-created", (ses) => {
    void applyToSession(ses, chromiumConfigFromApplied());
  });
}

function chromiumConfigFromApplied(): ChromiumProxyConfig {
  const config = chromiumProxyConfig(applied);
  if (activeRelay && "proxyRules" in config) {
    return {
      proxyRules: activeRelay.url,
      proxyBypassRules: config.proxyBypassRules,
    };
  }
  return config;
}

function installMainFetch(): void {
  if (fetchPatched) return;
  fetchPatched = true;
  globalThis.fetch = net.fetch.bind(net) as typeof fetch;
}

async function applyResolvedConfig(config: ChromiumProxyConfig): Promise<void> {
  await applyToSession(session.defaultSession, config);
  try {
    await applyToSession(session.fromPartition(WORK_BROWSER_PARTITION), config);
  } catch {
    // Partition may not exist yet; session-created will catch it.
  }
  for (const ses of registeredSessions) {
    await applyToSession(ses, config);
  }
}

/**
 * Sessions other subsystems own but that must still follow the proxy.
 *
 * electron-updater requests on its own partition, which the desktop only
 * creates once the first check runs; without registration a proxy change made
 * afterwards would not reach update traffic until the next app start.
 */
export async function registerNetworkProxySession(
  partition: string,
  options?: { cache?: boolean },
): Promise<void> {
  const ses =
    options?.cache === undefined
      ? session.fromPartition(partition)
      : session.fromPartition(partition, { cache: options.cache });
  registeredSessions.add(ses);
  await applyToSession(ses, chromiumConfigFromApplied());
}

async function applyToSession(
  ses: Session,
  config: ChromiumProxyConfig,
): Promise<void> {
  // The built-in browser follows its own per-address routing when that is
  // enabled, so a global pass (or the session-created hook) must not overwrite
  // it (ADR 0342). Every other session keeps taking `config`.
  const routed = isWorkBrowserSession(ses)
    ? activeWorkBrowserProxyConfig()
    : null;
  await ses.setProxy(routed ?? config);
}

type ResolvedChromiumProxy = {
  config: ChromiumProxyConfig;
  relay: AuthenticatedProxyRelay | null;
};

function credentialedHref(settings: NetworkProxySettings): string | null {
  if (settings.mode !== "custom") return null;
  const parsed = parseProxyUrl(settings.url ?? "");
  if (!parsed.ok || !proxyHasCredentials(parsed.value)) return null;
  return parsed.value.href;
}

async function chromiumConfigFor(
  settings: NetworkProxySettings,
  reuseExisting: boolean,
): Promise<ResolvedChromiumProxy> {
  const config = chromiumProxyConfig(settings);
  if (settings.mode !== "custom" || !("proxyRules" in config)) {
    return { config, relay: null };
  }
  const parsed = parseProxyUrl(settings.url ?? "");
  if (!parsed.ok || !proxyHasCredentials(parsed.value)) {
    return { config, relay: null };
  }
  if (
    reuseExisting &&
    activeRelay &&
    relayUpstreamHref === parsed.value.href
  ) {
    return {
      config: {
        proxyRules: activeRelay.url,
        proxyBypassRules: config.proxyBypassRules,
      },
      relay: activeRelay,
    };
  }
  const relay = await startAuthenticatedProxyRelay(parsed.value);
  return {
    config: {
      proxyRules: relay.url,
      proxyBypassRules: config.proxyBypassRules,
    },
    relay,
  };
}

const PROXY_TEST_URL = "https://github.com/robots.txt";
const PROXY_TEST_TIMEOUT_MS = 8_000;

export async function testNetworkProxy(
  settings: unknown,
): Promise<{ ok: boolean; error?: string }> {
  const validated = validateNetworkProxy(
    settings && typeof settings === "object" && "mode" in (settings as object)
      ? settings
      : normalizeNetworkProxy(settings),
  );
  if (!validated.ok) return { ok: false, error: validated.error };
  const partition = `proxy-test-${Date.now().toString(36)}`;
  const ses = session.fromPartition(partition);
  let relay: AuthenticatedProxyRelay | null = null;
  try {
    const resolved = await chromiumConfigFor(validated.value, false);
    relay = resolved.relay;
    await applyToSession(ses, resolved.config);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), PROXY_TEST_TIMEOUT_MS);
    try {
      const res = await ses.fetch(PROXY_TEST_URL, {
        method: "GET",
        signal: controller.signal,
      });
      // This probe only reads the status. A response body that is neither read
      // nor cancelled keeps a 2 MB read-only pipe mapped in this process, and a
      // proxy test runs often enough to matter.
      await readResponseBody(res);
      if (res.status >= 500) {
        return { ok: false, error: `HTTP ${res.status}` };
      }
      return { ok: true };
    } finally {
      clearTimeout(timer);
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return { ok: false, error: message };
  } finally {
    await relay?.close();
  }
}

export function assertCustomProxyUrl(url: string): string {
  const parsed = parseProxyUrl(url);
  if (!parsed.ok) {
    const err = new Error(parsed.error) as Error & { errorCode?: string };
    err.errorCode = "INVALID_PARAMS";
    throw err;
  }
  return parsed.value.href;
}
