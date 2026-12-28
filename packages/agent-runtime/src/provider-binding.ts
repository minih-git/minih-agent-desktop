import { withClaudeImageRequests } from "./claude-image-requests.js";
import { transcriptCompat } from "./transcript-compat.js";
/**
 * Provider/model wiring shared by the session runtime and its subagents.
 *
 * A subagent definition may pin its own provider and model, so building a
 * pi-ai `Models` registry is no longer something only the session runtime
 * does. Electron main still resolves credentials and catalog metadata; this
 * module only turns a resolved `RuntimeProviderConfig` into pi-ai objects.
 */

import {
  createModels,
  createProvider,
  type Api,
  type Context,
  type FetchFunction,
  type Model,
  type ModelAuth,
  type Models,
  type ProviderStreams,
} from "@earendil-works/pi-ai";
import {
  buildCopilotDynamicHeaders,
  hasCopilotVisionInput,
} from "@earendil-works/pi-ai/api/github-copilot-headers";
import { openAICompletionsApi } from "@earendil-works/pi-ai/api/openai-completions.lazy";
import { openAIResponsesApi } from "@earendil-works/pi-ai/api/openai-responses.lazy";
import { openAICodexResponsesApi } from "@earendil-works/pi-ai/api/openai-codex-responses.lazy";
import { anthropicMessagesApi } from "@earendil-works/pi-ai/api/anthropic-messages.lazy";
import { googleGenerativeAIApi } from "@earendil-works/pi-ai/api/google-generative-ai.lazy";
import { piMessagesApi } from "@earendil-works/pi-ai/api/pi-messages.lazy";
import { GITHUB_COPILOT_MODELS } from "@earendil-works/pi-ai/providers/github-copilot.models";
import {
  OPENCODE_GO_API_STYLE,
  OPENCODE_GO_BASE_URL,
  resolveApiStyle,
  normalizeApiStyle,
  resolveNativeWebSearch,
  nativeWebSearchTransport,
  deepseekRequestCompat,
  zhipuRequestCompat,
  isMinihRouterVendorKey,
  type ThinkingLevel,
} from "@minih-agent/shared";
import { genericModelConfig } from "./model-capabilities.js";
import { withRouterRequestCompression } from "./router-request-compression.js";
import { sessionAffinityCompat } from "./session-affinity.js";
import type { ModelConfig } from "./thinking-level.js";

export type RuntimeProviderConfig = {
  id: string;
  name: string;
  vendorKey?: string;
  baseUrl?: string;
  /** Public fallback base URL when `baseUrl` points to a local/LAN EasyTier tunnel. */
  fallbackBaseUrl?: string;
  modelId: string;
  apiKey: string;
  authKind?: string;
  /** Plugin-owned trusted agent key when this is not a host provider row. */
  extensionAgentKey?: string;
  /** Wire protocol for the endpoint (provider config apiStyle). */
  apiStyle?: string;
  supportsReasoning: boolean;
  supportedThinkingLevels: ThinkingLevel[];
  /** Effective Pi model metadata resolved by Electron main. */
  modelConfig?: ModelConfig;
  /**
   * Optional outbound HTTP headers. Empty/absent keeps adapter defaults.
   * Injected last via a fetch wrapper so Codex/Anthropic cannot overwrite them.
   */
  headers?: Record<string, string>;
  /**
   * Vendor-account auth, resolved once per request by Electron main.
   *
   * Injected by the sidecar, never part of the JSON launch payload: an OAuth
   * access token lives about an hour, so the sidecar holds no credential of
   * its own and asks for one — already refreshed if it had expired — at the
   * moment it signs a request.
   */
  resolveAuth?: () => Promise<ModelAuth>;
};

export type ProviderEndpointFallback = {
  primaryBaseUrl?: string;
  fallbackBaseUrl?: string;
  /** Sticky memory owned by the binding holder; one-shot callers omit it. */
  state?: ProviderEndpointFallbackState;
  /**
   * Called when the tunnel address is proven dead: a failed liveness probe, a
   * rejected connection, or a stream that stopped while the tunnel stopped
   * answering. Host Core degrades the shared tunnel health on it, so every
   * session's next request goes straight to the public address (C2).
   *
   * Reporting is best-effort and never awaited by the request that noticed the
   * failure.
   */
  onTunnelFailure?: (reason: string) => void;
};

export const DEFAULT_CONTEXT_WINDOW = 128_000;
export const DEFAULT_MAX_TOKENS = 8_192;

export type ApiBinding = {
  api: Api;
  adapter: () => ProviderStreams;
  defaultBaseUrl: string;
};

/**
 * pi-ai's Anthropic SDK client appends `/v1` to its configured base URL.
 * Provider discovery accepts both an Anthropic root and a URL that already
 * includes `/v1`, so canonicalize the latter before runtime requests to keep
 * both forms on the same `/v1/messages` endpoint.
 * Minih Router stores one `/v1` base for all bindings; its Gemini route uses
 * the sibling `/v1beta` path. Other Google/custom endpoints remain literal.
 */
export function runtimeBaseUrlForApi(api: Api, baseUrl: string, vendorKey?: string): string {
  if (api === "google-generative-ai" && isMinihRouterVendorKey(vendorKey)) {
    return baseUrl.replace(/\/v1\/*$/i, "/v1beta");
  }
  if (api !== "anthropic-messages") return baseUrl;
  const withoutTrailingSlash = baseUrl.replace(/\/+$/, "");
  const withoutVersion = withoutTrailingSlash.replace(/\/v1$/i, "");
  return withoutVersion || withoutTrailingSlash;
}

/**
 * Whether `api`'s pi-ai adapter accepts a caller-supplied `fetch`.
 *
 * The Google adapters throw unless `options.fetch` is `globalThis.fetch`
 * itself, and every wrapper this runtime builds is a different function, so a
 * request bound for them must carry no `fetch` at all (issue #1072). An
 * unknown wire API is treated as accepting one: only these two are known to
 * refuse, and the default must stay "inject" for everything else.
 */
export function adapterAcceptsCustomFetch(api: Api | undefined): boolean {
  return api !== "google-generative-ai" && api !== "google-vertex";
}

const NO_AUTH_REQUEST_KEY = "minih-agent-desktop-no-auth";
const API_KEY_HEADERS = new Set(["api-key", "x-api-key", "x-goog-api-key"]);

function withoutNoAuthCredential(fetchFn: FetchFunction): FetchFunction {
  return (input, init) => {
    const headers = new Headers(
      init?.headers ?? (input instanceof Request ? input.headers : undefined),
    );
    for (const [name, value] of [...headers]) {
      const normalizedName = name.toLowerCase();
      const trimmedValue = value.trim();
      const bearerValue = trimmedValue.slice(0, 7).toLowerCase() === "bearer "
        ? trimmedValue.slice(7).trim()
        : undefined;
      const isPlaceholderApiKey = API_KEY_HEADERS.has(normalizedName)
        && trimmedValue === NO_AUTH_REQUEST_KEY;
      const isPlaceholderAuthorization = normalizedName === "authorization"
        && (trimmedValue === NO_AUTH_REQUEST_KEY || bearerValue === NO_AUTH_REQUEST_KEY);
      if (isPlaceholderApiKey || isPlaceholderAuthorization) {
        headers.delete(name);
      }
    }
    return fetchFn(input, { ...(init ?? {}), headers });
  };
}

function rewriteEndpointUrl(
  url: string,
  primaryPrefixes: readonly string[],
  fallbackPrefixes: readonly string[],
): string | undefined {
  for (let index = 0; index < primaryPrefixes.length; index += 1) {
    const primary = primaryPrefixes[index]!;
    const fallback = fallbackPrefixes[index]!;
    if (!primary || !fallback || primary === fallback) continue;
    if (url === primary || url.startsWith(`${primary}/`) || url.startsWith(`${primary}?`)) {
      return `${fallback}${url.slice(primary.length)}`;
    }
  }
  return undefined;
}

/**
 * How long the primary (EasyTier tunnel) address may take to answer with
 * response headers before its reachability is checked.
 *
 * A No-TUN forward keeps its listening socket open while the tunnel is down:
 * the connection is accepted and never answered, so no socket error ever
 * surfaces. Three seconds is short enough that a dead tunnel costs a request
 * seconds rather than the stream idle budget (skill `minih-project-routing` §4:
 * LAN unreachable → retry the public base URL).
 */
export const PRIMARY_RESPONSE_HEADER_DEADLINE_MS = 3_000;

/**
 * How often a still-silent tunnel is probed again.
 *
 * A single probe is a moment of evidence, and the tunnel that answered it can
 * die a second later. Repeated probes keep a request that is waiting on a slow
 * gateway from parking the tunnel while also noticing a real collapse.
 */
export const PRIMARY_LIVENESS_RECHECK_MS = 3_000;

/**
 * How long the reachability probe of a silent tunnel may take.
 *
 * A late response header is not evidence of a broken tunnel: the gateway only
 * writes them after the whole upstream answer for a non-streaming reply, and a
 * streamed one can also be buffered behind an internal channel retry. Aborting
 * on the deadline alone would re-send a healthy in-flight request to the public
 * address and bill the upstream twice, so a deadline only triggers a probe and
 * a probe that answers keeps the request where it is.
 */
export const PRIMARY_LIVENESS_PROBE_TIMEOUT_MS = 3_000;

/**
 * How long a tunnel stream may deliver nothing before it is probed.
 *
 * A stream that has already started but stops producing is the mid-response
 * form of the same failure: the tunnel dies, no socket error arrives, and the
 * turn would otherwise wait for the provider stream idle budget
 * (`STREAM_IDLE_TIMEOUT_DEFAULT_MS`) before anything happens.
 */
export const TUNNEL_STREAM_IDLE_PROBE_MS = 10_000;

/**
 * How long the public address keeps winning after the tunnel address failed.
 * Inside the window later requests skip the dead tunnel at once; after it the
 * tunnel is tried first again, so a recovered tunnel is picked up without a
 * restart.
 */
export const PRIMARY_RETRY_COOLDOWN_MS = 60_000;

/**
 * Sticky fallback memory shared by every `fetch` built for one provider
 * binding. The runtime builds its wrapper per request, so the memory lives on
 * the owner of the binding rather than inside a single wrapper closure; a
 * different endpoint pair starts over.
 */
export type ProviderEndpointFallbackState = {
  /** Endpoint pair this memory describes, as `primary\nfallback`. */
  pair?: string;
  /** `Date.now()` after which the primary address is tried first again. */
  skipPrimaryUntil?: number;
};

export function createProviderEndpointFallbackState(): ProviderEndpointFallbackState {
  return {};
}

/**
 * Probe the tunnel address without credentials: any HTTP answer — 401, 404,
 * anything — proves the path reaches a server, so the in-flight request is
 * merely slow. Only a rejected or timed-out probe means the tunnel is gone.
 */
async function primaryEndpointAnswers(
  probeOrigin: string,
  fetchFn: FetchFunction,
): Promise<boolean> {
  // The transport under test is the tunnel itself: the adapter's own fetch
  // still speaks to the primary address, while a global fetch would bypass a
  // configured proxy or transport and answer for a tunnel that is down.
  const probeFetch = fetchFn === globalThis.fetch ? globalThis.fetch : fetchFn;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), PRIMARY_LIVENESS_PROBE_TIMEOUT_MS);
  (timer as { unref?: () => void }).unref?.();
  try {
    const response = await probeFetch(probeOrigin, {
      method: "GET",
      signal: controller.signal,
      redirect: "manual",
      credentials: "omit",
    });
    // Any HTTP answer proves the path is alive, so the body is never needed.
    // Release it by aborting the request that opened it: `body.cancel()` leaves
    // the response's data pipe mapped (one 2 MB region per probe under
    // Electron's `net.fetch`), while an abort tears the request down under
    // every fetch implementation. Semantics stay "any answer = alive".
    controller.abort();
    return true;
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * One attempt against the primary address, bounded by the response-header
 * deadline.
 *
 * When the deadline passes without headers the attempt is not abandoned right
 * away: a short probe decides whether the tunnel is unreachable (abandon, so
 * the caller can fall back) or merely slow (keep waiting, and never park the
 * tunnel for a late response). A slow answer is re-probed every
 * `PRIMARY_LIVENESS_RECHECK_MS`, so a tunnel that dies while the gateway is
 * still thinking is noticed too. The deadline timer is cleared as soon as the
 * headers arrive — a streaming body may legitimately run far longer — while the
 * caller's own abort stays wired for the whole response and is detached again
 * once the response is settled.
 */
async function fetchPrimaryWithinDeadline(
  fetchFn: FetchFunction,
  input: RequestInfo | URL,
  init: RequestInit | undefined,
  callerSignal: AbortSignal | undefined,
  primaryOrigin: string,
  onTunnelFailure: ((reason: string) => void) | undefined,
): Promise<Response> {
  const controller = new AbortController();
  let deadlineTimer: ReturnType<typeof setTimeout> | undefined;
  const clearDeadline = () => {
    if (deadlineTimer) clearTimeout(deadlineTimer);
    deadlineTimer = undefined;
  };
  const forwardAbort = () => {
    clearDeadline();
    controller.abort(callerSignal?.reason);
  };
  if (callerSignal?.aborted) {
    forwardAbort();
  } else {
    callerSignal?.addEventListener("abort", forwardAbort, { once: true });
  }
  const scheduleProbe = (delayMs: number) => {
    deadlineTimer = setTimeout(() => {
      deadlineTimer = undefined;
      void primaryEndpointAnswers(primaryOrigin, fetchFn).then((answers) => {
        if (answers) {
          // Slow, but the tunnel is alive: keep waiting and ask again later.
          if (!controller.signal.aborted) scheduleProbe(PRIMARY_LIVENESS_RECHECK_MS);
          return;
        }
        onTunnelFailure?.(`tracked tunnel stopped answering: ${primaryOrigin}`);
        controller.abort(tunnelAbandonedError(primaryOrigin));
      });
    }, delayMs);
    (deadlineTimer as { unref?: () => void }).unref?.();
  };
  scheduleProbe(PRIMARY_RESPONSE_HEADER_DEADLINE_MS);
  try {
    return await fetchFn(input, { ...(init ?? {}), signal: controller.signal });
  } finally {
    clearDeadline();
    callerSignal?.removeEventListener("abort", forwardAbort);
  }
}

/**
 * Watch a tunnel response body for the mid-response form of the same failure.
 *
 * A stream that has started but stops delivering is probed after
 * `TUNNEL_STREAM_IDLE_PROBE_MS` of silence. A probe that answers leaves the
 * stream alone — slow is not dead, and re-sending would bill the upstream
 * twice — while a probe that fails ends the stream with a `STREAM_FAILED`-shaped
 * error, which the runtime's existing transient retry already handles. The
 * retry then finds the tunnel parked by the same failure report, so it goes
 * straight to the public address.
 */
function guardTunnelStream(
  response: Response,
  primaryOrigin: string,
  fetchFn: FetchFunction,
  onTunnelFailure: ((reason: string) => void) | undefined,
): Response {
  if (!response.body) return response;
  let idleTimer: ReturnType<typeof setTimeout> | undefined;
  const clearIdle = () => {
    if (idleTimer) clearTimeout(idleTimer);
    idleTimer = undefined;
  };
  const transform = new TransformStream<Uint8Array, Uint8Array>({
    start(controller) {
      armIdleProbe(controller);
    },
    transform(chunk, controller) {
      controller.enqueue(chunk);
      armIdleProbe(controller);
    },
    flush() {
      clearIdle();
    },
  });
  // Piped by hand rather than with `pipeThrough`: when this watchdog errors the
  // readable side, the pipe rejects too, and an unobserved rejection would
  // surface as an unhandled error in the host process.
  void response.body.pipeTo(transform.writable).catch(() => undefined);
  function armIdleProbe(controller: TransformStreamDefaultController<Uint8Array>): void {
    clearIdle();
    idleTimer = setTimeout(() => {
      idleTimer = undefined;
      void primaryEndpointAnswers(primaryOrigin, fetchFn).then((answers) => {
        if (answers) {
          armIdleProbe(controller);
          return;
        }
        const reason = `tunnel stream stalled and the tunnel stopped answering: ${primaryOrigin}`;
        onTunnelFailure?.(reason);
        controller.error(new Error(`stream lost: ${reason}`));
      });
    }, TUNNEL_STREAM_IDLE_PROBE_MS);
    (idleTimer as { unref?: () => void }).unref?.();
  }
  return new Response(transform.readable, {
    status: response.status,
    statusText: response.statusText,
    headers: response.headers,
  });
}

/**
 * The attempt this module itself abandoned because a probe proved the tunnel
 * dead. It is tagged so the caller does not report the same failure twice.
 */
function tunnelAbandonedError(primaryOrigin: string): Error {
  return Object.assign(
    new Error(`Primary endpoint unreachable after ${PRIMARY_RESPONSE_HEADER_DEADLINE_MS}ms`),
    { name: "TunnelAbandonedError", tunnelOrigin: primaryOrigin },
  );
}

function isTunnelAbandoned(error: unknown): boolean {
  return error instanceof Error && error.name === "TunnelAbandonedError";
}

/**
 * Probe URL for the tunnel address: the origin, without the API path, so the
 * probe asks nothing of the Router API. A Network Center No-TUN forward listens
 * on the gateway's origin port, and a Router row is stored as `<origin>/v1`.
 */
function endpointOrigin(baseUrl: string): string {
  try {
    return `${new URL(baseUrl).origin}/`;
  } catch {
    return baseUrl;
  }
}

function withEndpointFallback(
  api: Api | undefined,
  fetchFn: FetchFunction,
  primaryBaseUrl: string,
  fallbackBaseUrl: string,
  state?: ProviderEndpointFallbackState,
  onTunnelFailure?: (reason: string) => void,
): FetchFunction {
  const rawPrimary = primaryBaseUrl.trim().replace(/\/+$/, "");
  const rawFallback = fallbackBaseUrl.trim().replace(/\/+$/, "");
  if (!rawPrimary || !rawFallback || rawPrimary === rawFallback) {
    return fetchFn;
  }
  const apiPrimary = api ? runtimeBaseUrlForApi(api, rawPrimary).replace(/\/+$/, "") : rawPrimary;
  const apiFallback = api
    ? runtimeBaseUrlForApi(api, rawFallback).replace(/\/+$/, "")
    : rawFallback;
  const primaryPrefixes = apiPrimary !== rawPrimary ? [rawPrimary, apiPrimary] : [apiPrimary];
  // The model may already have removed Anthropic's /v1 from the primary.
  // Normalize the fallback independently so that the SDK's /v1 is not doubled.
  const fallbackPrefixes = apiPrimary !== rawPrimary ? [rawFallback, apiFallback] : [apiFallback];
  const pair = `${rawPrimary}\n${rawFallback}`;
  const probeOrigin = endpointOrigin(rawPrimary);
  /** True while the tunnel address is parked after a recent failure. */
  const primaryIsParked = (): boolean =>
    state?.pair === pair && (state.skipPrimaryUntil ?? 0) > Date.now();
  const parkPrimary = (): void => {
    if (!state) return;
    state.pair = pair;
    state.skipPrimaryUntil = Date.now() + PRIMARY_RETRY_COOLDOWN_MS;
  };

  return async (input, init) => {
    const urlString =
      typeof input === "string"
        ? input
        : input instanceof URL
          ? input.toString()
          : input.url;
    const rewrittenUrl = rewriteEndpointUrl(urlString, primaryPrefixes, fallbackPrefixes);
    if (!rewrittenUrl) {
      return fetchFn(input, init);
    }
    const signal = init?.signal ?? (input instanceof Request ? input.signal : undefined);
    const toFallbackInput = (): RequestInfo | URL => {
      if (typeof input === "string") return rewrittenUrl;
      if (input instanceof URL) return new URL(rewrittenUrl);
      return new Request(rewrittenUrl, input);
    };
    const useFallback = (): Promise<Response> => {
      parkPrimary();
      return fetchFn(toFallbackInput(), init);
    };
    if (primaryIsParked()) {
      // The tunnel failed recently: go straight to the public address, but do
      // not give up on a tunnel that may already have recovered when the
      // public one is the one that is down.
      try {
        return await fetchFn(toFallbackInput(), init);
      } catch (error) {
        if (signal?.aborted) throw error;
        const response = await fetchFn(input, init);
        if (state) state.skipPrimaryUntil = 0;
        return response;
      }
    }
    try {
      const response = await fetchPrimaryWithinDeadline(
        fetchFn,
        input,
        init,
        signal,
        probeOrigin,
        onTunnelFailure,
      );
      if (
        (response.status === 502 || response.status === 503 || response.status === 504) &&
        !signal?.aborted
      ) {
        // Headers arrived, so the tunnel carried them: this is the gateway or
        // its upstream failing, not the tunnel. Fall back without blaming the
        // tunnel — otherwise one upstream incident would hide a healthy tunnel
        // from every session for a full recovery window.
        return await useFallback();
      }
      return guardTunnelStream(response, probeOrigin, fetchFn, onTunnelFailure);
    } catch (error) {
      if (signal?.aborted) throw error;
      // A probe already reported this one; reporting again would only describe
      // the same dead tunnel twice.
      if (!isTunnelAbandoned(error)) {
        onTunnelFailure?.(`tunnel request failed: ${describeEndpointFailure(error)}`);
      }
      return useFallback();
    }
  };
}

/** A short, credential-free description of a transport failure, for the report. */
function describeEndpointFailure(error: unknown): string {
  if (error instanceof Error) return error.message || error.name;
  return String(error);
}

/**
 * The `fetch` one request may hand to `api`'s adapter: the caller's wrapper
 * where the adapter accepts one, otherwise nothing. Callers keep building the
 * wrapper (response capture, header override); this only decides whether it
 * reaches the adapter. No-auth requests also strip pi-ai's required placeholder
 * credential before the request leaves the runtime.
 *
 * `provider` is the row the request is signed for. Only its vendor identity is
 * read here: a Minih Router row's gateway decodes a compressed request body
 * itself, which is worth the several-times smaller upload of a whole
 * conversation, while a direct vendor row has no such contract and keeps the
 * bytes its adapter produced.
 */
export function providerRequestFetch(
  api: Api | undefined,
  fetchFn: FetchFunction | undefined,
  authKind?: string,
  endpointFallback?: ProviderEndpointFallback,
  provider?: Pick<RuntimeProviderConfig, "vendorKey">,
): FetchFunction | undefined {
  if (!adapterAcceptsCustomFetch(api)) return undefined;
  const hasFallback = Boolean(
    endpointFallback?.primaryBaseUrl?.trim() &&
      endpointFallback?.fallbackBaseUrl?.trim() &&
      endpointFallback.primaryBaseUrl.trim().replace(/\/+$/, "") !==
        endpointFallback.fallbackBaseUrl.trim().replace(/\/+$/, ""),
  );
  const compressesForRouter = isMinihRouterVendorKey(provider?.vendorKey);
  if (authKind !== "none" && !hasFallback && !compressesForRouter) return fetchFn;
  let wrapped: FetchFunction = fetchFn ?? globalThis.fetch.bind(globalThis);
  if (hasFallback) {
    wrapped = withEndpointFallback(
      api,
      wrapped,
      endpointFallback!.primaryBaseUrl!,
      endpointFallback!.fallbackBaseUrl!,
      endpointFallback!.state,
      endpointFallback!.onTunnelFailure,
    );
  }
  if (authKind === "none") {
    wrapped = withoutNoAuthCredential(wrapped);
  }
  if (compressesForRouter) {
    // Outermost: the body is encoded once every other wrapper has finished with
    // the request, so a re-send down this chain repeats the same bytes.
    wrapped = withRouterRequestCompression(wrapped);
  }
  return wrapped;
}

/** Map a stored provider apiStyle onto a pi-ai wire API. Unknown styles fall
 * back to OpenAI Chat Completions, the pre-apiStyle behavior. */
export function apiBindingForStyle(apiStyle?: string): ApiBinding {
  switch (apiStyle) {
    case OPENCODE_GO_API_STYLE:
      return {
        api: "openai-completions",
        adapter: openAICompletionsApi,
        defaultBaseUrl: OPENCODE_GO_BASE_URL,
      };
    case "responses":
      return {
        api: "openai-responses",
        adapter: openAIResponsesApi,
        defaultBaseUrl: "https://api.openai.com/v1",
      };
    case "anthropic_messages":
      return {
        api: "anthropic-messages",
        adapter: anthropicMessagesApi,
        defaultBaseUrl: "https://api.anthropic.com",
      };
    case "openai_codex_responses":
      // ChatGPT subscription endpoint. The adapter speaks Responses with the
      // Codex conversation envelope, which is not the public /v1/responses API.
      return {
        api: "openai-codex-responses",
        adapter: openAICodexResponsesApi,
        defaultBaseUrl: "https://chatgpt.com/backend-api",
      };
    case "pi_messages":
      return {
        api: "pi-messages",
        adapter: piMessagesApi,
        defaultBaseUrl: "https://radius.pi.dev",
      };
    case "google_generative_ai":
      return {
        api: "google-generative-ai",
        adapter: googleGenerativeAIApi,
        defaultBaseUrl: "https://generativelanguage.googleapis.com/v1beta",
      };
    default:
      return {
        api: "openai-completions",
        adapter: openAICompletionsApi,
        defaultBaseUrl: "https://api.openai.com/v1",
      };
  }
}

/** The API key pi-ai signs requests with; no-auth uses a stripped placeholder. */
export function providerRequestKey(provider: RuntimeProviderConfig): string {
  return provider.authKind === "none"
    ? NO_AUTH_REQUEST_KEY
    : provider.apiKey;
}

/**
 * Resolve the wire API for one provider row. A catalog entry may pin a wire
 * API that differs from the provider-wide style (e.g. responses-only models
 * under an opencode_go provider, which defaults to Chat Completions). Honor
 * the model-level api when compatible or when the provider has no explicit
 * wire style; never let a foreign-family catalog match (e.g. Google Generative AI
 * on a Gemini model served by an OpenAI-compatible relay) overwrite the provider's
 * wire protocol (see #105, #1310).
 */
export function apiBindingForProviderModel(provider: RuntimeProviderConfig): ApiBinding {
  return apiBindingForStyle(providerRequestTransport(provider).apiStyle);
}

function providerRequestTransport(provider: RuntimeProviderConfig) {
  const modelStyle = resolveApiStyle(provider.modelConfig?.api);
  const resolvedProviderStyle = resolveApiStyle(provider.apiStyle);
  const providerStyle = resolvedProviderStyle ?? (provider.apiStyle ? normalizeApiStyle(provider.apiStyle) : undefined);
  // A Minih Router row is a user-addressed gateway like a custom endpoint: its
  // saved format names the route the gateway serves for every model it relays.
  const customEndpoint =
    provider.vendorKey?.trim().toLowerCase() === "custom" || isMinihRouterVendorKey(provider.vendorKey);
  const isOpenAiStyle = (style: string | undefined) =>
    style === "chat_completions" ||
    style === "responses" ||
    style === "openai_codex_responses" ||
    style === OPENCODE_GO_API_STYLE;
  const isCompatible =
    !providerStyle ||
    !modelStyle ||
    modelStyle === providerStyle ||
    (isOpenAiStyle(providerStyle) && isOpenAiStyle(modelStyle));
  // A custom endpoint's saved API format describes the user's actual gateway.
  // Published model metadata may describe another publisher's default adapter;
  // it cannot silently retarget that request. Other providers may use a
  // compatible model-level pin, such as OpenCode Go's Responses route (#105),
  // but foreign catalog protocols must not replace the provider's wire style.
  const apiStyle = customEndpoint
    ? provider.apiStyle ?? modelStyle
    : (isCompatible ? modelStyle : undefined) ?? provider.apiStyle;
  return nativeWebSearchTransport({
    apiStyle,
    baseUrl: provider.baseUrl ?? provider.modelConfig?.baseUrl ?? apiBindingForStyle(apiStyle).defaultBaseUrl,
    enabled: provider.modelConfig?.webSearch === true,
  });
}

/**
 * The desktop stores OAuth accounts under local row UUIDs, while pi-ai's
 * native Copilot model records carry the required client identity headers.
 * Preserve those transport defaults without changing the row identity used by
 * auth binding and transcript ownership.
 */
function nativeCopilotHeaders(modelId: string): Record<string, string> | undefined {
  const model = modelId
    ? (GITHUB_COPILOT_MODELS as Record<string, Model<Api> | undefined>)[modelId]
    : undefined;
  if (model?.headers) return model.headers;

  // A model returned by Pi or a user's Copilot entitlement may not be
  // present in pi-ai's pinned built-in catalog. Its transport still requires
  // the same client identity headers as every other Copilot model.
  return Object.values(GITHUB_COPILOT_MODELS).find((entry) => entry.headers)?.headers;
}

/** Add Copilot's request-context headers while retaining the local row id. */
export function copilotRequestHeaders(
  provider: Pick<RuntimeProviderConfig, "vendorKey">,
  context: Pick<Context, "messages">,
): Record<string, string> | undefined {
  if (provider.vendorKey?.trim().toLowerCase() !== "github-copilot") {
    return undefined;
  }
  return buildCopilotDynamicHeaders({
    messages: context.messages,
    hasImages: hasCopilotVisionInput(context.messages),
  });
}

/**
 * Row-scoped models bypass pi-ai's native Copilot Bearer branch, so the token
 * would leave as X-Api-Key. Send it as Bearer and null out X-Api-Key instead.
 * Keep apiKey set so the Anthropic SDK skips its default credential chain.
 * OpenAI-style adapters already sign an apiKey as Bearer.
 */
function copilotRequestAuth(
  provider: Pick<RuntimeProviderConfig, "vendorKey">,
  api: Api,
  auth: ModelAuth,
): ModelAuth {
  if (
    provider.vendorKey?.trim().toLowerCase() !== "github-copilot" ||
    api !== "anthropic-messages" ||
    !auth.apiKey
  ) {
    return auth;
  }
  const { apiKey, headers, ...rest } = auth;
  const requestHeaders: NonNullable<ModelAuth["headers"]> = Object.fromEntries(
    Object.entries(headers ?? {}).filter(([name]) => {
      const lowerName = name.toLowerCase();
      return lowerName !== "authorization" && lowerName !== "x-api-key";
    }),
  );
  return {
    ...rest,
    apiKey,
    headers: { ...requestHeaders, Authorization: `Bearer ${apiKey}`, "X-Api-Key": null },
  };
}

/**
 * Claude models that publish an effort ladder without a `budget_tokens`
 * option (Opus 4.7+, Opus 5.x, Fable, ...) reject `thinking.type=enabled`
 * with a 400. pi-ai only sends adaptive thinking when
 * `compat.forceAdaptiveThinking` is set. Legacy projections can lack that
 * compatibility record, so derive the flag from published reasoning options.
 */
function requiresAdaptiveThinking(
  model: Pick<ModelConfig, "reasoning" | "reasoningOptions">,
): boolean {
  const options = model.reasoningOptions ?? [];
  return (
    model.reasoning &&
    options.some((option) => option.type === "effort") &&
    !options.some((option) => option.type === "budget_tokens")
  );
}

export function buildProviderModel(
  provider: RuntimeProviderConfig,
): Model<Api> {
  const binding = apiBindingForProviderModel(provider);
  const catalog = provider.modelConfig;
  const catalogModel = catalog
    ? (({ source: _source, transcriptBinding: _transcriptBinding, supportsReasoningEffort: _supportsReasoningEffort, nativeCost, ...model }) => ({
        ...model,
        ...(nativeCost ? { cost: nativeCost } : {}),
      }))(catalog)
    : {
        ...genericModelConfig(provider.modelId, provider.baseUrl ?? binding.defaultBaseUrl),
        reasoning: provider.supportsReasoning,
        supportedThinkingLevels: provider.supportedThinkingLevels,
      };
  const baseUrl = runtimeBaseUrlForApi(
    binding.api,
    providerRequestTransport(provider).baseUrl ?? binding.defaultBaseUrl,
    provider.vendorKey,
  );
  const zhipuCompat = zhipuRequestCompat({
    vendorKey: provider.vendorKey,
    baseUrl,
  });
  const deepseekCompat = deepseekRequestCompat({
    vendorKey: provider.vendorKey,
    baseUrl,
    modelId: provider.modelId,
    family: catalogModel.family,
  });
  const copilotDefaults =
    provider.vendorKey?.trim().toLowerCase() === "github-copilot"
      ? nativeCopilotHeaders(provider.modelId)
      : undefined;
  const modelHeaders = {
    ...(copilotDefaults ?? {}),
    ...(catalogModel.headers ?? {}),
    ...(provider.authKind === "none" && binding.api === "google-generative-ai"
      ? { "x-goog-api-key": "" }
      : {}),
  };
  const thinkingProtocolCompat = catalogModel.thinkingProtocol
    ? { forceAdaptiveThinking: catalogModel.thinkingProtocol === "adaptive" }
    : undefined;
  const autoAdaptiveThinking =
    catalogModel.thinkingProtocol === undefined && requiresAdaptiveThinking(catalogModel);
  // A generic model projection can still be present when the catalog misses a
  // model (#926). OAuth vendor rows may expose live-only Claude ids, so only
  // use the id heuristic for non-OAuth rows without protocol or options.
  const customClaudeId =
    catalog?.source === "generic" &&
    provider.authKind !== "oauth" &&
    catalogModel.reasoning === true &&
    catalogModel.thinkingProtocol === undefined &&
    (catalogModel.reasoningOptions?.length ?? 0) === 0 &&
    binding.api === "anthropic-messages" &&
    /claude/i.test(provider.modelId);
  // OpenAI-compatible gateways are not guaranteed to implement the newer
  // `developer` role, even when the selected model supports reasoning. Keep
  // the broadest Chat Completions wire shape as the default; a catalog/model
  // override may opt into `developer` when the endpoint explicitly supports it.
  // Zhipu / Z.AI and DeepSeek-family Completions flags cannot use pi-ai's
  // provider-name detection: the row id stored as `model.provider` is a UUID.
  const compat =
    binding.api === "openai-completions"
      ? {
          ...(catalogModel.compat ?? {}),
          ...(thinkingProtocolCompat ?? {}),
          ...(zhipuCompat ?? {}),
          ...(deepseekCompat ?? {}),
          // Only an explicit saved binding may override endpoint compatibility.
          ...(typeof catalog?.supportsReasoningEffort === "boolean"
            ? { supportsReasoningEffort: catalog.supportsReasoningEffort }
            : {}),
          supportsDeveloperRole: catalogModel.compat?.supportsDeveloperRole === true,
        }
      : binding.api === "anthropic-messages" &&
          (catalogModel.thinkingProtocol === "adaptive" ||
            autoAdaptiveThinking ||
            customClaudeId)
        ? {
            ...(catalogModel.compat ?? {}),
            ...(thinkingProtocolCompat ?? {}),
            // Explicit protocol selection wins, followed by per-model compat;
            // the Claude-id heuristic supplies only the missing default.
            forceAdaptiveThinking:
              thinkingProtocolCompat?.forceAdaptiveThinking ??
              catalogModel.compat?.forceAdaptiveThinking ??
              true,
          }
        : thinkingProtocolCompat
          ? { ...(catalogModel.compat ?? {}), ...thinkingProtocolCompat }
          : catalogModel.compat;
  return {
    ...catalogModel,
    id: provider.modelId,
    api: binding.api,
    provider: provider.extensionAgentKey ? provider.id : (provider.vendorKey?.trim() || provider.id),
    baseUrl,
    webSearch:
      resolveNativeWebSearch({
        wireApi: binding.api,
        modelWebSearch: catalogModel.webSearch,
      }) === "on"
        ? true
        : undefined,
    // The session-affinity default sits under the row's own compat, so a
    // catalog entry that already answers the question keeps its answer.
    compat: {
      ...(sessionAffinityCompat(provider, binding.api, baseUrl) ?? {}),
      ...compat,
      // Responses gateways must not infer strict mode for ordinary function tools.
      ...(binding.api === "openai-responses" && isMinihRouterVendorKey(provider.vendorKey)
        ? { supportsStrictMode: true }
        : {}),
      ...transcriptCompat(catalog, provider.modelId, binding.api, baseUrl),
    },
    ...(Object.keys(modelHeaders).length > 0 ? { headers: modelHeaders } : {}),
  } as Model<Api>;
}

/** Account-local operation registry. Vendor identity stays internal; auth stays row-scoped. */
export function createAccountModels(
  provider: RuntimeProviderConfig,
  operations: Pick<Parameters<typeof createProvider>[0], "models" | "api" | "images" | "classifiers">,
): Models {
  const models = createModels({ authContext: { env: async () => undefined, fileExists: async () => false } });
  const providerId = provider.extensionAgentKey ? provider.id : (provider.vendorKey?.trim() || provider.id);
  models.setProvider(createProvider({
    id: providerId,
    name: provider.name,
    baseUrl: provider.baseUrl,
    ...operations,
    models: operations.models.map((model) => ({ ...model, provider: providerId })),
    auth: {
      apiKey: {
        name: `${provider.name} credential`,
        resolve: async () => ({
          auth: provider.resolveAuth
            ? await provider.resolveAuth()
            : provider.authKind === "none" ? {} : { apiKey: providerRequestKey(provider) },
        }),
      },
    },
  }));
  return models;
}

/** A single account registry for an effective chat binding and optional other operations. */
export function createProviderModels(
  provider: RuntimeProviderConfig,
  model: Model<Api>,
  operations?: Pick<Parameters<typeof createProvider>[0], "models" | "images" | "classifiers">,
): Models {
  const resolveAuth = provider.resolveAuth;
  return createAccountModels({
    ...provider,
    resolveAuth: async () => resolveAuth
      ? copilotRequestAuth(provider, model.api, await resolveAuth())
      : { apiKey: providerRequestKey(provider) },
  }, {
    ...operations,
    models: [model, ...(operations?.models ?? [])],
    api: withClaudeImageRequests(apiBindingForProviderModel(provider).adapter()),
  });
}
/** Build a pi-ai model collection for a trusted extension-owned agent. */
export function createExtensionAgentModels(input: {
  providerId: string;
  providerName: string;
  model: Model<Api>;
  stream: ProviderStreams;
}): Models {
  const models = createModels({ authContext: { env: async () => undefined, fileExists: async () => false } });
  models.setProvider(
    createProvider({
      id: input.providerId,
      name: input.providerName,
      models: [input.model],
      auth: {
        apiKey: {
          name: `${input.providerName} plugin credential`,
          resolve: async () => ({ auth: { apiKey: "minih-agent-desktop-plugin-agent" } }),
        },
      },
      api: input.stream,
    }),
  );
  return models;
}
