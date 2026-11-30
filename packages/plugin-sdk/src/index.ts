import { isValidBusTopic, isValidBusTopicPattern } from "./bus-topics.js";
//
// The one contract this package shares with the host instead of declaring its
// own: a keep-warm answer is the host's verdict, and a plugin that re-described
// it could drift from what the host actually enforced.
import type {
  KeepWarmResult,
  KeepWarmSkipReason,
  KeepWarmUsage,
} from "@minih-agent/shared";

export type { KeepWarmResult, KeepWarmSkipReason, KeepWarmUsage };
import {
  parseFsPolicy,
  resolveFsAccess,
  PLUGIN_FS_MODES,
  type PluginFsPolicy,
} from "./fs-policy.js";
import { validateMcpServer } from "./mcp-config.js";
import { localizedStringError } from "./localized-label.js";
import {
  validateCredentialContributions,
  validateScheduleContributions,
  validateTasksContribution,
  validateWebhookContributions,
  type PluginCredentialContrib,
  type PluginScheduleContrib,
  type PluginTaskPermissionMode,
  type PluginTasksContrib,
  type PluginWebhookContrib,
} from "./host-capabilities.js";
import {
  parseNetDomains,
  parseNetTcpEndpoints,
  type PluginNetDomain,
  type PluginTcpEndpoint,
} from "./net-policy.js";
import {
  isThemeAssetPath,
  normalizeThemeAssetPath,
  THEME_ASSET_EXTENSIONS,
} from "./theme-css.js";
import {
  validatePluginThemeVariableDeclaration,
  type PluginThemeVariableContrib,
} from "./theme-variables.js";

/** Host-mediated HTTP request; redirect defaults to the legacy follow policy. */
export type PluginNetFetchInput = {
  url: string;
  method?: string;
  headers?: Record<string, string>;
  body?: string;
  timeoutMs?: number;
  /** Defaults to follow. error refuses any 3xx; manual returns it unchanged. */
  redirect?: "follow" | "error" | "manual";
  /**
   * One declared credential slot (`contributes.credentials`) to inject into this
   * request (`credentials.use`). The host resolves the value and puts it on the
   * wire itself: the response header the credential travelled in is removed, a
   * redirect to another origin is refused instead of followed, and the slot's
   * own `scope.domains` plus `manifest.net.domains` both have to admit the host.
   * A slot that is not configured fails with `CREDENTIAL_NOT_CONFIGURED`.
   */
  credentialRef?: string;
};

/** One instance of a multi-instance credential slot. Never a secret. */
export type PluginCredentialInstanceStatus = {
  /** Host-generated, opaque; the value `credentialRef` spells after `#`. */
  instanceId: string;
  /** The `labelField` value, so a plugin can name the account. */
  label: string;
  /** Non-secret field values only. Secret fields never appear here. */
  publicFields: Record<string, string>;
  configured: true;
};

/**
 * One declared credential slot and whether the user filled it. Never a secret.
 *
 * A single-instance slot answers `{id, configured}` exactly as released. A slot
 * that declares `multiple` adds the three instance fields, and its `configured`
 * still means "at least one instance".
 */
export type PluginCredentialSlotStatus = {
  id: string;
  configured: boolean;
  /** Present only for a slot that declares `multiple`. */
  multiple?: true;
  /**
   * The bound the manifest declared. Absent when it declares none, so a plugin
   * can show a count without inventing a limit.
   */
  max?: number;
  /** The host's own ceiling for one slot; `CREDENTIAL_LIMIT` at this count. */
  limit?: number;
  /** Present only for a slot that declares `multiple`; oldest first. */
  instances?: PluginCredentialInstanceStatus[];
};

export type PluginNetFetchResult = {
  status: number;
  headers: Record<string, string>;
  bodyText: string;
};

/**
 * One `mail.send` call (`mail.send`). The host performs the whole SMTP session:
 * it dials, logs in with the account's own password and delivers. The plugin
 * never sees the password, the socket, or the server's own text — only which
 * addresses were accepted and, when the server named one, the queue id.
 */
export type PluginMailSendInput = {
  /**
   * The account to send from: a declared `imap` slot, plus the instance when the
   * slot holds several. The message goes out as that instance's own address and
   * with its own password.
   */
  credential: { slot: string; instanceId?: string };
  /**
   * The outgoing server a manifest presets in `manifest.net.tcp`. A declared
   * endpoint with `tls: false` is reached with STARTTLS and never in the clear.
   * Omit it for an account that stores its own server (`userSend`); naming one
   * there is `INVALID_ARGUMENT`.
   */
  endpoint?: { host: string; port: number };
  /**
   * Who the message is from and to. `from` must be the account's own address,
   * and it must match the message's own `From:` header; `bcc` is delivered
   * without a `Bcc:` header in the message.
   */
  envelope: {
    from: string;
    to: string[];
    cc?: string[];
    bcc?: string[];
  };
  /** The RFC 5322 message, exactly as it should arrive. */
  mime: Uint8Array;
  /** Give up after this long; the host caps it. */
  timeoutMs?: number;
};

export type PluginMailSendResult = {
  /** Addresses the server accepted for delivery. */
  accepted: string[];
  /** Addresses the server refused; the message was not retried with them. */
  rejected: string[];
  /** The queue id the server named for this message, when it named one. */
  messageId?: string;
};

/**
 * Manifest id shape frozen by docs/spec/07-plugins/02-plugin-manifest-schema.md:
 * a lowercase dotted namespace such as `demo.hello` or `pi.browser`.
 */
export const PLUGIN_ID_PATTERN = /^[a-z0-9]+(\.[a-z0-9_-]+)+$/;

/** `author` may be a display string or a contact object (manifest schema §2). */
export type PluginManifestAuthor =
  | string
  | string
  | { name: string; email?: string; url?: string };

/**
 * One locale's display strings (`manifest.i18n`).
 *
 * `en` and `zh-CN` are the contract locales: the shell reads `zh-CN` for every
 * Chinese locale and English for everything else. Every field is optional, and
 * a partially translated block falls back per field, so a missing one keeps the
 * author's own `name` / `description` instead of blanking it out.
 */
export type PluginDisplayI18n = {
  name?: string;
  description?: string;
  safetyNotes?: string;
};

/** Locale id → display strings, as a plugin declares them in `manifest.i18n`. */
export type PluginI18nMap = Record<string, PluginDisplayI18n>;
export type PluginManifest = {
  schemaVersion: number;
  id: string;
  name: string;
  version: string;
  description?: string;
  /**
   * Display strings per locale. The flat `name`/`description` above stay the
   * author's own language and remain the fallback; the shell shows the entry
   * matching the app language and only reads these two contract locales.
   */
  i18n?: PluginI18nMap;
  author?: PluginManifestAuthor;
  homepage?: string;
  repository?: string;
  /**
   * Renderer entry (ES module path relative to the plugin root). Declaring it
   * requires the `renderer.extension` permission; the module loads into the
   * host renderer and registers UI slot components through `pi.slots`.
   */
  renderer?: string;
  /**
   * Outbound actions the renderer components may dispatch
   * (`PLUGIN_RENDERER_ACTIONS`). Declaring fewer is safe; an action outside
   * this list is refused with `PLUGIN_ACTION_UNDECLARED`. A word this host does
   * not implement still installs, so a manifest written for a newer host
   * loads, and is refused at dispatch with `PLUGIN_ACTION_UNKNOWN`. Requires
   * `renderer.extension`.
   */
  rendererActions?: string[];
  /**
   * Methods the plugin's `onRendererCall` answers for `plugin.call`.
   * Whitelist: an undeclared method is refused with `PLUGIN_CALL_NO_HANDLER`.
   * Requires `renderer.extension`.
   */
  rendererCallMethods?: string[];
  main: string;
  icon?: string;
  /**
   * First-registration default for bundled plugins. Omitted means enabled.
   * Marketplace and development installs still enable after the user grants
   * permissions.
   */
  enabledByDefault?: boolean;
  ui?: {
    panel?: string;
    width?: number;
    height?: number;
    title?: PluginLocalizedString | string;
    /**
     * Panel placement. `"panel"` (default) keeps the host-owned 46px titlebar
     * band and its three-control capsule. `"widget"` opens the same sandboxed
     * page as a transparent, frameless floating surface: no band, no capsule,
     * a drag map over the whole window, and a host context menu that closes,
     * minimizes, or pins it. A widget may be smaller than a panel — see
     * `PLUGIN_PANEL_MIN_SIZE` / `PLUGIN_PANEL_WIDGET_MIN_SIZE` in the host.
     */
    shape?: "panel" | "widget";
    /** Floating widget placement only: keep the surface above other windows. */
    alwaysOnTop?: boolean;
    /** Overrides the per-shape default: panels are resizable, widgets are not. */
    resizable?: boolean;
  };
  contributes?: {
    commands?: Array<{
      id: string;
      title: string;
      keywords?: string[];
      category?: string;
    }>;
    agentTools?: Array<{
      name: string;
      description: string;
      risk?: "low" | "medium" | "high";
      /**
       * Action names that may run in Plan or Goal mode. Omitted or empty
       * means the tool is hidden from the model in those modes (ADR 0211).
       * Only meaningful when the schema has an `action` enum and every
       * entry is a value of that enum; the host enforces the restriction
       * even if a plugin mis-declares, so misuse is caught at execute time.
       */
      planSafeActions?: readonly string[];
      schema?: unknown;
    }>;
    /** Relative skill paths, or entries that override the parsed metadata. */
    skills?: Array<string | PluginSkillContrib>;
    /**
     * ExtensionAPI modules (the pi CLI extension contract) that run inside the
     * agent process with the agent's own access. Requires the
     * `agent.extension` permission; each path is a `.ts` / `.js` file inside
     * the plugin directory (spec 07-plugins/16).
     */
    agentExtensions?: string[];
    /**
     * Providers this plugin adds to Settings' provider list. Requires the
     * `provider.register` permission; each row is read-only for the user and
     * refreshed from this manifest on every load. API-key providers are also
     * offered in the Add Service chooser until the user stores a key. An
     * optional category groups those chooser entries; it is display metadata
     * and may be localized.
     */
    providers?: PluginProviderContrib[];
    settings?: PluginSettingContrib[];
    themes?: PluginThemeContrib[];
    /** A host-rendered, image-card theme selector in Settings → Extensions. */
    scenicThemes?: PluginScenicThemesContrib;
    /** Native window background for this plugin's themes (ADR 0248). */
    windowAppearance?: PluginWindowAppearanceContrib;
    mcpServers?: PluginMcpServerContrib[];
    services?: PluginServiceContrib[];
    bus?: PluginBusContrib;
    /** Surfaces the plugin docks inside the host's work panel. */
    views?: PluginViewContrib[];
    /** External session namespaces this plugin may import and own. */
    sessionSources?: PluginSessionSourceContrib[];
    /**
     * System-wide accelerators this plugin may own (`keyboard.globalShortcut`).
     * Each entry maps one accelerator to one of the plugin's own commands; the
     * host registers, conflict-checks, and releases it with the plugin.
     */
    globalShortcuts?: PluginGlobalShortcutContrib[];
    /** User-invoked text actions beside the Composer controls. */
    composerTransforms?: PluginComposerTransformContrib[];
    /**
     * Credential slots the user fills in Settings (`credentials.use`). The
     * host stores each value and injects it into the egress path the plugin
     * names by `credentialRef`; there is no API that returns the secret.
     */
    credentials?: PluginCredentialContrib[];
    /**
     * Inbound webhook receivers (`inbound.webhook`). The host owns the
     * listener, the path and the per-webhook token; the plugin only receives
     * the events the host already accepted.
     */
    webhooks?: PluginWebhookContrib[];
    /**
     * Plugin-owned timers (`scheduler`). The host wakes the plugin's handler;
     * no model turn is involved.
     */
    schedules?: PluginScheduleContrib[];
  };
  permissions?: string[];
  /**
   * File scope. The `fs.read` / `fs.write` / `fs.delete` permissions say
   * whether the plugin may touch files; this says which ones. Anything outside
   * the declared scope falls to the user at call time, so an omitted block is
   * safe rather than broad.
   */
  fs?: PluginFsPolicy;
  /**
   * Egress allowlist. Every outbound path the host owns — the panel session,
   * `pi.net.fetch`, remote MCP endpoints — is confined to these hostnames.
   * Omitted or empty means no egress, whatever `net.fetch` says.
   */
  net?: {
    domains?: PluginNetDomain[];
    /**
     * Literal TCP endpoints the host may connect to on the plugin's behalf.
     * At most four connections may be open simultaneously. The plugin gets a
     * handle, never the socket. Absent means no raw connections.
     */
    tcp?: PluginTcpEndpoint[];
  };
  /**
   * Task surface (`tasks.read` / `tasks.manage`). A plugin-created task runs
   * with `min(maxPermission, the employee's own mode)`, so a declaration can
   * only narrow what the employee was already allowed to do; `auto` is never
   * implied and has to be written down here.
   */
  tasks?: PluginTasksContrib;
  /**
   * Host engine semver range. `piDesktop` is the upstream PI-Desktop field;
   * `minihAgent` is the fork's alias. Both are accepted so upstream-native
   * plugins install unchanged; validateManifest normalizes `piDesktop` into
   * `minihAgent` when the alias is absent.
   */
  engines?: { minihAgent?: string; piDesktop?: string };
  activationEvents?: string[];
};

/**
 * Host-owned chrome labels (`ui.title`, views, destinations, session sources).
 * Do not use this for plugin-owned copy; read `pi.app.getLocale` instead
 * (ADR 0280). Shell UI may add locales; plugins still ship en + zh-CN.
 */
export type PluginLocalizedString = {
  en: string;
  "zh-CN": string;
};

export type PluginSessionSourceContrib = {
  id: string;
  label?: string | PluginLocalizedString;
};

/** A user-invoked transformation of the current Composer text. */
export type PluginComposerTransformContrib = {
  id: string;
  title: string | PluginLocalizedString;
  undoTitle?: string | PluginLocalizedString;
};

/** Input excludes conversation history, attachments, and file paths. */
export type PluginComposerTransformInput = {
  id: string;
  text: string;
  modelKey?: string;
};

export type PluginSessionMessage =
  | { role: "user"; content: string; createdAt: string }
  | {
      role: "assistant";
      content: string;
      createdAt: string;
      modelId?: string;
      providerId?: string;
    }
  | {
      role: "tool";
      content: string;
      createdAt: string;
      toolName: string;
      toolCallId: string;
      toolStatus: "success" | "error";
      toolArgs?: unknown;
      toolResult?: unknown;
    };

export type PluginSessionImportInput = {
  source: string;
  externalId: string;
  title: string;
  /** Explicit host project created through `pi.project.create`; omitted stays unbound. */
  projectId?: number | null;
  projectPath?: string | null;
  modelId?: string | null;
  providerId?: string | null;
  createdAt: string;
  updatedAt: string;
  messages: PluginSessionMessage[];
};

export type PluginSessionImportResult = {
  sessionId: string;
  imported: boolean;
  skipped: boolean;
};

export type PluginSessionBatchImportInput = {
  source: string;
  sessions: Array<Omit<PluginSessionImportInput, "source">>;
  mode?: "skip" | "fail";
};

export type PluginSessionBatchImportResult = {
  results: Array<{
    externalId: string;
    sessionId: string | null;
    status: "imported" | "skipped" | "failed";
    errorCode?: string;
    errorMessage?: string;
  }>;
  imported: number;
  skipped: number;
  failed: number;
};

export type PluginProjectRecord = {
  projectId: number;
  path: string;
  name: string;
};

export type PluginSessionListItem = {
  sessionId: string;
  title: string;
  source: string;
  externalId: string;
  projectId: number | null;
  messageCount: number;
  originKind: "imported" | "created";
  bound: { workspace: boolean; model: boolean };
  createdAt: string;
  updatedAt: string;
};

export type PluginSessionListResult = {
  items: PluginSessionListItem[];
  nextCursor?: string;
};

export type PluginSessionGetResult = {
  sessionId: string;
  title: string;
  source: string;
  externalId: string;
  originKind: "imported" | "created";
  projectId: number | null;
  projectPath: string | null;
  modelId: string | null;
  providerId: string | null;
  history: {
    projectPath: string | null;
    modelId: string | null;
    providerId: string | null;
  };
  messageCount: number;
  createdAt: string;
  updatedAt: string;
};

/** Bounded first-turn data for an eligible default-titled session, never a full transcript. */
export type PluginAutoTitleContext = {
  sessionId: string;
  expectedTitle: string;
  userPrompt: string;
  assistantReply?: string;
  modelKey?: string;
  /** Bounded paste text and reference names require `session.titleContext`. */
  pastedMaterial?: string;
  referencedFiles?: string[];
  /** Current compaction summary requires `session.titleContext`. */
  summary?: string;
  summaryFingerprint?: string;
};

/**
 * One completed turn as a flat fact row (`usage.read`). The host serves raw
 * counters — per-turn tokens and identifiers only; no message body ever
 * crosses the bridge, and every dashboard shape (streaks, heatmaps, shares)
 * stays the plugin's own computation.
 */
export type PluginUsageTurn = {
  turnId: string;
  sessionId: string;
  sessionTitle: string | null;
  projectId: number | null;
  providerId: string | null;
  modelId: string | null;
  startedAt: number;
  endedAt: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  reasoningTokens: number;
};

/**
 * A keyset-paginated page of completed turns, ordered by `endedAt`
 * ascending. `nextCursor` is opaque: pass it back as `cursor` to fetch the
 * next page; it is `null` when the window is exhausted.
 */
export type PluginUsageTurnPage = {
  turns: PluginUsageTurn[];
  nextCursor: string | null;
};

/** Input to the read-only learned-memory listing (`memory.read`). */
export type PluginMemoryListInput = {
  scope: "user" | "project";
  /** Required when `scope` is `project`; an absolute folder path. */
  path?: string;
  kind?: "preference" | "feedback" | "fact" | "reference";
  /** 1..=200 rows; default 50. */
  limit?: number;
  /** Non-negative row offset; default 0. */
  offset?: number;
};

/** Explicit plugin-facing fields for one active learned-memory note. */
export type PluginMemoryEntry = {
  id: string;
  scope: "user" | "project";
  kind: "preference" | "feedback" | "fact" | "reference";
  content: string;
  rationale: string | null;
  origin: "explicit" | "user_ui" | "extracted";
  evidence: "user_stated" | "verified" | "inferred";
  createdAt: number;
  updatedAt: number;
};

/** A bounded learned-memory page; the host can disable reads without an error. */
export type PluginMemoryListResult = {
  readEnabled: boolean;
  entries: PluginMemoryEntry[];
  nextOffset: number | null;
};

/**
 * One archived conversation, as the change feed lists it. The projection is
 * redacted by the host: no thinking, no tool results, no attachments.
 */
export type PluginConversationChange = {
  sessionId: string;
  title: string;
  /** Epoch ms. */
  createdAt: number;
  /** Epoch ms of the newer of the session row and its summary. */
  updatedAt: number;
  project: { name: string; path: string; gitRemote?: string } | null;
  /** Highest message sequence the session holds; `0` when it has none. */
  lastSeq: number;
  /** `null` until the first summary is stored for this session. */
  summaryRevision: number | null;
  /** The session was deleted, purged, or excluded from learning. */
  removed: boolean;
};

/** Input to the read-only conversation change feed (`conversation.read`). */
export type PluginConversationChangesInput = {
  /** Opaque cursor from a previous `nextCursor`. */
  cursor?: string;
  /** 1..=100 rows per page; default 50. */
  limit?: number;
};

/** One page of the conversation change feed. */
export type PluginConversationChangesResult = {
  /** `false` when the user's archive switch is off; the list is then empty. */
  enabled: boolean;
  items: PluginConversationChange[];
  nextCursor: string | null;
};

/** The fixed-field summary the host stored for one conversation. */
export type PluginConversationSummary = {
  goal: string;
  decisions: string[];
  outcomes: string[];
  files: string[];
  openItems: string[];
  tags: string[];
};

export type PluginConversationSummaryResult = {
  revision: number;
  /** Messages at or before this sequence are covered by the summary. */
  coveredSeq: number;
  summary: PluginConversationSummary;
};

/** One tool call inside a turn, reduced to a single redacted line. */
export type PluginConversationToolLine = {
  name: string;
  /** Tool name plus its key argument, already redacted and truncated. */
  line: string;
  isError: boolean;
};

/** One user turn of an archived conversation. */
export type PluginConversationTurn = {
  /** 0-based turn index; pass `nextTurn` back as `fromTurn` to continue. */
  index: number;
  /** Epoch ms of the turn's first message. */
  startedAt: number;
  user: string;
  assistant: string;
  tools: PluginConversationToolLine[];
  /** The checkpoint that applies from this turn onward, if there is one. */
  compaction?: string;
};

export type PluginConversationTranscriptInput = {
  sessionId: string;
  /** 0-based first turn; default 0. */
  fromTurn?: number;
  /** 1..=200 turns per page; default 50. */
  limit?: number;
};

export type PluginConversationTranscriptResult = {
  turns: PluginConversationTurn[];
  nextTurn: number | null;
  /** Highest message sequence the session holds at read time. */
  lastSeq: number;
};

export type PluginSessionMessageResult = {
  id: string;
  role: "user" | "assistant" | "tool";
  content: string;
  contentTruncated?: boolean;
  createdAt: string;
  origin: "external";
  tool?: {
    name: string;
    callId: string;
    status: "success" | "error";
    args?: unknown;
    result?: unknown;
  };
};

export type PluginSessionMessageListResult = {
  items: PluginSessionMessageResult[];
  nextCursor?: string;
};

/** Resolve a plugin label using the active Minih-Agent-Desktop locale. */
export function resolvePluginLocalizedString(
  value: string | PluginLocalizedString | undefined,
  locale: string | undefined,
  fallback = "",
): string {
  if (typeof value === "string") return value || fallback;
  if (!value) return fallback;
  const normalized = locale?.replaceAll("_", "-").toLowerCase();
  const simplifiedChinese =
    normalized === "zh" ||
    normalized === "zh-cn" ||
    normalized?.startsWith("zh-cn-") ||
    normalized === "zh-hans" ||
    normalized?.startsWith("zh-hans-") ||
    normalized === "zh-sg" ||
    normalized?.startsWith("zh-sg-");
  const preferred = simplifiedChinese ? value["zh-CN"] : value.en;
  return preferred || value.en || value["zh-CN"] || fallback;
}

export type PluginSettingType =
  | "string"
  | "number"
  | "boolean"
  | "select"
  | "model"
  | "json"
  | "shortcut";

export type PluginSettingOption = {
  /** Resolved by the host to the app language; a plain string is as written. */
  label: PluginLocalizedString | string;
  value: string | number | boolean;
};

export type PluginSettingContrib = {
  key: string;
  /**
   * Label for the generated sheet. A locale map is resolved to the app language
   * (ADR 0340); a plain string is the author's own language.
   */
  title: PluginLocalizedString | string;
  /** Help text for the generated sheet. Same rule as `title`. */
  description?: PluginLocalizedString | string;
  type: PluginSettingType;
  default?: unknown;
  enum?: PluginSettingOption[];
  /** Recognized so the validator can reject secrets until secure storage exists. */
  secret?: boolean;
  /** Shortcut settings invoke this command in the current app window. */
  command?: string;
  /** Reserved for the future; only plugin-local shortcuts are accepted today. */
  scope?: "plugin";
};

export type PluginSkillContrib = {
  /** Plugin-local skill id. Defaults to the file name without its extension. */
  id?: string;
  /** Relative path to the skill document. */
  path: string;
  /** Overrides the `name` parsed from the document front matter. */
  name?: string;
  /** Overrides the `description` parsed from the document front matter. */
  description?: string;
};

export type PluginThemeContrib = {
  id: string;
  label: string;
  /** Relative path to a `.css` file contributed by the plugin. */
  path: string;
  /** Base palette the overrides are layered on. Defaults to `dark`. */
  base?: "light" | "dark";
  /**
   * Package-relative or absolute paths (extension whitelist, 4 MB summed) this theme's CSS may
   * reference with `url()`. The host rewrites each matching reference to its own
   * `plugin-asset://` scheme; anything not declared here is still refused.
   */
  assets?: string[];
  /** Values accepted by the typed `pi.themes.setVariables` API. */
  variables?: PluginThemeVariableContrib[];
};

/**
 * Data only: the host owns every DOM node, style, and interaction for this
 * Settings destination so a scenic canvas never sits behind a plugin document.
 */
export type PluginScenicThemesContrib = {
  id: string;
  label: PluginLocalizedString;
  description: PluginLocalizedString;
  keywords?: PluginLocalizedString[];
  icon: "palette";
  themes: PluginScenicThemeCardContrib[];
};

export type PluginScenicThemeCardContrib = {
  themeId: string;
  label: PluginLocalizedString;
  description: PluginLocalizedString;
  previewAsset: string;
};

/** Wire format a contributed provider may declare. Absent means `chat_completions`. */
export const PLUGIN_PROVIDER_API_STYLES = [
  "chat_completions",
  "opencode_go",
  "responses",
  "anthropic_messages",
  "google_generative_ai",
  "openai_codex_responses",
  "pi_messages",
] as const;

export type PluginProviderApiStyle = (typeof PLUGIN_PROVIDER_API_STYLES)[number];

/**
 * Credential a contributed provider accepts. Absent means `api_key`.
 */
export const PLUGIN_PROVIDER_AUTH_KINDS = ["api_key", "none", "oauth"] as const;

export type PluginProviderAuthKind = (typeof PLUGIN_PROVIDER_AUTH_KINDS)[number];

/** Host-rendered sign-in metadata for an OAuth provider contribution. */
export type PluginProviderOAuthContrib = {
  loginLabel?: string;
  isSubscription?: boolean;
};

/** Secret state stored encrypted by the Host and passed only to the plugin callback. */
export type PluginProviderOAuthCredential = {
  accessToken: string;
  refreshToken?: string;
  /** Unix epoch milliseconds. Omit when the access token does not expire. */
  expiresAt?: number;
  accountLabel?: string;
  headers?: Record<string, string>;
};

export type PluginProviderOAuthPrompt = {
  type: "text" | "secret" | "select" | "manual_code";
  message: string;
  placeholder?: string;
  options?: Array<{ id: string; label: string; description?: string }>;
};

/** Non-secret progress the Host may show during a plugin-owned OAuth flow. */
export type PluginProviderOAuthEvent =
  | { kind: "info"; message: string; links?: Array<{ url: string; label?: string }> }
  | { kind: "authUrl"; url: string; instructions?: string }
  | {
      kind: "deviceCode";
      userCode: string;
      verificationUri: string;
      intervalSeconds?: number;
      expiresInSeconds?: number;
    }
  | { kind: "progress"; message: string };

export type PluginProviderOAuthRequest = {
  operation: "login" | "refresh";
  /** Plugin-local provider contribution id. */
  providerId: string;
  /** Present during login; use it for Host-rendered prompts and progress. */
  loginId?: string;
  /** Present during refresh; never sent to the renderer or Agent Runtime. */
  credential?: PluginProviderOAuthCredential;
};

/** Runtime context for a provider OAuth callback. */
export type PluginProviderOAuthContext = {
  /** Aborted when the user cancels sign-in, the plugin unloads, or the call times out. */
  signal: AbortSignal;
};

/** Upper bound on the model list of one contributed provider. */
export const MAX_PLUGIN_PROVIDER_MODELS = 64;

/** One model a contributed provider exposes to the model picker. */
export type PluginProviderModelContrib = {
  /** Model id sent on the wire, 1..256 characters. */
  id: string;
  /** Label shown in the picker; the id when omitted. */
  name?: string;
  /** Context window in tokens; the runtime default when omitted. */
  contextWindow?: number;
  /** Max output tokens; the runtime default when omitted. */
  maxTokens?: number;
  /** Whether the model accepts image input. */
  supportsImages?: boolean;
  /**
   * Thinking levels the picker may offer for this model, most restrictive
   * first (e.g. `["off", "low", "high"]`). Names outside the canonical set are
   * dropped. Omit for a model that exposes no reasoning control.
   */
  thinkingLevels?: string[];
  /**
   * Which of `thinkingLevels` a new session opens on. Ignored unless it names
   * one of them. Omit to let the runtime pick the first available level.
   */
  defaultThinkingLevel?: string;
};

/**
 * One provider a plugin adds to Settings' provider list. The row appears as
 * `plugin:<pluginId>:<id>` and is read-only in Settings. API-key credentials
 * stay in the Host; OAuth callbacks can access only this provider's own OAuth
 * credential under the `provider.oauth` permission.
 */
export type PluginProviderContrib = {
  /** Plugin-local id matching [a-zA-Z][a-zA-Z0-9_-]{0,63}, unique per plugin. */
  id: string;
  /** Display name for the provider row; required and non-empty. */
  name: string;
  /** Optional Add Service chooser group; defaults to the plugin name. */
  category?: string | PluginLocalizedString;
  /** Optional short introduction shown on hover/focus in Add Service. */
  description?: string | PluginLocalizedString;
  /** Vendor the row is attributed to; `custom` when omitted. */
  vendorKey?: string;
  /** Endpoint the runtime reaches; must be an absolute http(s) URL. */
  baseUrl?: string;
  apiStyle?: PluginProviderApiStyle;
  authKind?: PluginProviderAuthKind;
  /** OAuth sign-in metadata; valid only when `authKind` is `oauth`. */
  oauth?: PluginProviderOAuthContrib;
  /** Up to 64 models with unique ids. An empty list enables endpoint discovery after key setup. */
  models: PluginProviderModelContrib[];
};

/**
 * Native window chrome a theme may ask for. Only honoured while one of this
 * plugin's themes is the selected theme, and only with the
 * `ui.window.appearance` grant.
 */
export type PluginWindowAppearanceContrib = {
  /** `#rrggbb` or `#rrggbbaa`, applied per resolved palette; Windows 11 flattens alpha over the built-in palette. */
  backgroundColor?: { light?: string; dark?: string };
  /** Windows main-window radius request in DIP; Windows 11 uses the system radius for positive values. */
  cornerRadius?: number;
};

export const MAX_WINDOW_CORNER_RADIUS = 24;

/** The only colour form a contributed window background may take. */
export const WINDOW_BACKGROUND_COLOR_PATTERN = /^#[0-9a-fA-F]{6}([0-9a-fA-F]{2})?$/;

export function isWindowBackgroundColor(value: unknown): value is string {
  return typeof value === "string" && WINDOW_BACKGROUND_COLOR_PATTERN.test(value);
}

export type PluginMcpServerContrib = {
  id: string;
  label?: string;
  transport: "stdio" | "http";
  /** stdio only: bare PATH name or plugin-relative executable. */
  command?: string;
  args?: string[];
  /** stdio only: literal values, or `{ "setting": "<key>" }` to read plugin settings. */
  env?: Record<string, string | { setting: string }>;
  /** http only: an absolute `http://` or `https://` endpoint. */
  url?: string;
  headers?: Record<string, string | { setting: string }>;
};

export type PluginServiceContrib = {
  id: string;
  label?: string;
  /** Restart the plugin process when it exits unexpectedly. Defaults to true. */
  autoRestart?: boolean;
};

export type PluginBusContrib = {
  /** Topics this plugin may publish to. */
  publish?: string[];
  /** Topic patterns this plugin may subscribe to. */
  subscribe?: string[];
};
/** One system-wide accelerator a plugin declares (`keyboard.globalShortcut`). */
export type PluginGlobalShortcutContrib = {
  /** Local id, unique inside the plugin; also the handle later handed back. */
  id: string;
  /**
   * Command to run, which must be declared in `contributes.commands`. A
   * shortcut carries no payload and can only reach this plugin's own commands.
   */
  command: string;
  /**
   * Accelerator the host registers until the user overrides it. The host
   * reports an OS-reserved or already-claimed accelerator as a registration
   * error rather than silently replacing the other owner.
   */
  default?: string;
};

/** One accelerator the host currently holds for this plugin. */
export type PluginGlobalShortcut = {
  id: string;
  accelerator: string;
  command: string;
  /** False when the OS or another owner holds the accelerator instead. */
  registered: boolean;
  /** Why registration failed, when it did. */
  error?: string;
};

/**
 * Icon tokens a docked view may name.
 *
 * Deliberately a closed set drawn from the host's own icon library rather than
 * a plugin-supplied SVG: the icon is rendered inside the host's chrome, next to
 * first-party controls, so accepting plugin markup there would add an injection
 * surface and let a plugin impersonate host UI for nothing gained. An unknown
 * token is not an error — the host falls back to a lettered tile — so this list
 * can grow without invalidating installed plugins.
 */
export const PLUGIN_VIEW_ICONS = [
  "bell",
  "book",
  "bot",
  "branch",
  "browser",
  "chat",
  "clock",
  "diff",
  "files",
  "folder",
  "image",
  "key",
  "link",
  "list-checks",
  "mail",
  "palette",
  "plug",
  "pull-request",
  "search",
  "server",
  "shield",
  "sparkles",
  "target",
  "terminal",
  "workflow",
  "wrench",
] as const;

export type PluginViewIcon = (typeof PLUGIN_VIEW_ICONS)[number];

/**
 * Placements a contributed view may declare, in the order the host declares
 * them. `panel` is the default and keeps the work-panel launcher and tab;
 * `sidebar` moves the entry to the left sidebar and opens the page in the main
 * content area.
 */
export const PLUGIN_VIEW_PLACEMENTS = ["panel", "sidebar"] as const;

/**
 * One surface the plugin docks inside the host's work panel.
 *
 * A view is the same isolated web page as `ui.panel`, rendered in the panel
 * column instead of a separate window. A plugin may declare several: a Git
 * plugin can ship "Changes" and "History" as two independent entries.
 */
export type PluginViewContrib = {
  /** Plugin-local view id; `<pluginId>/<id>` addresses it globally. */
  id: string;
  /** Menu label. Localized objects are resolved against the host locale. */
  title: PluginLocalizedString | string;
  /** Token from `PLUGIN_VIEW_ICONS`; anything else renders as a letter tile. */
  icon?: string;
  /** Relative path to the view's HTML entry. */
  entry: string;
  /** Ascending sort key within the plugin-views menu group. Defaults to 0. */
  order?: number;
  /**
   * Where the host offers this view. `panel` (default) is a launcher row and tab
   * in the right work panel. `sidebar` is one host-drawn entry near the top of
   * the left sidebar that opens the page in the main content area, with no chat
   * session behind it.
   */
  placement?: PluginViewPlacement;
};

/** Placement values a `contributes.views` entry may declare. */
export type PluginViewPlacement = "panel" | "sidebar";

export type PluginCommand = {
  id: string;
  title: string;
  keywords?: string[];
  category?: string;
  run: () => Promise<void> | void;
};

export type PluginSpeechRole = "transcribe" | "synthesize";

export type PluginSpeechHandleInput = {
  protocol: string;
  role: PluginSpeechRole;
  modelId: string;
  voice?: string;
  format?: string;
  extra?: Record<string, string>;
  text?: string;
  language?: string;
  audio?: { mimeType: string; data: string };
};

export type PluginSpeechHandleResult =
  | { kind: "text"; text: string }
  | { kind: "audio"; mimeType: string; data: string }
  | {
      kind: "http";
      call: {
        url: string;
        method?: "GET" | "POST";
        headers?: Record<string, string>;
        body?: unknown;
        parse: "bytes" | "json-text" | "json-path" | "openai-transcription" | "openai-chat-audio";
        jsonPath?: string;
      };
    };

export type PluginSpeechAdapter = {
  protocol: string;
  label: string;
  roles: PluginSpeechRole[];
  handle: (input: PluginSpeechHandleInput) => Promise<PluginSpeechHandleResult> | PluginSpeechHandleResult;
};

export type PluginTool = {
  name: string;
  description: string;
  risk?: "low" | "medium" | "high";
  /**
   * Action names that may run in Plan or Goal mode. Omitted or empty
   * means the tool is hidden from the model in those modes (ADR 0211).
   * Only meaningful when the schema has an `action` enum and every
   * entry is a value of that enum; the host enforces the restriction
   * even if a plugin mis-declares, so misuse is caught at execute time.
   */
  planSafeActions?: readonly string[];
  schema?: unknown;
  execute: (args: unknown, ctx?: PluginToolExecContext) => Promise<unknown> | unknown;
};

export type PluginToolExecContext = {
  sessionId?: string;
  turnId?: string;
  /** Durable session operating mode. Host-core is authoritative (ADR 0211). */
  mode?: "agent" | "plan" | "goal";
  /** Executor model for this session, `providerId/modelId`. Configuration, not transcript. */
  modelKey?: string;
  thinkingLevel?: string;
  signal?: AbortSignal;
  log: (msg: string) => void;
};

export type PluginModelInfo = {
  key: string;
  providerId: string;
  providerName: string;
  modelId: string;
  label: string;
  /**
   * What the model is for. A chat model answers turns; an embedding model only
   * produces vectors through `pi.embeddings.embed` and cannot be passed to
   * `pi.agent.complete`.
   */
  kind: "chat" | "embedding";
  /** User-configured display alias; the key remains the model identity. */
  alias?: string;
  /** Whether the user enabled this binding for AI-driven delegation. */
  availableForSubagents?: boolean;
  /** The host's default launch model, when it is present in this ready catalog. */
  isDefault?: boolean;
  supportsReasoning: boolean;
  thinkingLevels: string[];
};

/**
 * Which models `pi.models.list` reports. Absent lists conversation models, the
 * API's historical answer, so a plugin written before vector models existed
 * keeps seeing exactly what it saw then.
 */
export type PluginModelsListInput = {
  kind?: "chat" | "embedding" | "all";
};

export type PluginEmbeddingsInput = {
  /** `${providerId}/${modelId}` of a ready model whose `kind` is `embedding`. */
  modelKey: string;
  /** 1 to 64 texts, each at most 8 KiB, 256 KiB in total. */
  texts: string[];
  /** Optional dimensionality, passed through to endpoints that support it. */
  dimensions?: number;
};

export type PluginEmbeddingsResult = {
  /** One vector per input text, in the same order. */
  vectors: number[][];
  modelKey: string;
  /** Length of every returned vector. */
  dims: number;
  usage?: { inputTokens?: number };
};

export type PluginLlmMessage = {
  role: "user" | "assistant" | "tool" | "system";
  content: string;
  toolName?: string;
};

export type PluginLlmContext = {
  sessionId: string;
  modelKey: string | null;
  thinkingLevel?: string;
  messages: PluginLlmMessage[];
  truncated: boolean;
};

export type PluginCompleteInput = {
  modelKey: string;
  thinkingLevel?: string;
  system?: string;
  messages?: Array<{ role: "user" | "assistant"; content: string }>;
  includeSessionContext?: boolean;
  /** Optional positive integer output cap, at most 65,536 tokens; model limits still apply. */
  maxOutputTokens?: number;
};

export type PluginCompleteResult = {
  text: string;
  modelKey: string;
  thinkingLevel?: string;
  usage?: {
    inputTokens: number;
    outputTokens: number;
    totalTokens: number;
  };
};

export type PluginServiceContext = {
  /** Appends a line to the plugin's host log. */
  log: (msg: string) => void;
};

export type PluginService = {
  /** Must match a `contributes.services[].id` entry. */
  id: string;
  start: (ctx: PluginServiceContext) => Promise<void> | void;
  stop?: () => Promise<void> | void;
};

export type PluginBusMessage = {
  topic: string;
  /** Plugin id of the publisher. */
  from: string;
  payload?: unknown;
  /** ISO timestamp assigned by the host. */
  at: string;
};

export type PluginNotificationPermission =
  | "granted"
  | "denied"
  | "unknown"
  | "unsupported";

export type PluginNativeNotificationInput = {
  title: string;
  body?: string;
};

export type PluginNativeNotificationResult = {
  shown: boolean;
  permission: PluginNotificationPermission;
};

export type ClipboardHistoryEntry =
  | {
      type: "text";
      text: string;
      capturedAt: string;
    }
  | {
      type: "image";
      format: "png" | "jpeg" | "webp";
      data: Uint8Array;
      width: number;
      height: number;
      capturedAt: string;
    };

/** One entry returned by `fs.list`, relative to the rule's root. */
export type PluginFsEntry = {
  name: string;
  /** Root-relative path, usable directly with `fs.readText` / `fs.list`. */
  path: string;
  isDirectory: boolean;
  /** Files only. */
  size?: number;
  /** Files only; milliseconds since the Unix epoch. */
  mtimeMs?: number;
};

export type PluginFsStat = {
  size: number;
  mtimeMs: number;
};

export type PluginFsRange = {
  bytes: Uint8Array;
  totalSize: number;
};

export type PluginDesktopOperation = {
  id: string;
  description: string;
  risk: "read" | "write" | "dangerous";
};

export type PluginDesktopInvokeInput = {
  operation: string;
  args?: unknown[];
  confirm?: boolean;
};
/** One capturable audio endpoint (`audio.capture.background`). */
export type PluginAudioInputDevice = {
  /** Opaque host id; `""` names the system default input. */
  deviceId: string;
  label: string;
  /** The entry the host picks when `deviceId` is omitted. */
  isDefault: boolean;
};

/** A capture the host is holding for this plugin. */
export type PluginAudioCaptureState = {
  active: boolean;
  streamId?: string;
  deviceId?: string;
  label?: string;
  sampleRate?: number;
  channels?: number;
  startedAtMs?: number;
  /** Frames the host dropped because the plugin did not drain its queue in time. */
  droppedFrames: number;
};

/** One PCM frame delivered through `pi.audio.onInputFrame`. */
export type PluginAudioInputFrame = {
  streamId: string;
  /** Monotonic per stream; a gap means dropped frames, not reordered ones. */
  sequence: number;
  timestampMs: number;
  sampleRate: number;
  channels: number;
  format: "pcm16";
  /** Little-endian signed 16-bit samples, interleaved when `channels` is 2. */
  data: Uint8Array;
};

export type PluginAudioOpenInputOptions = {
  /** From `pi.audio.getInputDevices`; omitted means the system default. */
  deviceId?: string;
  sampleRate?: number;
  channels?: number;
  echoCancellation?: boolean;
  noiseSuppression?: boolean;
  autoGainControl?: boolean;
};

/** An open capture (`pi.audio.openInput`). */
export type PluginAudioInputSession = {
  streamId: string;
  sampleRate: number;
  channels: number;
  deviceId?: string;
  label?: string;
};

export type PluginAudioOpenOutputOptions = {
  sampleRate: number;
  channels?: number;
  format?: "pcm16";
};

/** An open playback queue (`pi.audio.openOutput`). */
export type PluginAudioOutputSession = {
  streamId: string;
  sampleRate: number;
  channels: number;
  format: "pcm16";
};

/** Input for `pi.net.websocket.connect` (`net.websocket`). */
export type PluginWebSocketConnectInput = {
  /** Absolute `ws://` / `wss://` URL; its host must be in `manifest.net.domains`. */
  url: string;
  headers?: Record<string, string>;
  protocols?: string[];
  timeoutMs?: number;
  /**
   * One declared credential slot (`contributes.credentials`) to send in the
   * handshake (`credentials.use`). Same rules as `fetch`: the slot scope and
   * `manifest.net.domains` both have to admit the host, and a socket that used
   * a credential reports the close code but never the peer's own reason text.
   */
  credentialRef?: string;
};

export type PluginWebSocketOpenEvent = { socketId: string; protocol: string };

export type PluginWebSocketMessageEvent = {
  socketId: string;
  /** Text frames arrive as `string`; binary frames arrive as bytes. */
  data: string | Uint8Array;
};

export type PluginWebSocketCloseEvent = {
  socketId: string;
  code: number;
  reason: string;
  /** False when the connection failed rather than closed cleanly. */
  wasClean: boolean;
};

export type PluginWebSocketErrorEvent = {
  socketId: string;
  code: string;
  message: string;
};

/** Classified preview returned by `fs.readPreview`. */
export type PluginFsPreview = {
  kind: "text" | "image" | "binary" | "tooLarge";
  /** UTF-8 file content when kind is `"text"`. */
  content?: string;
  /** Base64 data URL when kind is `"image"`. */
  dataUrl?: string;
  size: number;
};

/**
 * The appearance the host is currently showing. Mirrors `PluginAppearance` in
 * the desktop's plugin panel chrome; keep the two shapes identical.
 */
export type PluginAppearance = {
  /** Raw preference: "light" | "dark" | "system" | "plugin:<pluginId>:<themeId>". */
  theme: string;
  /** Resolved palette: "light" | "dark", or "system" when unresolved. */
  base: "light" | "dark" | "system";
  /** Active app language tag (e.g. "en", "zh-CN"). */
  locale: string;
  /** The active contributed theme, when the preference selects one. */
  pluginTheme: { id: string; base: "light" | "dark"; css: string } | null;
};

/** Built-in theme preference, or a registered `plugin:<pluginId>:<themeId>` id. */
export type AppThemePreferenceId = "system" | "light" | "dark" | `plugin:${string}`;

/** Runtime theme payload for `pi.themes.upsert`. Sanitized with the load-time rules. */
export type PluginThemeUpsertInput = {
  /** Local theme id (same rules as `contributes.themes[].id`). */
  id: string;
  label: string;
  base: "light" | "dark";
  css: string;
};

/** Lightweight theme row returned by `pi.themes.list`. */
export type PluginThemeSummary = {
  /** Full namespaced id: `plugin:<pluginId>:<themeId>`. */
  id: string;
  themeId: string;
  label: string;
  base: "light" | "dark";
};

/**
 * One redacted row of `pi.tasks.list` / `pi.tasks.get`. The host projects it
 * from the task ledger: no prompt, no transcript, no progress and no report, so
 * a plugin can render a workbench without ever holding the conversation the
 * task runs.
 *
 * Three fields beyond the stage are the card's, not the conversation's: the
 * questions the task waits on, a blocker's code, and — at the review stage —
 * one line about what was delivered. Each is bounded host-side and carries none
 * of the employee's own prose about what it tried.
 */
export type PluginTaskSummary = {
  taskId: string;
  title: string;
  /** Host stage vocabulary (`queued`, `working`, `person/answer`, …). */
  stage: string;
  /** When the stage last moved. A stage that never moved reads as creation. */
  stageChangedAt: number;
  origin: "steward" | "direct";
  /** The plugin that created the task, or null for one a person started. */
  pluginId: string | null;
  /** The task's own conversation. */
  sessionId: string;
  /** The employee the task was created for. */
  employeeId: string;
  projectId: number | null;
  createdAt: number;
  archivedAt: number | null;
  /**
   * The questions the task is blocked on right now, newest last: at most 8
   * entries, 500 characters and 4 options each. Only a question is here — a
   * permission request names a tool, which is the conversation's business.
   */
  waiting: PluginTaskWaiting[];
  /**
   * Why the task is stuck, as a code: `stopped`, `delivery`, `error`, or
   * `blocked` when the employee reported the trouble in its own words. `null`
   * when the task is not blocked.
   */
  blocker: { reason: string } | null;
  /**
   * What the employee delivered, at the review stage only: one summary of at
   * most 1,200 characters. `null` before the work reached `person/accept`.
   */
  result: { summary: string } | null;
};

/** One open question on a task: what was asked, and the answers offered. */
export type PluginTaskWaiting = {
  question: string;
  options: string[];
};

/**
 * One employee in `pi.tasks.roster`: who the person hired and how loaded that
 * employee is. The host projects it from the employee row, so the fields are
 * the employee surface's own — an employee is not a task.
 */
export type PluginTaskEmployee = {
  /** The id `pi.tasks.create` takes as `employeeId`. */
  employeeId: string;
  name: string;
  /** What the employee was hired to do, when its profile says. */
  duty?: string;
  projectId: number | null;
  /** The employee's own mode, resolved: `inherit` is already answered. */
  permissionMode: PluginTaskPermissionMode;
  /** A turn is running, or queued work is still in flight. */
  busy: boolean;
  /** Unarchived tasks this employee holds. */
  openTasks: number;
  /** Tasks waiting on the person (`person/answer`, `blocked`, `failed`, …). */
  waitingOnYou: number;
};

/** `pi.tasks.roster` answer: every employee the host holds, capped host-side. */
export type PluginTaskRoster = {
  employees: PluginTaskEmployee[];
};

/** `pi.tasks.list` input: the redacted ledger, paged. */
export type PluginTaskListInput = {
  /** Rows to return; the host clamps it to 1–200. Defaults to 50. */
  limit?: number;
  /** `nextCursor` from a previous page, or omitted for the first one. */
  cursor?: string;
};

export type PluginTaskListResult = {
  tasks: PluginTaskSummary[];
  nextCursor: string | null;
};

export type PluginTaskCreateInput = {
  /**
   * The employee the task is for. Required: a plugin starts work for an
   * employee the person hired, and an id that is not one of them is
   * `NOT_FOUND`.
   */
  employeeId: string;
  title: string;
  prompt: string;
  projectId?: number;
  /**
   * Ceiling for the new task's own session. The host runs it at
   * `min(maxPermission, manifest.tasks.manage.maxPermission, the employee's own
   * mode)`, so this argument can only narrow what the person already allowed.
   * Omitting it means `accept-edits`. `auto` is always refused with
   * `PERMISSION_DENIED`: per-action approval is unavailable for plugin-created
   * tasks, so no manifest declaration can remove the person's approval step.
   */
  maxPermission?: PluginTaskPermissionMode;
};

/** What a create answers: the ids of the task, and nothing of its content. */
export type PluginTaskCreateResult = {
  taskId: string;
  sessionId: string;
};

/** `pi.tasks.get` and `pi.tasks.stop` name one task the caller created. */
export type PluginTaskRef = {
  taskId: string;
};

/** `pi.tasks.get` answer: the same redacted row `list` returns. */
export type PluginTaskGetResult = {
  task: PluginTaskSummary;
};

export type PluginTaskSendInput = {
  taskId: string;
  prompt: string;
};

/**
 * `tasks:changed` host event: a task moved stage.
 *
 * Two kinds of recipient, and only two. The plugin that created the task hears
 * about it whatever else it holds — that is the surface `tasks.manage` always
 * had. A loaded plugin holding `tasks.read` hears about **every** task's stage,
 * because that is what the task list it may already read is for; the event adds
 * timeliness, not content. Nothing about the conversation travels: the payload
 * is the id, the stage and when that stage began.
 *
 * The recipients are resolved from the host's task ledger, not from what this
 * process remembers of its own run, so a plugin keeps receiving stage changes
 * for tasks created before the app restarted. An unloaded plugin has no
 * recipient, and a frame for a process that no longer exists is dropped.
 */
export type PluginTaskChangedEvent = {
  taskId: string;
  stage: string;
  /** When this stage began, so a card can order its own refreshes. */
  stageChangedAt: number;
};
/**
 * `pi.ui.openSession` input: the conversation to jump to.
 *
 * The host checks it against the task ledger, so the id has to be a task's own
 * session — any task, whoever started it. A session no task owns is
 * `NOT_FOUND`; a plugin without `tasks.read` is `PERMISSION_DENIED`.
 */
export type PluginUiOpenSessionInput = {
  sessionId: string;
};

/**
 * `pi.ui.openView` input: the view to open, by the local id from
 * `contributes.views[].id` or by the namespaced `<pluginId>/<id>` form.
 *
 * A `sidebar` view opens as its full page; a `panel` view opens as a work-panel
 * tab, which needs an active local conversation. An id this plugin does not
 * declare is `INVALID_ARGUMENT`.
 */
export type PluginUiOpenViewInput = {
  viewId: string;
};

export type PluginHostApi = {
  app: {
    getVersion: () => Promise<string>;
    /** Active app language. Plugin-owned UI localizes from this (ADR 0280). */
    getLocale: () => Promise<string>;
    getAppearance: () => Promise<PluginAppearance>;
    /**
     * Apply the host's app theme preference (`ui.theme`). Accepts a built-in
     * preference or a currently registered plugin theme id.
     */
    setTheme: (themeId: AppThemePreferenceId) => Promise<void>;
  };
  /** Runtime theme registry for the calling plugin only (`ui.theme`). */
  themes: {
    upsert: (input: PluginThemeUpsertInput) => Promise<void>;
    remove: (themeId: string) => Promise<void>;
    list: () => Promise<PluginThemeSummary[]>;
    setVariables: (themeId: string, values: Record<string, number | string>) => Promise<void>;
  };
  plugin: {
    getId: () => string;
    getManifest: () => PluginManifest;
    getSettings: () => Promise<Record<string, unknown>>;
    setSettings: (partial: Record<string, unknown>) => Promise<void>;
    getDataPath: () => Promise<string>;
  };
  commands: {
    register: (command: PluginCommand) => Promise<void>;
    unregister: (id: string) => Promise<void>;
  };
  speech: {
    registerAdapter: (adapter: PluginSpeechAdapter) => Promise<void>;
    unregisterAdapter: (protocol: string) => Promise<void>;
  };
  /** Write a durable notification owned by this plugin (`notify.center`). */
  notify: {
    center: (input: {
      kind?: "alert" | "digest";
      title: string;
      body?: string;
      link?: { view: string; command?: never } | { command: string; view?: never };
      dedupeKey?: string;
    }) => Promise<{ id: string }>;
  };
  ui: {
    openPanel: (opts?: { title?: string }) => Promise<void>;
    closePanel: () => Promise<void>;
    showToast: (message: string, level?: "info" | "warn" | "error") => Promise<void>;
    notify: (input: { title: string; body?: string }) => Promise<void>;
    getNotificationPermission: () => Promise<PluginNotificationPermission>;
    requestNotificationPermission: () => Promise<PluginNotificationPermission>;
    showNativeNotification: (
      input: PluginNativeNotificationInput,
    ) => Promise<PluginNativeNotificationResult>;
    /**
     * Jump to a task's conversation, the way the sidebar would (`tasks.read`).
     *
     * Panel, view and widget pages only: the call stands for a click the person
     * made in the plugin's own page.
     */
    openSession: (input: PluginUiOpenSessionInput) => Promise<void>;
    /**
     * Open one of this plugin's own `contributes.views` (`ui.view`), in the
     * placement it declared.
     *
     * Panel, view and widget pages only, like `openSession`.
     */
    openView: (input: PluginUiOpenViewInput) => Promise<void>;
  };
  project: {
    create: (input: { path: string }) => Promise<PluginProjectRecord>;
  };
  /**
   * The host's task surface (`tasks.read` / `tasks.manage`).
   *
   * `roster` and `list` are read-only over the person's own employees and
   * tasks. `create`, `get`, `send` and `stop` cover only the tasks this plugin
   * created: another plugin's task or a person's task is `NOT_FOUND`, not
   * `PERMISSION_DENIED`, so no call can be used to enumerate what the caller
   * may not touch.
   */
  tasks: {
    /** Every employee the host holds; the answer is capped host-side. */
    roster: () => Promise<PluginTaskRoster>;
    list: (input?: PluginTaskListInput) => Promise<PluginTaskListResult>;
    create: (input: PluginTaskCreateInput) => Promise<PluginTaskCreateResult>;
    get: (input: PluginTaskRef) => Promise<PluginTaskGetResult>;
    send: (input: PluginTaskSendInput) => Promise<void>;
    stop: (input: PluginTaskRef) => Promise<void>;
    /**
     * End one of this plugin's own tasks.
     *
     * Allowed at `failed`, at the review stage `person/accept` and on a task the
     * person stopped; anything still running is `INVALID_STATE`. A reviewed task
     * is accepted on the way out, exactly as the person's own accept does. The
     * archive runs the same path the person's button does, so a workspace that
     * still holds unpushed work refuses it (`WORKSPACE_HAS_UNSAVED_WORK`).
     */
    archive: (input: PluginTaskRef) => Promise<void>;
  };
  /** Host-rendered interaction surface for a declared OAuth provider. */
  providers: {
    oauth: {
      prompt: (loginId: string, input: PluginProviderOAuthPrompt) => Promise<string>;
      notify: (loginId: string, event: PluginProviderOAuthEvent) => Promise<void>;
    };
  };
  workspace: {
    get: () => Promise<{ path: string; name: string } | null>;
  };
  /** Host-owned webhook receivers; the authentication token is never returned. */
  inbound: {
    getReceivers: () => Promise<Array<{ id: string; url: string; enabled: boolean }>>;
  };
  /** Reviewed host operations shared with the local MCP control plane. */
  desktop: {
    listOperations: () => Promise<PluginDesktopOperation[]>;
    invoke: (input: PluginDesktopInvokeInput) => Promise<unknown>;
  };
  /**
   * Background microphone capture and streaming playback
   * (`audio.capture.background`, `audio.playback.background`). The host owns
   * the device: plugins exchange PCM frames and never see a device handle.
   */
  audio: {
    getInputDevices: () => Promise<PluginAudioInputDevice[]>;
    openInput: (options?: PluginAudioOpenInputOptions) => Promise<PluginAudioInputSession>;
    closeInput: (streamId: string) => Promise<void>;
    /** Which plugin currently holds an input, if any. */
    getCaptureState: () => Promise<PluginAudioCaptureState>;
    /** Frames arrive at capture pace; a handler that falls behind drops frames. */
    onInputFrame: (handler: (frame: PluginAudioInputFrame) => void) => void;
    offInputFrame: (handler: (frame: PluginAudioInputFrame) => void) => void;
    openOutput: (options: PluginAudioOpenOutputOptions) => Promise<PluginAudioOutputSession>;
    /** Queues PCM16 for playback; rejects when the queue is full. */
    writeOutput: (input: { streamId: string; data: Uint8Array }) => Promise<void>;
    /** Drops queued but unplayed audio — the barge-in primitive. */
    stopOutput: (streamId: string) => Promise<void>;
    closeOutput: (streamId: string) => Promise<void>;
  };
  /** System-wide accelerators, registered and released by the host (`keyboard.globalShortcut`). */
  keyboard: {
    registerGlobalShortcut: (input: {
      id: string;
      accelerator: string;
      command: string;
    }) => Promise<PluginGlobalShortcut>;
    unregisterGlobalShortcut: (id: string) => Promise<void>;
    listGlobalShortcuts: () => Promise<PluginGlobalShortcut[]>;
  };
  /**
   * Paths are relative to the rule's root: the workspace by default, or the
   * directory `requestDirectory` obtained for rules declaring
   * `root: "userSelected"`.
   */
  fs: {
    readText: (pathFromRoot: string) => Promise<string>;
    /** Read the size and modification time of one file without loading it. */
    stat: (pathFromRoot: string, grantId?: string) => Promise<PluginFsStat>;
    /** Read a bounded byte range; `grantId` is only for a dropped-file grant. */
    readRange: (
      pathFromRoot: string,
      byteOffset: number,
      length: number,
      grantId?: string,
    ) => Promise<PluginFsRange>;
    /**
     * Bounded classified preview of one existing readable file. Images return
     * a data URL; text is capped; binary and oversized files are reported
     * without dumping their bytes.
     */
    readPreview: (pathFromRoot: string) => Promise<PluginFsPreview>;
    /** Open an existing readable file with the operating system's default app. */
    openDefault: (pathFromRoot: string) => Promise<void>;
    /** Reveal an existing readable file in the operating system's file manager. */
    reveal: (pathFromRoot: string) => Promise<void>;
    writeText: (pathFromRoot: string, content: string) => Promise<void>;
    glob: (pattern: string) => Promise<string[]>;
    /**
     * One directory's entries, sorted by name. Lets a plugin walk a tree lazily
     * instead of pulling a whole-repo `glob` and reassembling it. Directories
     * are always listed so the tree stays navigable; files are filtered by the
     * declared read scope, and heavy or protected directories are skipped.
     */
    list: (pathFromRoot: string) => Promise<PluginFsEntry[]>;
    remove: (pathFromRoot: string) => Promise<void>;
    /**
     * Ask the user to point at a directory, which becomes the root for this
     * run's `userSelected` rules. Nothing is remembered across restarts —
     * the grant lives exactly as long as the process.
     */
    requestDirectory: () => Promise<{ path: string; name: string } | null>;
    /**
     * Ask the user where to save one file and write it there.
     *
     * The native "save as" dialog is the authorisation: the plugin suggests a
     * name, the user picks the destination, and cancelling answers `null` and
     * writes nothing. One file per call, at most 50 MiB; the suggested name is
     * reduced to a single path segment, and the app's own data directory and a
     * few system locations are refused (on Windows: `%SystemRoot%`,
     * `C:\Windows`, `C:\Program Files*`, `C:\ProgramData`). Needs the
     * `fs.write` permission. Reachable from a panel too, and one dialog at a
     * time per plugin: a call while another is open answers `SAVE_AS_BUSY`.
     */
    saveAs: (input: {
      suggestedName: string;
      data: Uint8Array;
      mimeType?: string;
    }) => Promise<{ path: string; name: string } | null>;
  };
  agent: {
    registerTool: (tool: PluginTool) => Promise<void>;
    unregisterTool: (name: string) => Promise<void>;
    complete: (input: PluginCompleteInput) => Promise<PluginCompleteResult>;
  };
  models: {
    /**
     * Ready models of every configured provider.
     *
     * Without an argument this lists conversation models only, which is what
     * the API always did. `{ kind: "embedding" }` lists the vector models and
     * `{ kind: "all" }` lists both.
     */
    list: (input?: PluginModelsListInput) => Promise<PluginModelInfo[]>;
  };
  embeddings: {
    /**
     * Generate embeddings with one of the user's own models.
     *
     * Requires the `embeddings.run` permission: the text leaves the machine and
     * spends the user's quota, so the plugin never sees the provider
     * credential — the host makes the call.
     */
    embed: (input: PluginEmbeddingsInput) => Promise<PluginEmbeddingsResult>;
  };
  session: {
    getLlmContext: () => Promise<PluginLlmContext>;
    getAutoTitleContext: (input: { sessionId: string; includeMaterial?: boolean; summaryFingerprint?: string }) => Promise<PluginAutoTitleContext | null>;
    setAutoTitle: (input: {
      sessionId: string;
      expectedTitle: string;
      title: string;
      summaryFingerprint?: string;
    }) => Promise<{ updated: boolean }>;
    list: (input?: {
      limit?: number;
      cursor?: string;
      source?: string;
      updatedAfter?: string;
    }) => Promise<PluginSessionListResult>;
    get: (input: { sessionId: string }) => Promise<PluginSessionGetResult>;
    listMessages: (input: {
      sessionId: string;
      limit?: number;
      cursor?: string;
      order?: "asc" | "desc";
      contentLimit?: number;
    }) => Promise<PluginSessionMessageListResult>;
    import: (input: PluginSessionImportInput) => Promise<PluginSessionImportResult>;
    importBatch: (input: PluginSessionBatchImportInput) => Promise<PluginSessionBatchImportResult>;
    rename: (input: { sessionId: string; title: string }) => Promise<{ updated: boolean }>;
    delete: (input: {
      sessionId: string;
      mode?: "trash" | "purge";
    }) => Promise<{ deleted: boolean }>;
    /**
     * Refresh one idle session's provider prompt cache without joining the
     * conversation (`session.keepWarm`, ADR 0339). Costs real money; requires
     * the `session.keepWarm` permission, which the user grants at install.
     *
     * The host decides whether a request may be sent: a session that is busy,
     * whose model or prompt prefix changed since its last real request, whose
     * cache is already too old, or whose context is too small answers
     * `{ status: "skipped", reason }` and spends nothing. The request never
     * appends anything to the conversation, so the usage in a `warmed` answer is
     * the only record of what it cost.
     */
    keepWarm: (input: { sessionId: string }) => Promise<KeepWarmResult>;
  };
  /**
   * Read-only completed-turn facts served by the host (`usage.read`). Flat
   * counters and identifiers only — no message body, no write path, and no
   * dashboard shape: streaks, heatmaps, and rankings stay the plugin's own
   * computation on top of these rows.
   */
  usage: {
    listTurns: (input?: {
      /** Inclusive window start in epoch ms. Default: `toMs` minus 30 days. */
      fromMs?: number;
      /** Inclusive window end in epoch ms. Default: now. Window span ≤ 365 days. */
      toMs?: number;
      /** Limit rows to one durable project id. */
      projectId?: number | null;
      /** Limit rows to one session id. */
      sessionId?: string;
      /** Opaque page cursor from the previous `nextCursor`. */
      cursor?: string;
      /** 1..=500 rows per page; default 200. */
      limit?: number;
    }) => Promise<PluginUsageTurnPage>;
  };
  /**
   * Read-only active learned-memory notes (`memory.read`). The host returns a
   * bounded projection and never includes detailed source metadata or a write path.
   */
  memory: {
    list: (input: PluginMemoryListInput) => Promise<PluginMemoryListResult>;
  };
  /**
   * Read-only conversation archive (`conversation.read`). The host returns a
   * redacted projection: no thinking, no tool results, no attachments. The
   * user's archive switch must be on; `changes` says so with `enabled: false`.
   */
  conversations: {
    /** Sessions changed since `cursor`, newest first. */
    changes: (input?: PluginConversationChangesInput) => Promise<PluginConversationChangesResult>;
    /** The stored summary of one session, or `null` when it has none yet. */
    summary: (input: {
      sessionId: string;
    }) => Promise<PluginConversationSummaryResult | null>;
    /** One turn-ordered page of a session's redacted transcript. */
    transcript: (
      input: PluginConversationTranscriptInput,
    ) => Promise<PluginConversationTranscriptResult>;
  };
  services: {
    /**
     * Register a resident service declared in `contributes.services`. Local
     * bookkeeping only — the host decides when `start` runs.
     */
    register: (service: PluginService) => void;
    /** Drops the registration, stopping the service first if it is running. */
    unregister: (id: string) => Promise<void>;
  };
  bus: {
    publish: (topic: string, payload?: unknown) => Promise<void>;
    /** Resolves to an unsubscribe function. */
    subscribe: (
      topic: string,
      handler: (message: PluginBusMessage) => void,
    ) => Promise<() => Promise<void>>;
  };
  clipboard: {
    readText: () => Promise<string>;
    writeText: (text: string) => Promise<void>;
    getHistory: () => Promise<ClipboardHistoryEntry[]>;
  };
  shell: {
    openExternal: (url: string) => Promise<void>;
  };
  browser: {
    /** Reveal the Browser view for the calling session and wait until it is ready. */
    reveal: () => Promise<void>;
    /**
     * Show one existing local file in the work panel's Browser view, for the
     * session the user is looking at. Unlike `navigate`, this needs neither the
     * panel to be open nor a session of the caller's own: the renderer picks the
     * session it is showing and opens the tab. The file must be absolute and
     * inside the project, a session scratch directory, or this plugin's data
     * directory; anything else is refused with `INVALID_ARGUMENT`.
     */
    openInPanel: (input: { path: string }) => Promise<{ path: string }>;
    navigate: (input: { url?: string; path?: string }) => Promise<unknown>;
    action: (input: { action: "back" | "forward" | "reload" | "stop" }) => Promise<void>;
    setBounds: (hole: { x: number; y: number; width: number; height: number }) => Promise<unknown>;
    setVisible: (visible: boolean | { visible: boolean }) => Promise<void>;
    getState: () => Promise<unknown>;
    openExternal: () => Promise<void>;
    snapshot: () => Promise<{ tree: string; url: string; title: string }>;
    screenshot: (input?: { fullPage?: boolean }) => Promise<{
      mimeType: string;
      data: string;
      path?: string;
    }>;
    click: (input: { uid: string }) => Promise<void>;
    fill: (input: { uid: string; text: string }) => Promise<void>;
    evaluate: (input: { expression: string }) => Promise<unknown>;
    console: (input?: { limit?: number }) => Promise<{ messages: unknown[] }>;
    cdp: (input: { method: string; params?: unknown }) => Promise<unknown>;
  };
  net: {
    /** Query before using redirect on hosts that may predate this API. */
    getCapabilities: () => Promise<{ fetchRedirectModes: ("follow" | "error" | "manual")[] }>;
    fetch: (input: PluginNetFetchInput) => Promise<PluginNetFetchResult>;
    /**
     * Real-time bidirectional sockets (`net.websocket`). A connect is confined
     * to `manifest.net.domains` exactly like `fetch`, and the host closes every
     * socket the plugin still holds when it unloads.
     */
    websocket: {
      connect: (input: PluginWebSocketConnectInput) => Promise<{ socketId: string }>;
      send: (input: { socketId: string; data: string | Uint8Array }) => Promise<void>;
      close: (input: { socketId: string; code?: number; reason?: string }) => Promise<void>;
    };
    /** Host-owned TCP, confined to literal manifest.net.tcp endpoints. An IMAP
     * credentialRef authenticates over implicit TLS before the connection opens. */
    tcp: {
      connect: (input: {
        endpoint: { host: string; port: number };
        timeoutMs?: number;
        credentialRef?: string;
      }) => Promise<{ connectionId: string; authenticated?: true }>;
      send: (input: { connectionId: string; data: string | Uint8Array }) => Promise<void>;
      close: (input: { connectionId: string }) => Promise<void>;
    };
  };
  /**
   * One message out through a mail account the user configured (`mail.send`).
   * The host owns the whole session — endpoint, login, TLS, DATA and the
   * delivery result — so no password, socket or server reply reaches this
   * process. Bounded by the host: recipient count, message size and messages
   * per hour, and the account has to be one the user filled in.
   */
  mail: {
    send: (input: PluginMailSendInput) => Promise<PluginMailSendResult>;
  };
  /**
   * Declared credential slots (`credentials.use`). `list` answers status answer
   * only — whether the user filled a slot, plus the non-secret fields of a
   * multi-instance slot — because the host injects the value into the egress
   * path a `credentialRef` names. No call returns a secret, and the list carries
   * declared slots only, never the host's own credentials.
   *
   * `requestAdd` and `requestRemove` ask the *host* to collect or drop an
   * instance: the host shows its own form, the user fills it, and the value
   * never passes through this process. Both answer `cancelled` when the user
   * declines or closes the dialog.
   */
  credentials: {
    list: () => Promise<PluginCredentialSlotStatus[]>;
    /**
     * Ask the host to add one instance to a slot that declares `multiple`.
     * Refused with `CREDENTIAL_LIMIT` at `multiple.max`, with
     * `CREDENTIAL_DIALOG_BUSY` while this plugin already has a dialog open, and
     * with `CREDENTIAL_DIALOG_UNAVAILABLE` while the app window is not in front.
     */
    requestAdd: (slotId: string) => Promise<{ instanceId: string } | { cancelled: true }>;
    /** Ask the host to remove one instance, after the user confirms. */
    requestRemove: (
      slotId: string,
      instanceId: string,
    ) => Promise<{ removed: true } | { cancelled: true }>;
  };
  events: {
    on: (event: string, handler: (...args: unknown[]) => void) => void;
    off: (event: string, handler: (...args: unknown[]) => void) => void;
  };
};

export type PluginModule = {
  onLoad?: () => Promise<void> | void;
  /**
   * Read-only interruption report, asked immediately before a user-initiated
   * teardown (disable, uninstall, reload, install-over, update, quit).
   *
   * Return a sentence in the app language when work the user would notice is
   * still running, or `null`/`undefined` when nothing would be lost. It must be
   * side-effect free: the user may decline the teardown and expect the plugin to
   * be exactly as it was (spec 07-plugins/05 §3.0).
   */
  onActiveWork?: () => Promise<string | null | undefined> | string | null | undefined;
  onUnload?: () => Promise<void> | void;
  /** Performs OAuth login or refresh for one `contributes.providers` entry. */
  onProviderOAuth?: (
    request: PluginProviderOAuthRequest,
    context: PluginProviderOAuthContext,
  ) => Promise<PluginProviderOAuthCredential> | PluginProviderOAuthCredential;
  /** Optional fixed-channel operations for an isolated plugin panel. */
  onPanelInvoke?: (channel: string, payload: unknown) => Promise<unknown> | unknown;
  /**
   * Answers the renderer entry's `plugin.call` for a method listed in
   * `manifest.rendererCallMethods`. `args` defaults to `{}`; the answer must
   * be JSON. Throw an `Error` with a `code` to hand that code to the caller.
   */
  onRendererCall?: (method: string, args: unknown) => Promise<unknown> | unknown;
  /** Handle one explicitly invoked Composer text action. */
  onComposerTransform?: (
    input: PluginComposerTransformInput,
  ) => Promise<string> | string;
};

/** Upper bound on ExtensionAPI modules one plugin may contribute. */
export const MAX_AGENT_EXTENSIONS_PER_PLUGIN = 8;
/** Upper bound on system-wide accelerators one plugin may declare. */
export const MAX_GLOBAL_SHORTCUTS_PER_PLUGIN = 8;

export const PLUGIN_PERMISSIONS = [
  "ui.panel",
  "ui.view",
  "ui.microphone",
  "ui.theme",
  "ui.settings",
  "ui.window.appearance",
  "clipboard.read",
  "clipboard.write",
  "notify",
  "fs.read",
  "fs.write",
  "fs.delete",
  "agent.tool.register",
  "agent.prompt.inject",
  "agent.complete",
  "composer.transform",
  "agent.extension",
  // Renderer slots (`docs/plugin-plan/ui/`): the entry module loads into the
  // host renderer's own document, so the surface it can touch is the
  // renderer itself. One umbrella permission, like `agent.extension`.
  "renderer.extension",
  "provider.register",
  "provider.oauth",
  "desktop.control",
  "models.list",
  "project.create",
  "session.read",
  "session.import",
  "session.read.own",
  "session.update.own",
  "session.delete.own",
  "session.autoTitle",
  "session.titleContext",
  // Paid, host-sent request that refreshes one session's provider prompt cache
  // without adding anything to the conversation (ADR 0339). Install-time
  // consent only: the user has to see what it spends before it can spend it.
  "session.keepWarm",
  // Read-only usage facts (pi.usage.listTurns):
  // completed-turn counters and session titles, never message bodies.
  "usage.read",
  // Active learned-memory notes only; no suggestion review or write access.
  "memory.read",
  // Redacted conversation archive for the user's own synced knowledge base;
  // read-only, and only while the user's archive switch is on.
  "conversation.read",
  // Paid, host-sent vectors from the user's own embedding model: the text
  // leaves the machine and spends their quota, so install-time consent covers
  // it and the credential never reaches the plugin.
  "embeddings.run",
  // Install-time escape hatch from the net.domains allowlist (issue #1201):
  // user-typed endpoints, e.g. a self-hosted server, that no manifest written
  // ahead of time can name. Enforced by net-policy's grant-aware checks.
  "net.fetch",
  "net.anyHost",
  "shell.openExternal",
  "mcp.server.local",
  "mcp.server.remote",
  "background.service",
  "bus.publish",
  "bus.subscribe",
  "browser.cdp",
  // Background device access. `ui.microphone` stays panel-scoped: these two are
  // what a service may use with no page open.
  "audio.capture.background",
  "audio.playback.background",
  "speech.adapter.register",
  "keyboard.globalShortcut",
  "net.websocket",
  // Host capabilities (design: 插件宿主能力六项, phase 2B). Each name is a
  // switch; the matching manifest field says how far, and the host owns the
  // secret, the socket, the port and the timer rather than the plugin.
  //
  // Credential slots the host fills in on the plugin's behalf; the secret
  // never reaches the plugin process.
  "credentials.use",
  // Host-owned raw TCP to the literal endpoints in `manifest.net.tcp`.
  "net.tcp",
  // A host-owned webhook receiver. The host owns the listener and the token.
  "inbound.webhook",
  // Writing a mail draft into the host's draft list. Drafting does not send;
  // `mail.send` is the separate grant for that.
  "mail.draft",
  // Sending one message through a mail account the user configured: the host
  // dials, logs in and delivers, and the plugin sees only the outcome. The
  // server is the one the manifest declares or the one the account stores, never
  // one the plugin names for an account that has its own.
  "mail.send",
  // Entries in the notification center, apart from the toast/native `notify`.
  "notify.center",
  // Plugin-owned timers (`contributes.schedules`), independent of scheduled
  // tasks: this calls a plugin function and spends no model tokens.
  "scheduler",
  // Read-only task roster and ledger facts.
  "tasks.read",
  // Creating and driving the plugin's own tasks, bounded by
  // `manifest.tasks.manage.maxPermission`.
  "tasks.manage",
] as const;

export type PluginPermission = (typeof PLUGIN_PERMISSIONS)[number];

/**
 * How much a grant hands over. Used to order and label the permission list the
 * user answers at install time.
 */
export type PluginPermissionRisk = "low" | "medium" | "high";

/**
 * The risk tier of every permission, mirroring the risk column of
 * `docs/spec/07-plugins/13-plugin-permissions-matrix.md`.
 *
 * The `satisfies` clause is the point: a permission added to
 * `PLUGIN_PERMISSIONS` without a tier is a compile error, so a new capability
 * cannot reach the install sheet unlabelled and default to looking harmless.
 */
export const PLUGIN_PERMISSION_RISK = {
  // High — reads the user's own content, spends their quota, runs code outside
  // the plugin's own box, or holds even more authority than the tier above.
  "agent.tool.register": "high",
  "agent.prompt.inject": "high",
  "agent.complete": "high",
  "agent.extension": "high",
  // Its code runs in the app's own document, so the grant is the boundary.
  "renderer.extension": "high",
  "provider.register": "high",
  // The isolated plugin callback can reach its own encrypted credential.
  "provider.oauth": "high",
  "desktop.control": "high",
  "project.create": "high",
  "session.read": "high",
  "session.import": "high",
  "session.delete.own": "high",
  "session.autoTitle": "high",
  "session.titleContext": "high",
  // Paid, host-sent, and invisible in the conversation.
  "session.keepWarm": "high",
  "memory.read": "high",
  "conversation.read": "high",
  "embeddings.run": "high",
  // Writing and deleting are dangerous on their own, without the read tier's
  // excuse that a read only leaks where egress allows.
  "fs.write": "high",
  "fs.delete": "high",
  "net.fetch": "high",
  "net.anyHost": "high",
  "net.websocket": "high",
  "mcp.server.local": "high",
  "mcp.server.remote": "high",
  "browser.cdp": "high",
  "audio.capture.background": "high",
  "speech.adapter.register": "high",
  // Host capabilities: the host holds the secret, the socket, the public path
  // and the task on the plugin's behalf, so the grant is the whole boundary.
  "credentials.use": "high",
  "net.tcp": "high",
  "inbound.webhook": "high",
  "tasks.manage": "high",
  // Sending spends the account's reputation and leaves the machine: a message
  // that reaches a stranger cannot be recalled.
  "mail.send": "high",

  // Medium — reads or writes something the user owns, but inside a bound the
  // host enforces, with no path to arbitrary code or arbitrary egress.
  // Reading is a tier below writing because what makes a read dangerous is
  // where the data can go, and outbound requests are declared separately.
  "fs.read": "medium",
  "models.list": "medium",
  "clipboard.read": "medium",
  "clipboard.write": "medium",
  "shell.openExternal": "medium",
  "background.service": "medium",
  "session.read.own": "medium",
  "session.update.own": "medium",
  "composer.transform": "medium",
  "usage.read": "medium",
  "audio.playback.background": "medium",
  "keyboard.globalShortcut": "medium",
  "bus.publish": "medium",
  "bus.subscribe": "medium",
  "ui.microphone": "medium",
  // Drafting never sends anything, and the notification center and the timers
  // are host-owned queues the user can see and stop.
  "mail.draft": "medium",
  "notify.center": "medium",
  "scheduler": "medium",
  "tasks.read": "medium",

  // Low — display surfaces the host renders and can withdraw.
  "ui.panel": "low",
  "ui.view": "low",
  "ui.theme": "low",
  "ui.settings": "low",
  "ui.window.appearance": "low",
  "notify": "low",
} satisfies Record<PluginPermission, PluginPermissionRisk>;

/**
 * An unrecognised permission counts as high risk: a capability the host does
 * not classify must never read as safer than one it does.
 */
export function pluginPermissionRisk(permission: string): PluginPermissionRisk {
  if (!Object.hasOwn(PLUGIN_PERMISSION_RISK, permission)) return "high";
  return (PLUGIN_PERMISSION_RISK as Record<string, PluginPermissionRisk>)[permission];
}

export function validateManifest(raw: unknown): {
  ok: boolean;
  manifest?: PluginManifest;
  error?: string;
} {
  if (!raw || typeof raw !== "object") {
    return { ok: false, error: "manifest must be an object" };
  }
  const m = raw as Partial<PluginManifest>;
  if (typeof m.id !== "string" || !m.id) {
    return { ok: false, error: "manifest.id is required" };
  }
  if (typeof m.name !== "string" || !m.name) {
    return { ok: false, error: "manifest.name is required" };
  }
  if (typeof m.version !== "string" || !m.version) {
    return { ok: false, error: "manifest.version is required" };
  }
  if (typeof m.main !== "string" || !m.main) {
    return { ok: false, error: "manifest.main is required" };
  }
  const mainError = relativePathError(m.main, "manifest.main");
  if (mainError) return { ok: false, error: mainError };
  const rendererError = manifestRendererError(m);
  if (rendererError) return { ok: false, error: rendererError };
  if (typeof m.schemaVersion !== "number") {
    return { ok: false, error: "manifest.schemaVersion is required" };
  }
  if (m.enabledByDefault !== undefined && typeof m.enabledByDefault !== "boolean") {
    return { ok: false, error: "manifest.enabledByDefault must be a boolean" };
  }
  const authorError = manifestAuthorError(m.author);
  if (authorError) return { ok: false, error: authorError };
  for (const field of ["homepage", "repository"] as const) {
    const value = (m as Record<string, unknown>)[field];
    if (value !== undefined && (typeof value !== "string" || !value.trim())) {
      return { ok: false, error: `manifest.${field} must be a non-empty string` };
    }
  }
  const i18nError = manifestI18nError((m as Record<string, unknown>).i18n);
  if (i18nError) return { ok: false, error: i18nError };
  const ui = m.ui as
    | {
        title?: unknown;
        panel?: unknown;
        shape?: unknown;
        alwaysOnTop?: unknown;
        resizable?: unknown;
      }
    | null
    | undefined;
  if (ui !== undefined) {
    if (!ui || typeof ui !== "object" || Array.isArray(ui)) {
      return { ok: false, error: "manifest.ui must be an object" };
    }
    const titleError = localizedStringError(ui.title, "manifest.ui.title");
    if (titleError) return { ok: false, error: titleError };
    if (ui.panel !== undefined) {
      if (typeof ui.panel !== "string" || !ui.panel.trim()) {
        return { ok: false, error: "manifest.ui.panel must be a non-empty string" };
      }
      const panelError = relativePathError(ui.panel, "manifest.ui.panel");
      if (panelError) return { ok: false, error: panelError };
    }
    if (ui.shape !== undefined && ui.shape !== "panel" && ui.shape !== "widget") {
      return { ok: false, error: "manifest.ui.shape must be \"panel\" or \"widget\"" };
    }
    for (const key of ["alwaysOnTop", "resizable"] as const) {
      const value = ui[key];
      if (value !== undefined && typeof value !== "boolean") {
        return { ok: false, error: `manifest.ui.${key} must be a boolean` };
      }
    }
  }
  const contributesError = validateContributions(m.contributes);
  if (
    !contributesError &&
    (m.contributes?.agentExtensions?.length ?? 0) > 0 &&
    !(m.permissions ?? []).includes("agent.extension")
  ) {
    return { ok: false, error: "contributes.agentExtensions requires the agent.extension permission" };
  }
  if (
    !contributesError &&
    (m.contributes?.providers?.length ?? 0) > 0 &&
    !(m.permissions ?? []).includes("provider.register")
  ) {
    return { ok: false, error: "contributes.providers requires the provider.register permission" };
  }
  if (
    !contributesError &&
    (m.contributes?.providers ?? []).some((provider) => provider?.authKind === "oauth") &&
    !(m.permissions ?? []).includes("provider.oauth")
  ) {
    return { ok: false, error: "OAuth providers require the provider.oauth permission" };
  }
  if (
    !contributesError &&
    m.contributes?.windowAppearance !== undefined &&
    !(m.permissions ?? []).includes("ui.window.appearance")
  ) {
    return {
      ok: false,
      error: "contributes.windowAppearance requires the ui.window.appearance permission",
    };
  }
  if (
    !contributesError &&
    (m.contributes?.globalShortcuts?.length ?? 0) > 0 &&
    !(m.permissions ?? []).includes("keyboard.globalShortcut")
  ) {
    return {
      ok: false,
      error: "contributes.globalShortcuts requires the keyboard.globalShortcut permission",
    };
  }
  if (
    !contributesError &&
    (m.contributes?.composerTransforms?.length ?? 0) > 0 &&
    !(m.permissions ?? []).includes("composer.transform")
  ) {
    return {
      ok: false,
      error: "contributes.composerTransforms requires the composer.transform permission",
    };
  }
  if (
    !contributesError &&
    (m.contributes?.credentials?.length ?? 0) > 0 &&
    !(m.permissions ?? []).includes("credentials.use")
  ) {
    return {
      ok: false,
      error: "contributes.credentials requires the credentials.use permission",
    };
  }
  if (
    !contributesError &&
    (m.contributes?.webhooks?.length ?? 0) > 0 &&
    !(m.permissions ?? []).includes("inbound.webhook")
  ) {
    return {
      ok: false,
      error: "contributes.webhooks requires the inbound.webhook permission",
    };
  }
  if (
    !contributesError &&
    (m.contributes?.schedules?.length ?? 0) > 0 &&
    !(m.permissions ?? []).includes("scheduler")
  ) {
    return {
      ok: false,
      error: "contributes.schedules requires the scheduler permission",
    };
  }
  if (contributesError) {
    return { ok: false, error: contributesError };
  }
  const net = m.net as { domains?: unknown; tcp?: unknown } | null | undefined;
  if (net !== undefined) {
    if (!net || typeof net !== "object" || Array.isArray(net)) {
      return { ok: false, error: "manifest.net must be an object" };
    }
    const domains = parseNetDomains(net.domains);
    if (!domains.ok) {
      return { ok: false, error: `manifest.${domains.error}` };
    }
    // The permission is the switch; the endpoint list is the range, exactly
    // like `net.domains`. A list nobody may use fails rather than being
    // silently ignored.
    const tcp = parseNetTcpEndpoints(net.tcp);
    if (!tcp.ok) {
      return { ok: false, error: `manifest.${tcp.error}` };
    }
    if ((tcp.endpoints?.length ?? 0) > 0 && !(m.permissions ?? []).includes("net.tcp")) {
      return { ok: false, error: "manifest.net.tcp requires the net.tcp permission" };
    }
  }
  const tasksError = validateTasksContribution((m as { tasks?: unknown }).tasks);
  if (tasksError) {
    return { ok: false, error: tasksError };
  }
  if (
    (m as { tasks?: PluginTasksContrib }).tasks?.manage?.maxPermission !== undefined &&
    !(m.permissions ?? []).includes("tasks.manage")
  ) {
    return {
      ok: false,
      error: "manifest.tasks.manage requires the tasks.manage permission",
    };
  }
  const fs = parseFsPolicy((m as { fs?: unknown }).fs);
  if (!fs.ok) {
    return { ok: false, error: `manifest.${fs.error}` };
  }
  // A scope nobody can use is an authoring slip worth catching at install
  // rather than at the first silently-refused call.
  const granted = new Set(resolveFsAccess(m).permissions);
  for (const mode of PLUGIN_FS_MODES) {
    if (fs.policy?.[mode] && !granted.has(`fs.${mode}`)) {
      return {
        ok: false,
        error: `manifest.fs.${mode} needs the fs.${mode} permission`,
      };
    }
  }
  // Upstream PI-Desktop manifests declare `engines.piDesktop`; normalize it
  // into `minihAgent` (unless already declared) so downstream consumers only
  // ever read one field. An explicit `minihAgent` wins over `piDesktop`.
  const rawEngines = (m as Record<string, unknown>).engines;
  if (rawEngines !== undefined) {
    if (!rawEngines || typeof rawEngines !== "object" || Array.isArray(rawEngines)) {
      return { ok: false, error: "manifest.engines must be an object" };
    }
    const engines = rawEngines as Record<string, unknown>;
    for (const key of ["minihAgent", "piDesktop"] as const) {
      const value = engines[key];
      if (value !== undefined && (typeof value !== "string" || !value.trim())) {
        return {
          ok: false,
          error: `manifest.engines.${key} must be a non-empty string`,
        };
      }
    }
    if (engines.minihAgent === undefined && engines.piDesktop !== undefined) {
      engines.minihAgent = engines.piDesktop as string;
    }
  }
  return { ok: true, manifest: m as PluginManifest };
}

/**
 * Structural checks for the contribution shapes the host activates. Paths are
 * only checked for shape here; existence is verified by the host.
 */
export function validateContributions(
  contributes: PluginManifest["contributes"],
): string | undefined {
  if (contributes === undefined) return undefined;
  if (typeof contributes !== "object" || contributes === null || Array.isArray(contributes)) {
    return "manifest.contributes must be an object";
  }

  const settings = contributes.settings ?? [];
  const settingKeys = new Set<string>();
  const commands = contributes.commands ?? [];
  if (!Array.isArray(commands)) return "contributes.commands must be an array";
  const commandIds = new Set<string>();
  for (const command of commands) {
    if (!command || typeof command !== "object") {
      return "contributes.commands entries must be objects";
    }
    if (typeof command.id !== "string" || !command.id.trim()) {
      return "contributes.commands entries need an id";
    }
    if (typeof command.title !== "string" || !command.title.trim()) {
      return `command "${command.id}" requires a title`;
    }
    if (commandIds.has(command.id)) return `duplicate command id "${command.id}"`;
    commandIds.add(command.id);
  }
  const shortcuts = contributes.globalShortcuts ?? [];
  if (!Array.isArray(shortcuts)) return "contributes.globalShortcuts must be an array";
  if (shortcuts.length > MAX_GLOBAL_SHORTCUTS_PER_PLUGIN) {
    return `contributes.globalShortcuts is limited to ${MAX_GLOBAL_SHORTCUTS_PER_PLUGIN} entries`;
  }
  const shortcutIds = new Set<string>();
  for (const shortcut of shortcuts) {
    if (!shortcut || typeof shortcut !== "object") {
      return "contributes.globalShortcuts entries must be objects";
    }
    if (
      typeof shortcut.id !== "string" ||
      !/^[a-zA-Z][a-zA-Z0-9._-]{0,63}$/.test(shortcut.id)
    ) {
      return "contributes.globalShortcuts entries need an id matching [a-zA-Z][a-zA-Z0-9._-]{0,63}";
    }
    if (shortcutIds.has(shortcut.id)) {
      return `duplicate global shortcut id "${shortcut.id}"`;
    }
    shortcutIds.add(shortcut.id);
    if (typeof shortcut.command !== "string" || !shortcut.command.trim()) {
      return `global shortcut "${shortcut.id}" requires a command`;
    }
    // A shortcut may only reach its own plugin's commands, so the command has
    // to exist here rather than be resolved later against the whole registry.
    if (!commandIds.has(shortcut.command)) {
      return `global shortcut "${shortcut.id}" references an undeclared command`;
    }
    if (shortcut.default !== undefined && !isValidShortcutShape(shortcut.default)) {
      return `global shortcut "${shortcut.id}" has an invalid default`;
    }
  }
  const composerTransforms = contributes.composerTransforms ?? [];
  if (!Array.isArray(composerTransforms)) {
    return "contributes.composerTransforms must be an array";
  }
  const transformIds = new Set<string>();
  for (const transform of composerTransforms) {
    if (!transform || typeof transform !== "object" || Array.isArray(transform)) {
      return "contributes.composerTransforms entries must be objects";
    }
    if (
      typeof transform.id !== "string" ||
      !/^[a-zA-Z][a-zA-Z0-9_-]{0,63}$/.test(transform.id)
    ) {
      return "composer transform id is missing or invalid";
    }
    if (transformIds.has(transform.id)) {
      return `duplicate composer transform id "${transform.id}"`;
    }
    transformIds.add(transform.id);
    if (transform.title === undefined) {
      return `composer transform "${transform.id}" requires a title`;
    }
    const titleError = localizedStringError(
      transform.title,
      `composer transform "${transform.id}" title`,
    );
    if (titleError) return titleError;
    if (typeof transform.title === "string" && !transform.title.trim()) {
      return `composer transform "${transform.id}" title must not be empty`;
    }
    const undoTitleError = localizedStringError(
      transform.undoTitle,
      `composer transform "${transform.id}" undoTitle`,
    );
    if (undoTitleError) return undoTitleError;
    if (typeof transform.undoTitle === "string" && !transform.undoTitle.trim()) {
      return `composer transform "${transform.id}" undoTitle must not be empty`;
    }
  }
  for (const setting of settings) {
    if (!setting || typeof setting !== "object") {
      return "contributes.settings entries must be objects";
    }
    if (
      typeof setting.key !== "string" ||
      !/^[a-zA-Z][a-zA-Z0-9._-]{0,63}$/.test(setting.key)
    ) {
      return "contributes.settings key must match [a-zA-Z][a-zA-Z0-9._-]{0,63}";
    }
    if (settingKeys.has(setting.key)) {
      return `duplicate setting key "${setting.key}"`;
    }
    settingKeys.add(setting.key);
    if (setting.title === undefined) {
      return `setting "${setting.key}" requires a title`;
    }
    const settingTitleError = localizedStringError(
      setting.title,
      `setting "${setting.key}" title`,
    );
    if (settingTitleError) return settingTitleError;
    if (typeof setting.title === "string" && !setting.title.trim()) {
      return `setting "${setting.key}" requires a title`;
    }
    const settingDescriptionError = localizedStringError(
      setting.description,
      `setting "${setting.key}" description`,
    );
    if (settingDescriptionError) return settingDescriptionError;
    if (
      setting.type !== "string" &&
      setting.type !== "number" &&
      setting.type !== "boolean" &&
      setting.type !== "select" &&
      setting.type !== "model" &&
      setting.type !== "json" &&
      setting.type !== "shortcut"
    ) {
      return `setting "${setting.key}" has an unsupported type`;
    }
    if (setting.secret === true) {
      return `setting "${setting.key}" cannot be secret in this release`;
    }
    if (setting.type === "shortcut") {
      if (setting.scope !== undefined && setting.scope !== "plugin") {
        return `setting "${setting.key}" only supports the plugin shortcut scope`;
      }
      if (typeof setting.command !== "string" || !setting.command.trim()) {
        return `shortcut setting "${setting.key}" requires a command`;
      }
      if (!commandIds.has(setting.command)) {
        return `shortcut setting "${setting.key}" references an undeclared command`;
      }
      if (setting.default !== undefined && !isValidShortcutShape(setting.default)) {
        return `shortcut setting "${setting.key}" has an invalid default`;
      }
    }
    if (setting.type === "model") {
      // The options come from the live ready-model list the host reads at
      // render time, so an author-declared `enum` would be a second source of
      // truth that goes stale the moment a provider is added or removed.
      if (setting.enum !== undefined) {
        return `model setting "${setting.key}" cannot declare enum options`;
      }
      if (setting.default !== undefined && typeof setting.default !== "string") {
        return `model setting "${setting.key}" default must be a model key string`;
      }
    }
    if (setting.type === "select") {
      if (!Array.isArray(setting.enum) || setting.enum.length === 0) {
        return `select setting "${setting.key}" requires enum options`;
      }
      for (const option of setting.enum) {
        if (
          !option ||
          typeof option !== "object" ||
          !isValidSettingOptionLabel(option.label) ||
          !["string", "number", "boolean"].includes(typeof option.value)
        ) {
          return `select setting "${setting.key}" has an invalid enum option`;
        }
      }
    }
  }

  for (const entry of contributes.skills ?? []) {
    const path = typeof entry === "string" ? entry : entry?.path;
    if (typeof path !== "string" || !path.trim()) {
      return "contributes.skills entries need a path";
    }
    const pathError = relativePathError(path, "contributes.skills path");
    if (pathError) return pathError;
  }

  const agentExtensions = contributes.agentExtensions ?? [];
  if (!Array.isArray(agentExtensions)) return "contributes.agentExtensions must be an array";
  if (agentExtensions.length > MAX_AGENT_EXTENSIONS_PER_PLUGIN) {
    return `contributes.agentExtensions allows at most ${MAX_AGENT_EXTENSIONS_PER_PLUGIN} entries`;
  }
  for (const entry of agentExtensions) {
    if (typeof entry !== "string" || !entry.trim()) {
      return "contributes.agentExtensions entries must be paths";
    }
    const pathError = relativePathError(entry, "contributes.agentExtensions path");
    if (pathError) return pathError;
    if (!/\.(ts|mts|js|mjs)$/.test(entry)) {
      return "contributes.agentExtensions entries must be .ts or .js files";
    }
  }

  const declaredProviders = contributes.providers ?? [];
  if (!Array.isArray(declaredProviders)) return "contributes.providers must be an array";
  const providerIds = new Set<string>();
  for (const provider of declaredProviders) {
    if (!provider || typeof provider !== "object" || Array.isArray(provider)) {
      return "contributes.providers entries must be objects";
    }
    if (typeof provider.id !== "string" || !/^[a-zA-Z][a-zA-Z0-9_-]{0,63}$/.test(provider.id)) {
      return "provider declaration id is missing or invalid";
    }
    if (providerIds.has(provider.id)) {
      return `duplicate provider declaration id "${provider.id}"`;
    }
    providerIds.add(provider.id);
    if (typeof provider.name !== "string" || !provider.name.trim()) {
      return `provider "${provider.id}" requires a name`;
    }
    const categoryError = localizedStringError(
      provider.category,
      `provider "${provider.id}" category`,
    );
    if (categoryError) return categoryError;
    if (typeof provider.category === "string") {
      if (!provider.category.trim()) {
        return `provider "${provider.id}" category must not be empty`;
      }
      if (provider.category.length > 128) {
        return `provider "${provider.id}" category must be at most 128 characters`;
      }
    } else if (provider.category) {
      for (const locale of ["en", "zh-CN"] as const) {
        if (provider.category[locale].length > 128) {
          return `provider "${provider.id}" category.${locale} must be at most 128 characters`;
        }
      }
    }
    const descriptionError = localizedStringError(
      provider.description,
      `provider "${provider.id}" description`,
    );
    if (descriptionError) return descriptionError;
    if (typeof provider.description === "string") {
      if (!provider.description.trim()) {
        return `provider "${provider.id}" description must not be empty`;
      }
      if (provider.description.length > 280) {
        return `provider "${provider.id}" description must be at most 280 characters`;
      }
    } else if (provider.description) {
      for (const locale of ["en", "zh-CN"] as const) {
        if (provider.description[locale].length > 280) {
          return `provider "${provider.id}" description.${locale} must be at most 280 characters`;
        }
      }
    }
    if (
      provider.vendorKey !== undefined &&
      (typeof provider.vendorKey !== "string" || !provider.vendorKey.trim())
    ) {
      return `provider "${provider.id}" vendorKey must be a non-empty string`;
    }
    if (provider.baseUrl !== undefined) {
      if (typeof provider.baseUrl !== "string") {
        return `provider "${provider.id}" baseUrl must be a string`;
      }
      // The runtime reaches this endpoint, so only an absolute http(s) URL
      // may be declared.
      if (!(provider.baseUrl.startsWith("http://") || provider.baseUrl.startsWith("https://"))) {
        return `provider "${provider.id}" baseUrl must be an http(s) URL`;
      }
    }
    if (provider.apiStyle !== undefined) {
      if (typeof provider.apiStyle !== "string") {
        return `provider "${provider.id}" apiStyle must be a string`;
      }
      if (!(PLUGIN_PROVIDER_API_STYLES as readonly string[]).includes(provider.apiStyle)) {
        return `provider "${provider.id}" has unsupported apiStyle ${provider.apiStyle}`;
      }
    }
    if (provider.authKind !== undefined) {
      if (typeof provider.authKind !== "string") {
        return `provider "${provider.id}" authKind must be a string`;
      }
      if (!(PLUGIN_PROVIDER_AUTH_KINDS as readonly string[]).includes(provider.authKind)) {
        return `provider "${provider.id}" has unsupported authKind ${provider.authKind}`;
      }
    }
    const oauth = (provider as { oauth?: unknown }).oauth;
    if (oauth !== undefined) {
      if (provider.authKind !== "oauth") {
        return `provider "${provider.id}" oauth metadata requires authKind "oauth"`;
      }
      if (!oauth || typeof oauth !== "object" || Array.isArray(oauth)) {
        return `provider "${provider.id}" oauth must be an object`;
      }
      const oauthMetadata = oauth as { loginLabel?: unknown; isSubscription?: unknown };
      const unsupportedOAuthField = Object.keys(oauthMetadata).find(
        (key) => key !== "loginLabel" && key !== "isSubscription",
      );
      if (unsupportedOAuthField) {
        return `provider "${provider.id}" oauth has unsupported field ${unsupportedOAuthField}`;
      }
      if (
        oauthMetadata.loginLabel !== undefined &&
        (typeof oauthMetadata.loginLabel !== "string" ||
          !oauthMetadata.loginLabel.trim() ||
          oauthMetadata.loginLabel.length > 128)
      ) {
        return `provider "${provider.id}" oauth.loginLabel must be a non-empty string of at most 128 characters`;
      }
      if (
        oauthMetadata.isSubscription !== undefined &&
        typeof oauthMetadata.isSubscription !== "boolean"
      ) {
        return `provider "${provider.id}" oauth.isSubscription must be a boolean`;
      }
    }
    if (provider.authKind === "oauth" && !provider.baseUrl) {
      return `provider "${provider.id}" requires baseUrl for OAuth`;
    }
    if (!Array.isArray(provider.models)) {
      return `provider "${provider.id}" requires models`;
    }
    if (provider.models.length > MAX_PLUGIN_PROVIDER_MODELS) {
      return `provider "${provider.id}" declares at most ${MAX_PLUGIN_PROVIDER_MODELS} models`;
    }
    if (
      provider.models.length === 0 &&
      ((provider.authKind ?? "api_key") !== "api_key" || !provider.baseUrl)
    ) {
      return `provider "${provider.id}" may omit models only for an API-key provider with a baseUrl`;
    }
    const modelIds = new Set<string>();
    for (const model of provider.models) {
      if (!model || typeof model !== "object" || Array.isArray(model)) {
        return `provider "${provider.id}" model entries must be objects`;
      }
      const modelId = typeof model.id === "string" ? model.id.trim() : "";
      if (!modelId || modelId.length > 256) {
        return `provider "${provider.id}" has a model without a valid id`;
      }
      if (modelIds.has(modelId)) {
        return `provider "${provider.id}" declares model ${modelId} twice`;
      }
      modelIds.add(modelId);
      if (model.name !== undefined && (typeof model.name !== "string" || !model.name.trim())) {
        return `provider "${provider.id}" model ${modelId} name must be a non-empty string`;
      }
      for (const field of ["contextWindow", "maxTokens"] as const) {
        const value = model[field];
        if (value !== undefined && (!Number.isInteger(value) || value <= 0)) {
          return `provider "${provider.id}" model ${modelId} ${field} must be a positive integer`;
        }
      }
      if (model.supportsImages !== undefined && typeof model.supportsImages !== "boolean") {
        return `provider "${provider.id}" model ${modelId} supportsImages must be a boolean`;
      }
      if (
        model.thinkingLevels !== undefined &&
        (!Array.isArray(model.thinkingLevels) || model.thinkingLevels.some((level) => typeof level !== "string"))
      ) {
        return `provider "${provider.id}" model ${modelId} thinkingLevels must be an array of strings`;
      }
      if (model.defaultThinkingLevel !== undefined && typeof model.defaultThinkingLevel !== "string") {
        return `provider "${provider.id}" model ${modelId} defaultThinkingLevel must be a string`;
      }
    }
  }

  const themeIds = new Set<string>();
  for (const theme of contributes.themes ?? []) {
    if (!theme || typeof theme !== "object") return "contributes.themes entries must be objects";
    if (typeof theme.id !== "string" || !/^[a-zA-Z][a-zA-Z0-9_-]{0,63}$/.test(theme.id)) {
      return "contributes.themes id must match [a-zA-Z][a-zA-Z0-9_-]{0,63}";
    }
    if (themeIds.has(theme.id)) return `duplicate theme id "${theme.id}"`;
    themeIds.add(theme.id);
    if (typeof theme.path !== "string" || !theme.path.endsWith(".css")) {
      return `theme "${theme.id}" path must be a .css file`;
    }
    const pathError = relativePathError(theme.path, `theme "${theme.id}" path`);
    if (pathError) return pathError;
    if (theme.base !== undefined && theme.base !== "light" && theme.base !== "dark") {
      return `theme "${theme.id}" base must be "light" or "dark"`;
    }
    if (theme.assets !== undefined) {
      if (!Array.isArray(theme.assets)) {
        return `theme "${theme.id}" assets must be an array`;
      }
      const assetPaths = new Set<string>();
      for (const asset of theme.assets) {
        if (typeof asset !== "string" || !isThemeAssetPath(asset)) {
          return `theme "${theme.id}" asset must be a package-relative or absolute ${THEME_ASSET_EXTENSIONS.join(
            "/",
          )} path`;
        }
        // `bg.png` and `./bg.png` are one asset, so compare the normalized form.
        const normalized = normalizeThemeAssetPath(asset);
        if (assetPaths.has(normalized)) {
          return `theme "${theme.id}" declares "${asset}" twice`;
        }
        assetPaths.add(normalized);
      }
    }
    if (theme.variables !== undefined) {
      if (!Array.isArray(theme.variables)) return `theme "${theme.id}" variables must be an array`;
      const variables = new Set<string>();
      for (const variable of theme.variables) {
        if (!validatePluginThemeVariableDeclaration(variable)) {
          return `theme "${theme.id}" has an invalid variable declaration`;
        }
        if (variables.has(variable.name)) return `theme "${theme.id}" declares variable "${variable.name}" twice`;
        variables.add(variable.name);
      }
    }
  }

  const scenicThemes = contributes.scenicThemes;
  if (scenicThemes !== undefined) {
    if (!scenicThemes || typeof scenicThemes !== "object" || Array.isArray(scenicThemes)) return "contributes.scenicThemes must be an object";
    if (typeof scenicThemes.id !== "string" || !/^[a-zA-Z][a-zA-Z0-9_-]{0,63}$/.test(scenicThemes.id)) return "contributes.scenicThemes id must match [a-zA-Z][a-zA-Z0-9_-]{0,63}";
    const localized = (value: unknown) => Boolean(value && typeof value === "object" && typeof (value as PluginLocalizedString).en === "string" && typeof (value as PluginLocalizedString)["zh-CN"] === "string");
    if (!localized(scenicThemes.label)) return "contributes.scenicThemes requires a localized label";
    if (!localized(scenicThemes.description)) return "contributes.scenicThemes requires a localized description";
    if (scenicThemes.keywords !== undefined && (!Array.isArray(scenicThemes.keywords) || !scenicThemes.keywords.every(localized))) return "contributes.scenicThemes keywords must be localized";
    if (scenicThemes.icon !== "palette") return "contributes.scenicThemes has an unsupported icon";
    if (!Array.isArray(scenicThemes.themes) || scenicThemes.themes.length < 1 || scenicThemes.themes.length > 12) return "contributes.scenicThemes themes must contain 1 to 12 cards";
    const themeIds = new Set<string>();
    for (const card of scenicThemes.themes) {
      if (!card || typeof card !== "object") return "contributes.scenicThemes theme cards must be objects";
      if (typeof card.themeId !== "string" || !/^[a-zA-Z][a-zA-Z0-9_-]{0,63}$/.test(card.themeId)) return "contributes.scenicThemes card themeId must be valid";
      if (themeIds.has(card.themeId)) return `contributes.scenicThemes duplicates themeId "${card.themeId}"`;
      themeIds.add(card.themeId);
      if (!localized(card.label)) return "contributes.scenicThemes card requires a localized label";
      if (!localized(card.description)) return "contributes.scenicThemes card requires a localized description";
      if (typeof card.previewAsset !== "string" || !isThemeAssetPath(card.previewAsset)) return "contributes.scenicThemes card previewAsset must be an image path";
    }
  }

  const windowAppearance = contributes.windowAppearance;
  if (windowAppearance !== undefined) {
    if (
      typeof windowAppearance !== "object" ||
      windowAppearance === null ||
      Array.isArray(windowAppearance)
    ) {
      return "contributes.windowAppearance must be an object";
    }
    const backgroundColor = windowAppearance.backgroundColor;
    const cornerRadius = windowAppearance.cornerRadius;
    if (
      cornerRadius !== undefined &&
      (typeof cornerRadius !== "number" || !Number.isInteger(cornerRadius) ||
        cornerRadius < 0 || cornerRadius > MAX_WINDOW_CORNER_RADIUS)
    ) {
      return `contributes.windowAppearance.cornerRadius must be an integer from 0 to ${MAX_WINDOW_CORNER_RADIUS}`;
    }
    if (backgroundColor !== undefined) {
      if (
        typeof backgroundColor !== "object" ||
        backgroundColor === null ||
        Array.isArray(backgroundColor)
      ) {
        return "contributes.windowAppearance.backgroundColor must be an object";
      }
      for (const key of ["light", "dark"] as const) {
        const value = backgroundColor[key];
        if (value === undefined) continue;
        if (typeof value !== "string" || !WINDOW_BACKGROUND_COLOR_PATTERN.test(value)) {
          return `contributes.windowAppearance.backgroundColor.${key} must be #rrggbb or #rrggbbaa`;
        }
      }
    }
  }

  const viewIds = new Set<string>();
  for (const view of contributes.views ?? []) {
    if (!view || typeof view !== "object") return "contributes.views entries must be objects";
    if (typeof view.id !== "string" || !/^[a-zA-Z][a-zA-Z0-9_-]{0,63}$/.test(view.id)) {
      return "contributes.views id must match [a-zA-Z][a-zA-Z0-9_-]{0,63}";
    }
    if (viewIds.has(view.id)) return `duplicate view id "${view.id}"`;
    viewIds.add(view.id);
    if (view.title === undefined) return `view "${view.id}" requires a title`;
    const titleError = localizedStringError(view.title, `view "${view.id}" title`);
    if (titleError) return titleError;
    if (typeof view.title === "string" && !view.title.trim()) {
      return `view "${view.id}" requires a title`;
    }
    if (typeof view.entry !== "string" || !view.entry.trim()) {
      return `view "${view.id}" requires an entry`;
    }
    const entryError = relativePathError(view.entry, `view "${view.id}" entry`);
    if (entryError) return entryError;
    if (view.order !== undefined && !Number.isFinite(view.order)) {
      return `view "${view.id}" order must be a number`;
    }
    if (view.placement !== undefined && !PLUGIN_VIEW_PLACEMENTS.includes(view.placement)) {
      return `view "${view.id}" placement must be "panel" or "sidebar"`;
    }
    // `icon` is intentionally unchecked: an unknown token degrades to a letter
    // tile, so rejecting one would break a plugin over a cosmetic detail.
  }

  const sessionSourceIds = new Set<string>();
  for (const source of contributes.sessionSources ?? []) {
    if (!source || typeof source !== "object") {
      return "contributes.sessionSources entries must be objects";
    }
    if (
      typeof source.id !== "string" ||
      !/^[a-zA-Z][a-zA-Z0-9._-]{0,63}$/.test(source.id)
    ) {
      return "session source id must match [a-zA-Z][a-zA-Z0-9._-]{0,63}";
    }
    if (sessionSourceIds.has(source.id)) {
      return `duplicate session source id "${source.id}"`;
    }
    sessionSourceIds.add(source.id);
    const labelError = localizedStringError(source.label, `session source "${source.id}" label`);
    if (labelError) return labelError;
    if (typeof source.label === "string" && !source.label.trim()) {
      return `session source "${source.id}" label must not be empty`;
    }
  }

  const serverIds = new Set<string>();
  for (const server of contributes.mcpServers ?? []) {
    const result = validateMcpServer(server);
    if (!result.ok) return result.error;
    if (serverIds.has(result.server.id)) return `duplicate mcp server id "${result.server.id}"`;
    serverIds.add(result.server.id);
  }

  const serviceIds = new Set<string>();
  for (const service of contributes.services ?? []) {
    if (!service || typeof service !== "object") {
      return "contributes.services entries must be objects";
    }
    if (typeof service.id !== "string" || !/^[a-zA-Z][a-zA-Z0-9_-]{0,63}$/.test(service.id)) {
      return "contributes.services id must match [a-zA-Z][a-zA-Z0-9_-]{0,63}";
    }
    if (serviceIds.has(service.id)) return `duplicate service id "${service.id}"`;
    serviceIds.add(service.id);
  }

  const bus = contributes.bus;
  if (bus !== undefined) {
    if (typeof bus !== "object" || bus === null || Array.isArray(bus)) {
      return "contributes.bus must be an object";
    }
    for (const topic of bus.publish ?? []) {
      if (typeof topic !== "string" || !isValidBusTopic(topic)) {
        return `contributes.bus.publish topic "${String(topic)}" is not a valid topic`;
      }
    }
    for (const pattern of bus.subscribe ?? []) {
      if (typeof pattern !== "string" || !isValidBusTopicPattern(pattern)) {
        return `contributes.bus.subscribe pattern "${String(pattern)}" is not valid`;
      }
    }
  }

  // Host capabilities (design: 插件宿主能力六项, phase 2B). Shapes only; the
  // permission each block depends on is checked by `validateManifest`.
  const capabilityError =
    validateCredentialContributions(contributes.credentials) ??
    validateWebhookContributions(contributes.webhooks) ??
    validateScheduleContributions(contributes.schedules);
  if (capabilityError) return capabilityError;

  return undefined;
}

function isValidSettingOptionLabel(label: unknown): boolean {
  if (localizedStringError(label, "setting enum option label")) return false;
  return typeof label === "string" ? Boolean(label.trim()) : typeof label === "object";
}

function isValidShortcutShape(value: unknown): boolean {
  if (typeof value !== "string") return false;
  const parts = value.split("+").filter(Boolean);
  if (parts.length < 2 && !/^F(?:[1-9]|1[0-2])$/i.test(value)) return false;
  const key = parts.at(-1) ?? "";
  if (!/^(?:[a-z]|[0-9]|F(?:[1-9]|1[0-2]))$/i.test(key) &&
      !/^(?:Enter|Space|Tab|Backspace|Delete|Insert|Home|End|PageUp|PageDown|Arrow(?:Up|Down|Left|Right)|Comma|Period|Equal|Minus|Slash|Backslash|Semicolon|Quote|Bracket(?:Left|Right)|Backquote)$/.test(key)) {
    return false;
  }
  return parts.slice(0, -1).every((part) => ["Mod", "Ctrl", "Alt", "Shift"].includes(part));
}

function manifestAuthorError(value: unknown): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value === "string") {
    return value.trim() ? undefined : "manifest.author must not be empty";
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return "manifest.author must be a string or { name, email?, url? }";
  }
  const author = value as Record<string, unknown>;
  if (typeof author.name !== "string" || !author.name.trim()) {
    return "manifest.author.name is required";
  }
  for (const field of ["email", "url"] as const) {
    if (author[field] !== undefined && typeof author[field] !== "string") {
      return `manifest.author.${field} must be a string`;
    }
  }
  return undefined;
}

/**
 * `manifest.i18n` is display metadata: locale id → the strings that locale
 * shows. Shape errors are refused because a malformed block would silently
 * leave the shell on the author's own language with no way to tell why; a
 * locale or field a plugin does not translate is fine and falls back.
 */
function manifestI18nError(value: unknown): string | undefined {
  if (value === undefined) return undefined;
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return "manifest.i18n must be an object of locale → { name?, description?, safetyNotes? }";
  }
  for (const [locale, entry] of Object.entries(value as Record<string, unknown>)) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
      return `manifest.i18n.${locale} must be an object`;
    }
    for (const field of ["name", "description", "safetyNotes"] as const) {
      const text = (entry as Record<string, unknown>)[field];
      if (text !== undefined && typeof text !== "string") {
        return `manifest.i18n.${locale}.${field} must be a string`;
      }
    }
  }
  return undefined;
}

/** Upper bounds for the renderer-slot declarations one plugin may carry. */
export const MAX_RENDERER_ACTIONS_PER_PLUGIN = 16;
export const MAX_RENDERER_CALL_METHODS_PER_PLUGIN = 32;

/**
 * `manifest.renderer` and its two whitelists. The entry is a relative
 * `.js`/`.mjs` module, the whitelists are bounded arrays of non-empty strings
 * that mean nothing without the entry, and any of it requires the
 * `renderer.extension` permission. Unknown action words are accepted here so a
 * manifest written for a newer host still loads; dispatch refuses them.
 */
function manifestRendererError(m: Partial<PluginManifest>): string | undefined {
  for (const [field, max] of [
    ["rendererActions", MAX_RENDERER_ACTIONS_PER_PLUGIN],
    ["rendererCallMethods", MAX_RENDERER_CALL_METHODS_PER_PLUGIN],
  ] as const) {
    const value: unknown = m[field];
    if (value === undefined) continue;
    if (!Array.isArray(value) || value.some((entry) => typeof entry !== "string" || !entry.trim())) {
      return `manifest.${field} must be an array of non-empty strings`;
    }
    if (value.length > max) return `manifest.${field} allows at most ${max} entries`;
  }
  const declaresWhitelist = Boolean(m.rendererActions?.length || m.rendererCallMethods?.length);
  if (m.renderer === undefined && !declaresWhitelist) return undefined;
  if (!m.permissions?.includes("renderer.extension")) {
    return "renderer modules require the renderer.extension permission";
  }
  if (m.renderer === undefined) return "renderer whitelists require manifest.renderer";
  if (typeof m.renderer !== "string" || !m.renderer.trim()) {
    return "manifest.renderer must be a non-empty string";
  }
  const pathError = relativePathError(m.renderer, "manifest.renderer");
  if (pathError) return pathError;
  if (!/\.m?js$/.test(m.renderer)) return "manifest.renderer must be a .js or .mjs module";
  return undefined;
}

function relativePathError(value: string, field: string): string | undefined {
  if (/^[a-zA-Z]:[\\/]/.test(value) || value.startsWith("/") || value.startsWith("\\")) {
    return `${field} must not be an absolute path`;
  }
  if (value.split(/[\\/]/).includes("..")) {
    return `${field} must not contain ".."`;
  }
  return undefined;
}

/** Forced tool name prefix for plugin tools exposed to the agent. */
export function pluginToolName(pluginId: string, toolName: string): string {
  const safePlugin = pluginId.replace(/[^a-zA-Z0-9_]/g, "_");
  const safeTool = toolName.replace(/[^a-zA-Z0-9_]/g, "_");
  return `plugin_${safePlugin}_${safeTool}`;
}

/** Local tool key for a tool discovered on a plugin-declared MCP server. */
export function pluginMcpToolKey(serverId: string, toolName: string): string {
  return `${serverId}_${toolName}`;
}

/**
 * Forced tool name prefix for a tool on an MCP server the user configured
 * themselves. `mcp_` rather than `plugin_` keeps the two provenances legible in
 * the timeline and in audit records: one came from installed code, the other
 * from a command the user typed.
 */
export function userMcpToolName(serverId: string, toolName: string): string {
  const safeServer = serverId.replace(/[^a-zA-Z0-9_]/g, "_");
  const safeTool = toolName.replace(/[^a-zA-Z0-9_]/g, "_");
  return `mcp_${safeServer}_${safeTool}`;
}

/** Stable, globally unique id for a skill contributed by a plugin. */
export function pluginSkillId(pluginId: string, skillId: string): string {
  return `${pluginId}/${skillId}`;
}

/** Stable, globally unique id for a theme contributed by a plugin. */
export function pluginThemeId(pluginId: string, themeId: string): string {
  return `plugin:${pluginId}:${themeId}`;
}

export {
  parseSkillFrontmatter,
  skillIdFromPath,
  type ParsedSkillDoc,
} from "./skills.js";
export {
  decodeCssEscapes,
  findThemeCssUrlReferences,
  isExternalThemeAssetPath,
  isThemeAssetPath,
  maskNonCodeCss,
  normalizeThemeAssetPath,
  sanitizeThemeCss,
  themeAssetUrl,
  THEME_ASSET_EXTENSIONS,
  THEME_ASSET_MAX_BYTES,
  THEME_ASSET_SCHEME,
  THEME_CSS_MAX_BYTES,
  type ThemeCssAssetResolver,
  type ThemeCssResult,
  type ThemeCssUrlReference,
} from "./theme-css.js";
export {
  formatPluginThemeVariables,
  isPluginThemeVariableName,
  normalizePluginThemeVariableValues,
  validatePluginThemeVariableDeclaration,
  validatePluginThemeVariables,
  type PluginThemeVariableContrib,
  type PluginThemeVariableValues,
} from "./theme-variables.js";
export {
  busTopicAllowed,
  isValidBusTopic,
  isValidBusTopicPattern,
  matchesBusTopic,
  BUS_TOPIC_MAX_LENGTH,
  BUS_TOPIC_MAX_SEGMENTS,
} from "./bus-topics.js";
export {
  isLoopbackHost,
  resolveMcpRefs,
  validateMcpServer,
  MCP_ENV_KEY,
  MCP_HEADER_KEY,
  MCP_SERVER_ID,
  type McpRefResolution,
  type McpValidationResult,
} from "./mcp-config.js";
export {
  isLocalNetDomain,
  isMetadataNetHost,
  isNetHostAllowed,
  isNetSocketUrlAllowedWithGrant,
  isNetUrlAllowed,
  isNetUrlAllowedWithGrant,
  parseNetDomains,
  parseNetTcpEndpoints,
  type PluginNetDomain,
  type PluginNetEgressGrant,
  type PluginTcpEndpoint,
} from "./net-policy.js";
export {
  DEFAULT_PLUGIN_TASK_PERMISSION_MODE,
  PLUGIN_TASK_QUOTA_CEILINGS,
  PLUGIN_TASK_QUOTA_DEFAULTS,
  MAX_CREDENTIAL_INSTANCES,
  MAX_WEBHOOK_BODY_BYTES,
  MAX_WEBHOOK_RATE_PER_MINUTE,
  MIN_SCHEDULE_INTERVAL_MINUTES,
  PLUGIN_CREDENTIAL_FIELD_TYPES,
  PLUGIN_CREDENTIAL_KINDS,
  PLUGIN_MAIL_PROTOCOLS,
  PLUGIN_MAIL_SECURITIES,
  PLUGIN_SCHEDULE_RUN_WHEN,
  PLUGIN_TASK_PERMISSION_MODES,
  PLUGIN_PROXY_TYPES,
  PLUGIN_USER_ENDPOINT_FIELD_KEYS,
  PLUGIN_USER_PROXY_FIELD_KEYS,
  credentialFieldType,
  validateCredentialContributions,
  validateScheduleContributions,
  validateTasksContribution,
  validateWebhookContributions,
  type PluginCredentialContrib,
  type PluginCredentialFieldContrib,
  type PluginCredentialFieldOption,
  type PluginCredentialFieldType,
  type PluginCredentialKind,
  type PluginScheduleContrib,
  type PluginScheduleRunWhen,
  type PluginTaskPermissionMode,
  type PluginTasksContrib,
  type PluginWebhookContrib,
} from "./host-capabilities.js";
export {
  fsGlobIgnoresCase,
  isDeniedFsPath,
  isFsPathInScope,
  isWholeTreePattern,
  matchFsGlob,
  normalizeFsPath,
  parseFsPolicy,
  resolveFsAccess,
  FS_DENY_DIR_SEGMENTS,
  FS_DENY_FILE_PATTERNS,
  LEGACY_FS_PERMISSIONS,
  PLUGIN_FS_MODES,
  type MatchFsGlobOptions,
  type PluginFsMode,
  type PluginFsPolicy,
  type PluginFsRoot,
  type PluginFsRule,
  type ResolvedFsAccess,
} from "./fs-policy.js";

export {
  PLUGIN_RENDERER_SCHEME,
  PLUGIN_RENDERER_SLOTS,
  PLUGIN_SLOT_POSITIONS,
  PLUGIN_RENDERER_ACTIONS,
  PLUGIN_INSERT_TEXT_MAX_BYTES,
  blockRendererLanguageKey,
  slotRegistrationRefusal,
  type PiRendererApi,
  type PiRendererModule,
  type PluginRendererSlot,
  type PluginSlotPosition,
  type PluginSlotMessage,
  type PluginActionSlotProps,
  type PluginEntryExtraSlotProps,
  type PluginToolCardStatus,
  type PluginToolCardSlotProps,
  type PluginBlockRendererSlotProps,
  type PluginComposerControlSlotProps,
  type PluginSlotComponent,
  type PluginActionSlotRegistration,
  type PluginEntryExtraSlotRegistration,
  type PluginToolCardSlotRegistration,
  type PluginBlockRendererSlotRegistration,
  type PluginComposerControlSlotRegistration,
  type PluginSlotRegistration,
  type PluginDisposer,
  type PluginLayer,
  type PluginRendererActionName,
  type PluginRendererActionMap,
  type PluginRendererDispatch,
  type PluginCallPayload,
  type PluginInsertTextPayload,
  type PluginSlotErrorCode,
  type PluginRendererErrorCode,
  type PluginSlotRefusal,
  type PluginComponentSlot,
} from "./renderer.js";

export {
  PLUGIN_COMPOSER_TRIGGERS,
  PLUGIN_TRIGGER_MAX_ITEMS,
  PLUGIN_TRIGGER_TIMEOUT_MS,
  PLUGIN_MARK_LABEL_MAX_CHARS,
  PLUGIN_TRIGGER_DETAIL_MAX_CHARS,
  PLUGIN_MARK_SEND_MAX_BYTES,
  PLUGIN_DRAFT_MAX_MARKS,
  PLUGIN_DRAFT_TEXT_MAX_BYTES,
  PLUGIN_DRAFT_MARK_CHAR,
  PLUGIN_ATTACHMENT_MAX_BYTES,
  PLUGIN_ATTACHMENTS_MAX,
  composerTriggerKey,
  type PluginComposerTrigger,
  type PluginTriggerQuery,
  type PluginTriggerItem,
  type PluginComposerTriggerRegistration,
  type PluginDraftMark,
  type PluginDraftSnapshot,
  type PluginDraftMarkInput,
  type PluginReadDraftPayload,
  type PluginReplaceDraftPayload,
  type PluginDraftWriteResult,
  type PluginAttachmentAddPayload,
  type PluginAttachmentRef,
  type PluginAttachment,
  type PluginAttachmentListPayload,
  type PluginDraftListener,
} from "./renderer-composer.js";
