import {
  app,
  BrowserWindow,
  ipcMain,
  powerMonitor,
  session,
} from "electron";
import { join } from "node:path";
import {
  applyNetworkProxyFromAppSettings,
  currentNetworkProxy,
  disposeSystemProxyRelay,
  ensureSystemProxyRelay,
  registerNetworkProxySession,
  testNetworkProxy,
} from "./network-proxy";
import { installInsecureEndpointNotice } from "./network-notice";
import {
  APP_VERSION,
  currentBrandProfile,
  IPC,
  IPC_WHITELIST,
  isActiveInProject,
  type ActivationScope,
  type AgentEventEnvelope,
  type AppSettings,
  type CloseBehavior,
  type KeybindingOverrides,
  type KeepWarmResult,
  type PlanExecutionFinishStatus,
} from "@minih-agent/shared";
import { AgentExtensionBridge } from "./agent-extensions";
import {
  knownProjectGroups,
  pluginWorkspaceInfo,
  refreshProjectGroups,
} from "./workspace-roots";
import { PersistenceOutbox } from "./persistence-outbox";
import { Logger } from "./logger";
import { describeError, installMainProcessErrorHandlers } from "./main-process-errors";
import { createPluginTaskStageEvents } from "./plugin-task-stage-events";
import {
  ModelsDevCatalog,
  catalogModelConfigFor,
} from "./models-dev-catalog";
import { VendorOAuth } from "./oauth";
import {
  AppUpdaterController,
  UPDATER_SESSION_PARTITION,
} from "./updater";
import { fetchRemoteUpdateSources } from "./update-source";
import {
  WINDOW_MIN_HEIGHT,
  WINDOW_MIN_WIDTH,
  type WorkPanelReservationState,
} from "./work-panel-window";
import { InflightCheckpointer } from "@minih-agent/host-runtime";
import { withGitBranch } from "./workspace-git";
import { hasSingleInstanceLock, isDevelopmentBuild } from "./installation";
import { getStorageBootstrap } from "./storage/bootstrap";
import { createPlanUiProbe } from "./plan-ui-probe";
import { registerIpcHandlers } from "./ipc/register";
import { createVoiceService } from "./voice-service";
import { MicrophoneLeaseRegistry } from "./live-voice/microphone-lease";
import { createLiveCallService } from "./live-voice/runtime";
import { createLiveVoiceWidget } from "./live-voice/widget-window";
import { getActiveRemoteHostsBoot } from "./bootstrap/remote-hosts";
import { installLiveMicrophonePermissionHandlers } from "./live-voice/microphone-permissions";
import { MainProcessState } from "./bootstrap/main-state";
import { registerApplicationActivation } from "./bootstrap/app-activation";
import { createHostRuntime } from "./runtime/host";
import { createSidecarRuntime } from "./runtime/sidecar";
import { generateFollowUpSuggestion as generateFollowUpSuggestionImpl } from "./follow-up-suggestion-service";
import { createSessionChangeNotifier } from "./session-change-notifier";
import { createMemoryExtractionService } from "./memory/memory-extraction-service";
import { createTaskExperienceService } from "./memory/task-experience-service";
import { createTaskInspectionService } from "./services/task-inspection-service";
import { createConversationSummaryService } from "./memory/conversation-summary-service";
import { createMemoryCurationService } from "./memory/memory-curation-service";
import { createEventPersistence } from "./runtime/event-persistence";
import { createPlanRuntime } from "./runtime/plans";
import { createRuntimeLifecycle } from "./runtime/lifecycle";
import {
  createProviderCatalogRuntime,
} from "./runtime/provider-catalog";
import { createSessionLaunchRuntime } from "./runtime/session-launch";
import { createSessionKeepWarm } from "./runtime/keep-warm";
import { createBotHomeState } from "./runtime/bot-home-state";
import { createBotHomeWiring } from "./runtime/bot-home-wiring";
import { createBotItemsWiring } from "./runtime/bot-items-wiring";
import { botHomeHost } from "./runtime/bot-home-host";
import { createSessionCoordination } from "./runtime/session-coordination";
import { createScheduledRuntime } from "./runtime/scheduled";
import { createDesktopServices } from "./services/desktop-services";
import { createPluginServices } from "./services/plugin-services";
import { wirePluginThemeRuntimeServices } from "./plugin-theme-services";
import { createSessionCollaborationService } from "./services/session-collaboration";
import { createTaskChangeAnnouncer } from "./services/task-changes";
import { createPluginTaskService } from "./services/plugin-tasks";
import { DESKTOP_PRINCIPAL } from "./agent-host-bridge";
import { registerTaskWaitingChanges } from "./runtime/task-waiting";
import {
  createApplicationLifecycle,
} from "./bootstrap/app-lifecycle";
import { registerApplicationStartup } from "./bootstrap/startup";
import { createLauncher } from "./bootstrap/launcher";
import { createWorkPanelRuntime } from "./bootstrap/work-panel";
import { createCloseBehaviorRuntime } from "./bootstrap/close-behavior";
import { activeWorkMessages } from "./plugin-active-work";
import { registerShutdownHandlers } from "./bootstrap/shutdown";
import { createRendererCrashRecoveryForApp } from "./renderer-crash-recovery";
import { stripWinLongPrefix } from "./path-utils";
// Native resize streams can pause briefly while the pointer crosses a display
// scale boundary. Keep recovery out of that gesture and only run it after the
// bounds have been stable for one short interaction window.
const WINDOW_BOUNDS_SETTLE_MS = 300;
const WORK_PANEL_NATIVE_RESIZE_SETTLE_MS = 180;
const WORK_PANEL_CHAT_RESIZE_SETTLE_MS = WINDOW_BOUNDS_SETTLE_MS + 120;
const mainState = new MainProcessState();
const {
  launcherState,
  windowLifecycleState,
  runtimeState,
  applicationLifecycleState,
  applicationAppearanceState,
  planRuntimeState,
  startupState,
  shutdownState,
  windowsAllowedToClose,
} = mainState;
const getHost = () => mainState.host;
const getMainWindow = () => mainState.mainWindow;
const getSidecar = () => mainState.sidecar;

let applicationLifecycle: ReturnType<typeof createApplicationLifecycle> | null = null;
let launcherRuntime: ReturnType<typeof createLauncher> | null = null;
let closeBehaviorRuntime: ReturnType<typeof createCloseBehaviorRuntime> | null = null;
const showPluginLauncherForLifecycle = (): Promise<void> => {
  if (!launcherRuntime) {
    return Promise.reject(new Error("launcher is not initialized"));
  }
  return launcherRuntime.showPluginLauncher();
};
const applyPluginLauncherShortcutForLifecycle = (
  keybindings?: KeybindingOverrides,
) => {
  launcherRuntime?.applyPluginLauncherShortcut(keybindings);
};
const applyToggleWindowShortcutForLifecycle = (
  keybindings?: KeybindingOverrides,
) => {
  launcherRuntime?.applyToggleWindowShortcut(keybindings);
};
const applyCloseBehaviorForLifecycle = (next: CloseBehavior) => {
  if (!closeBehaviorRuntime) {
    throw new Error("close behavior runtime is not initialized");
  }
  closeBehaviorRuntime.applyCloseBehavior(next);
};
const askCloseBehaviorForLifecycle = (
  window: BrowserWindow,
): Promise<CloseBehavior | null> => {
  if (!closeBehaviorRuntime) {
    return Promise.reject(new Error("close behavior runtime is not initialized"));
  }
  return closeBehaviorRuntime.askCloseBehavior(window);
};

const workPanelRuntime = createWorkPanelRuntime({
  state: windowLifecycleState,
  windowMinWidth: WINDOW_MIN_WIDTH,
  chatResizeSettleMs: WORK_PANEL_CHAT_RESIZE_SETTLE_MS,
});
const {
  workPanelMinimumWindowWidth,
  observedWorkPanelBaseBounds,
  markWorkPanelChatResizeActive,
  classifyDisplayTransition,
  applyWorkPanelReservation,
} = workPanelRuntime;

const desktopServices = createDesktopServices({
  getLogger: () => logger,
  getMainWindow,
});
const {
  clipboardHistory,
  getPluginNotificationPermission,
  requestPluginNotificationPermission,
  showPluginNativeNotification,
  recordPastedClipboardFiles,
  safeOpenExternal,
} = desktopServices;

const storage = getStorageBootstrap();
const dataDir = storage.preferences.roots.data;
// The plugin runtime resolves this root from the environment rather than taking
// it as a parameter, and a profile split across two directories is the
// divergence D236 closes.
process.env.MINIH_AGENT_DATA_DIR = dataDir;

// Agent extensions (D387/D388, ADR 0214): plugins contribute the modules,
// the sidecar loads them; this bridge carries commands, diagnostics, and
// prompts between the two.
const agentExtensions = new AgentExtensionBridge({
  hasRenderer: () =>
    !!mainState.mainWindow &&
    !mainState.mainWindow.isDestroyed() &&
    !mainState.mainWindow.webContents.isDestroyed(),
  onChanged: () => sendToRenderer(IPC.event.pluginChanged, { reason: "agentExtensions" }),
  onPrompt: (prompt) => {
    logger.app("plugin", "info", "extension prompt", {
      sessionId: prompt.sessionId,
      data: { promptId: prompt.promptId, kind: prompt.request.kind, extensionId: prompt.extensionId },
    });
    sendToRenderer(IPC.event.extensionsUiPrompt, prompt);
  },
  onToast: (message) => sendToRenderer(IPC.event.toast, { message }),
  onStatus: (event) => sendToRenderer(IPC.event.extensionsStatus, event),
});

const logger = new Logger(
  dataDir,
  isDevelopmentBuild ? "debug" : "info",
  { mirrorConsole: isDevelopmentBuild },
);

/**
 * The launch instant the renderer crash guard measures against. Read once so a
 * crash inside the guard window is attributable to one launch, not to whenever
 * the first crash happened.
 */
const processStartedAt = Date.now();

const rendererCrashRecovery = createRendererCrashRecoveryForApp({
  dataDir,
  launchStartedAt: processStartedAt,
  getLocale: () => mainState.updaterLocale || app.getLocale(),
  quitting: () => mainState.quitting,
  logger,
  // Both crash-loop exits are pre-confirmed: the guard's dialog is the decision,
  // and a dead renderer cannot host the ordinary quit confirmation. Cancelling
  // that would leave the window black with nothing left to decide again.
  confirmQuit: () => {
    shutdownState.quitConfirmed = true;
  },
});

/**
 * A title written through host-core is durable, but a phone only hears about it
 * from RACP: the renderer fan-out (`sessionsChanged`) refreshes the local
 * sidebar, and this announces the same change to the Agent Host so an attached
 * remote client updates its header instead of keeping the old name.
 */
const sessionChangeNotifier = createSessionChangeNotifier({
  getHost,
  getAgentHost: () => mainState.agentHostBridge,
  logger,
});
installMainProcessErrorHandlers({
  emit: (record) => {
    logger.app("runtime", "error", record.message, {
      code: record.code,
      data: { recoverable: record.recoverable, detail: record.detail },
    });
  },
});

const persistenceOutbox = new PersistenceOutbox(dataDir, (level, message, data) => {
  logger.app("persistence", level, message, { data });
});
const steeringReplies = new Set<string>();
const scheduledRuntime = createScheduledRuntime({
  dataDir,
  getHost,
  logger,
});
const { importLegacyScheduled } = scheduledRuntime;
// The reply currently streaming in each session, checkpointed to host-core so
// a quit or crash mid-reply keeps the text the user already saw (D299). A
// checkpoint is a best-effort write against a live host; the outbox is not
// involved because a stale checkpoint must never be replayed after the final
// row.
const inflightCheckpointer = new InflightCheckpointer(async (checkpoint) => {
  if (!mainState.host || !mainState.host.isAvailable()) return;
  await mainState.host.call(
    "session.saveInflightMessage",
    {
      sessionId: checkpoint.sessionId,
      turnId: checkpoint.turnId,
      message: checkpoint.message,
    },
    5_000,
  );
});

const updater = new AppUpdaterController({
  logger,
  send: sendToRenderer,
  currentVersion: APP_VERSION,
  isPackaged: !isDevelopmentBuild,
  getLocale: () => mainState.updaterLocale,
  // Router-published update accelerators (ADR 0022 amendment). The URL is
  // `<router origin>/api/desktop-update`; `MINIH_AGENT_UPDATE_SOURCES_URL`
  // overrides it so a local or self-hosted gateway can be verified without
  // repackaging. A brand whose packaged feed is generic (hungraim) keeps its
  // own host and makes no router request at all.
  loadRemoteUpdateSources:
    currentBrandProfile().updateFeed.provider === "github"
      ? fetchRemoteUpdateSources
      : undefined,
  readUpdateSettings: async () => {
    const host = getHost();
    if (!host?.isAvailable()) throw new Error("host unavailable");
    return host.call<{
      updatePreference?: unknown;
      lastNotifiedUpdateVersion?: unknown;
    }>("settings.get");
  },
  persistLastNotifiedVersion: async (version) => {
    const host = getHost();
    if (!host?.isAvailable()) throw new Error("host unavailable");
    await host.call("settings.set", { lastNotifiedUpdateVersion: version });
  },
  persistDismissedVersion: async (version) => {
    const host = getHost();
    if (!host?.isAvailable()) throw new Error("host unavailable");
    await host.call("settings.set", { updateDismissedVersion: version });
  },
});

// electron-updater requests on its own Chromium partition. Registering it keeps
// update traffic on the proxy chosen in Settings, including a change made after
// a check already created that partition (ADR 0177).
if (updater.getState().mode !== "disabled") {
  void registerNetworkProxySession(UPDATER_SESSION_PARTITION, {
    cache: false,
  }).catch((error) => {
    logger.app("updater", "warn", "updater proxy session unavailable", {
      data: String(error),
    });
  });
}

/**
 * Vendor-account logins. Holds the pi-ai credential plumbing so tokens stay in
 * this process; the renderer sees progress events and the sidecar sees only
 * resolved request auth.
 */
const modelsDevCatalog = new ModelsDevCatalog({
  catalogPath: app.isPackaged
    ? join(process.resourcesPath, "models.dev", "api.json")
    : join(app.getAppPath(), "resources", "models.dev", "api.json"),
});

const vendorOAuth = new VendorOAuth({
  call: <T,>(method: string, params?: unknown): Promise<T> => {
    const currentHost = getHost();
    if (!currentHost) throw new Error("host unavailable");
    return currentHost.call<T>(method, params);
  },
  emit: (event) => sendToRenderer(IPC.event.providersOauth, event),
  openExternal: async (url) => {
    await safeOpenExternal(url);
  },
  getPluginOAuthBridge: () => pluginServices.plugins,
  log: (level, message, data) => logger.app("provider", level, message, { data }),
  onAccountModels: (id, models) => modelsDevCatalog.setAccountModels(id, models),
  onAccountRemoved: (id) => modelsDevCatalog.deleteAccount(id),
  modelConfigFor: async ({ providerId, vendorKey, option }) => {
    await modelsDevCatalog.ensureLoaded();
    return catalogModelConfigFor(modelsDevCatalog, {
      providerId,
      vendorKey,
      baseUrl: option.baseUrl,
      apiStyle: option.apiStyle,
      modelId: option.modelId,
    });
  },
});

let sessionLaunchRuntime: ReturnType<typeof createSessionLaunchRuntime> | null = null;
/**
 * A plugin may ask for a keep-warm request as soon as it loads, which happens
 * before the launch runtime exists. The holder answers `runtime_unavailable`
 * until the real handler is in place (ADR 0339).
 */
let keepWarmSessionHolder: ((sessionId: string) => Promise<KeepWarmResult>) | null = null;
const pluginServices = createPluginServices({
  dataDir,
  logger,
  getMainWindow,
  getHost,
  pluginTasks: createPluginTaskService({
    getHost,
    notify: sendToRenderer,
    announce: (task) => taskChanges.announce(task, "created"),
    start: async (sessionId, prompt) => {
      const bridge = mainState.agentHostBridge;
      if (!bridge) throw new Error("Agent runtime unavailable");
      await bridge.queue.push({ sessionId, content: prompt });
    },
    stop: async (sessionId) => {
      const bridge = mainState.agentHostBridge;
      if (!bridge) throw new Error("Agent runtime unavailable");
      const turnId = bridge.agentHost.observeWorkTarget(sessionId).activeTurnId;
      if (turnId) await bridge.agentHost.interruptTurn(DESKTOP_PRINCIPAL, turnId);
    },
  }),
  sendToRenderer,
  safeOpenExternal,
  stripWinLongPrefix,
  clipboardHistory,
  getPluginNotificationPermission,
  requestPluginNotificationPermission,
  showPluginNativeNotification,
  getUpdaterLocale: () => mainState.updaterLocale,
  getPluginPanelTheme: () => mainState.pluginPanelTheme,
  getAppearance: () => {
    if (!applicationLifecycle) {
      throw new Error("application lifecycle is not initialized");
    }
    return applicationLifecycle.resolveAppearance();
  },
  getWorkspacePath: currentWorkspacePath,
  resolveRuntimeModel: (...args) => {
    if (!sessionLaunchRuntime) {
      throw new Error("session launch runtime is not initialized");
    }
    return sessionLaunchRuntime.resolveRuntimeModel(...args);
  },
  vendorOAuth,
  keepWarmSession: (sessionId) =>
    keepWarmSessionHolder?.(sessionId) ??
    Promise.resolve({ status: "skipped" as const, reason: "runtime_unavailable" as const }),
  // A plugin rename writes the same durable title a user rename does.
  announceTitleChange: (sessionId) => void sessionChangeNotifier.titleChanged(sessionId),
});
const {
  plugins,
  webhooks,
  userMcp,
  mcpOAuth,
  pluginScopes,
  sessionProjects,
  pluginPanels,
  pluginViews,
  browserHost,
  announceTurnEnded,
  speech,
} = pluginServices;

const providerCatalogRuntime = createProviderCatalogRuntime({
  getHost,
  modelsDevCatalog,
});
const {
  bindingForModel,
  effectiveSubagentModelConfig,
  enrichProvider,
  enrichProviderList,
  sessionCapabilityContext,
  enrichSession,
  normalizeSettings,
  validateSettingsWrite,
  normalizeThinkingLevel,
  listRuntimeProviders,
} = providerCatalogRuntime;

/** What Main remembers about each bot's home between turns (ADR §2.3–2.5). */
const botHomeState = createBotHomeState(botHomeHost(() => runtimeState.host));
runtimeState.botHome = botHomeState;

const createdSessionLaunchRuntime = createSessionLaunchRuntime({
  runtimeState,
  logger,
  userMcp,
  plugins,
  sessionProjects,
  dataDir,
  vendorOAuth,
  modelsDevCatalog,
  getWorkspacePath: currentWorkspacePath,
  pluginActiveInProject,
  bindingForModel,
  effectiveSubagentModelConfig,
  normalizeThinkingLevel,
  // A bot's home folder (ADR bot-home-items-waits §2.2): the read is two host
  // calls, and the state that remembers what a chat has seen is one module.
  botHome: botHomeState,
});
sessionLaunchRuntime = createdSessionLaunchRuntime;
keepWarmSessionHolder = createSessionKeepWarm({
  runtimeState,
  getHost,
  resolveAgentRuntimeLaunch: createdSessionLaunchRuntime.resolveAgentRuntimeLaunch,
  log: (level, message, data) => logger.app("session", level, message, { data }),
});
const {
  refreshUserMcp,
  resolveRuntimeModel,
  activeUserSkills,
  activeUserSubagentDocuments,
  disabledBuiltinSubagents,
  disabledBuiltinSkills,
  loadUserSkillBody,
  resolveEffectiveCommandShell,
  resolveAgentRuntimeLaunch,
} = createdSessionLaunchRuntime;

/**
 * Refresh the cached plugin scopes from a `plugins.list` payload.
 *
 * Anything that changes a scope goes through host-core, so every read of the
 * list is also the moment to re-learn them.
 */
function rememberPluginScopes(list: Array<{ id?: string; scope?: ActivationScope }>): void {
  pluginScopes.clear();
  for (const plugin of list) {
    if (typeof plugin?.id === "string" && plugin.scope) {
      pluginScopes.set(plugin.id, plugin.scope);
    }
  }
}

/**
 * Whether a loaded plugin's contributions apply to `projectPath`.
 *
 * `enabled` is already implied — a disabled plugin is never loaded into the
 * runtime — so only the scope is consulted here. A plugin with no cached scope
 * counts as global, which is what every plugin installed before scopes existed
 * was.
 */
function pluginActiveInProject(pluginId: string, projectPath: string | null | undefined): boolean {
  const scope = pluginScopes.get(pluginId);
  if (!scope) return true;
  return isActiveInProject({ enabled: true, scope }, projectPath);
}

/**
 * The workspace the window is showing, from the cache Main keeps in sync with
 * every `workspace.get` / open-folder result. Synchronous on purpose: scope
 * filtering runs inside IPC handlers that must not await the host.
 */
function currentWorkspacePath(): string | null {
  return (globalThis as { __piWorkspacePath?: string | null }).__piWorkspacePath ?? null;
}

/** Push a panel event to detached windows and docked views. */
function broadcastPluginPanelEvent(event: string, payload: unknown): void {
  pluginPanels.broadcast(event, payload);
  pluginViews.broadcast(event, payload);
}

function setCurrentWorkspacePath(path: string | null): void {
  const previous = currentWorkspacePath();
  (globalThis as { __piWorkspacePath?: string | null }).__piWorkspacePath = path;
  if (previous === path) return;
  const payload = pluginWorkspaceInfo(path);
  broadcastPluginPanelEvent("workspace:changed", payload);
  plugins.broadcastEvent("workspace:changed", [payload]);
  // The group snapshot starts cold, so this first push can only carry the bare
  // workspace. Fetch the project's folders once and repeat it, so a plugin that
  // was already open sees them without waiting for the next switch; every later
  // switch finds the snapshot warm and broadcasts exactly once (ADR 0263).
  if (knownProjectGroups() === null) {
    void refreshProjectGroups(mainState.host).then((changed) => {
      if (!changed) return;
      const enriched = pluginWorkspaceInfo(currentWorkspacePath());
      broadcastPluginPanelEvent("workspace:changed", enriched);
      plugins.broadcastEvent("workspace:changed", [enriched]);
    });
  }
}

/** Pull the user's MCP server records from host-core into the local runtime. */
function sendToRenderer(channel: string, payload: unknown) {
  applicationLifecycle?.traySessions.observeEvent(channel, payload);
  applicationLifecycle?.taskbarUnreadBadge.observeEvent(channel, payload);
  if (channel === IPC.event.pluginChanged) {
    applicationLifecycle?.applyNativeThemeSource({
      theme: applicationAppearanceState.appThemePreference,
    });
  }
  if (!IPC_WHITELIST.has(channel)) return;
  const window = mainState.mainWindow;
  if (
    !window ||
    window.isDestroyed() ||
    window.webContents.isDestroyed()
  ) {
    return;
  }
  try {
    window.webContents.send(channel, payload);
  } catch {
    // The renderer's main frame can be disposed — the window closed while the
    // app keeps running (macOS dock, resident tray) or a teardown race where
    // webContents.isDestroyed() has not flipped yet — before the send reaches
    // it. Notifying a gone frame is routine teardown, never an error:
    // supervision must keep running with no window attached.
  }

}

installInsecureEndpointNotice(sendToRenderer);

applicationLifecycle = createApplicationLifecycle({
  getRunningSessionIds: () => activeTurns.keys(),
  state: windowLifecycleState,
  appState: applicationLifecycleState,
  appearanceState: applicationAppearanceState,
  dataDir,
  isDevelopmentBuild,
  windowsAllowedToClose,
  windowMinWidth: WINDOW_MIN_WIDTH,
  windowMinHeight: WINDOW_MIN_HEIGHT,
  windowBoundsSettleMs: WINDOW_BOUNDS_SETTLE_MS,
  workPanelNativeResizeSettleMs: WORK_PANEL_NATIVE_RESIZE_SETTLE_MS,
  applyWorkPanelReservation,
  markWorkPanelChatResizeActive,
  workPanelMinimumWindowWidth,
  observedWorkPanelBaseBounds,
  classifyDisplayTransition,
  sendToRenderer,
  safeOpenExternal,
  showPluginLauncher: showPluginLauncherForLifecycle,
  askCloseBehavior: askCloseBehaviorForLifecycle,
  applyCloseBehavior: applyCloseBehaviorForLifecycle,
  browserHost,
  pluginViews,
  plugins,
  logger,
  refreshReleaseNotes: () => updater.refreshReleaseNotes(),
  applyPluginLauncherShortcut: applyPluginLauncherShortcutForLifecycle,
  applyToggleWindowShortcut: applyToggleWindowShortcutForLifecycle,
  broadcastPluginPanelEvent,
  getHost,
  rendererCrashRecovery,
});
const {
  applyDevelopmentBranding,
  hasVisibleWindow,
  restoreMainWindow,
  toggleMainWindow,
  createTray,
  markMenuRendererReady,
  ensureWindow,
  dispatchApplicationMenuCommand,
  executeNativeMenuAction,
  dispatchNativeMenuAction,
  applyDeveloperMode,
  applyMacosWindowTranslucency,
  applyPreventScreenSleep,
  applyKeepAwakeWhileRunning,
  disposePowerSaveBlockers,
  applyApplicationMenuSettings,
  applyAppThemePreference,
  broadcastAppearance,
  flushPendingApplicationMenuCommands,
} = applicationLifecycle;

wirePluginThemeRuntimeServices({
  plugins,
  getHost,
  sendToRenderer,
  applyAppThemePreference,
  broadcastAppearance,
});

closeBehaviorRuntime = createCloseBehaviorRuntime({
  state: windowLifecycleState,
  dataDir,
  getLocale: () => mainState.updaterLocale,
  createTray,
  // Quitting ends every terminal and background job the plugins own; the quit
  // prompt names them from the plugins' own reports.
  activeWorkLines: () =>
    activeWorkMessages(
      pluginServices.plugins,
      pluginServices.plugins.listLoaded().map((loaded) => loaded.manifest.id),
    ),
});
const {
  applyCloseBehavior,
  confirmQuitDialog,
} = closeBehaviorRuntime;

const createdLauncher = createLauncher({
  state: windowLifecycleState,
  launcherState,
  appState: applicationLifecycleState,
  getHost,
  logger,
  safeOpenExternal,
  toggleMainWindow,
});
launcherRuntime = createdLauncher;
const {
  prewarmPluginLauncher,
  togglePluginLauncher,
  applyPluginLauncherShortcut,
  applyToggleWindowShortcut,
} = createdLauncher;

/** sessionId → open host turn id, for turn bookkeeping across agent events. */
const activeTurns = new Map<string, string>();
/** Host-verified completion turns whose first settled reply may be silent. */
const completionNoticeTurns = new Set<string>();
/** Plan submission turns end without a task-complete notification. */
const planSubmissionTurnIds = new Set<string>();
/** sessionId → host execution id for an approved plan currently dispatched. */
const approvedExecutionIdsBySession = new Map<string, string>();
/** executionId → durable execution turn identity. */
const approvedExecutionTurns = new Map<
  string,
  { sessionId: string; turnId: string }
>();
/** Claimed executions remain tracked even before their durable turn exists. */
const claimedExecutionSessions = new Map<string, string>();
/** Click/start deduplication for approved plan execution. */
const dispatchingApprovedExecutions = new Set<string>();
const startedApprovedExecutions = new Set<string>();
const finishedApprovedExecutions = new Set<string>();
const pendingExecutionFinishes = new Map<
  string,
  { status: PlanExecutionFinishStatus; errorCode?: string }
>();
const inFlightExecutionFinishes = new Set<string>();
/** sessionId → scheduled task_run id awaiting completion. */
const scheduledRunsBySession = new Map<string, string>();
/** Preserve tool metadata until the result is persisted at tool_end. Subagent
 * calls also carry their attribution, which is what lets a permission request
 * name the delegate that asked (ADR 0062). */
const activeToolCalls = new Map<
  string,
  {
    toolName: string;
    args: unknown;
    createdAt: string;
    turnId?: string;
    parentToolCallId?: string;
    agentName?: string;
  }
>();

const sessionCoordination = createSessionCoordination({
  activeTurns,
  getMainWindow,
  getViewingSessionId: () => mainState.notificationViewingSessionId,
});
const {
  activeTurnUsages,
  acquireSessionOperation,
  addActiveTurnUsage,
  activeToolCallKey,
  planSubmissionTurnKey,
  recordTurnStart,
  lockAbortReason,
  isTurnDispatchable,
  isSessionBusy,
  isStaleTerminalEvent,
} = sessionCoordination;

/**
 * Applies a close-behavior choice. The tray icon is owned by D216 and stays
 * resident on every platform, so switching to "quit" must not destroy it —
 * minimize-to-tray still needs it to bring the window back.
 */
let runtimeLifecycle: ReturnType<typeof createRuntimeLifecycle> | null = null;
const superviseRestart = (kind: "host" | "sidecar"): Promise<void> => {
  if (!runtimeLifecycle) {
    return Promise.reject(new Error("runtime lifecycle is not initialized"));
  }
  return runtimeLifecycle.superviseRestart(kind);
};

const planUiProbe = createPlanUiProbe({
  getHost,
  getSidecar,
  logger,
});

let emitAgentEvent: (envelope: AgentEventEnvelope) => void = () => undefined;

// The one writer of the task channel (ADR bot-sessions-and-steward §7): the
// employee IPC handlers announce what they create or archive, and the delivery
// service announces the stages a settle, failure or cancellation moved. One
// stage change reaches the plugin that created the task and every loaded plugin
// holding `tasks.read`; the fan-out lives beside the ledger answer it needs.
const taskChanges = createTaskChangeAnnouncer({
  sendToRenderer,
  getHost,
  log: (message, data) => logger.app("runtime", "warn", message, { data }),
  onStageChanged: createPluginTaskStageEvents({
    getHost,
    plugins,
    log: (message, data) => logger.app("plugin", "warn", message, { data }),
  }),
});
// The waiting channel reports through the same announcer: a question opening or
// closing is task news even when the stage did not move (slice 4a).
registerTaskWaitingChanges(taskChanges);

const sessionCollaboration = createSessionCollaborationService({
  getHost,
  getSidecar,
  getBridge: () => mainState.agentHostBridge,
  getActiveTurn: (sessionId) => activeTurns.get(sessionId),
  flushTranscript: async () => {
    await persistenceOutbox.flush(getHost);
    return persistenceOutbox.size() === 0;
  },
  isPluginLoaded: (pluginId) => plugins.listLoaded().some((plugin) => plugin.manifest.id === pluginId),
  // `SessionCreate({ agent })` may only name a role this project offers.
  subagentDefinitions: (projectPath) =>
    createdSessionLaunchRuntime.resolveSessionAgentDefinitions(projectPath),
  isQuitting: () => mainState.quitting,
  onChanged: () => sendToRenderer(IPC.event.sessionsChanged, { reason: "session.collaboration" }),
  onTaskChanged: () => taskChanges.reconcileStages(),
  log: (message, data) => logger.app("runtime", "warn", message, { data }),
});

const botHome = createBotHomeWiring({
  state: botHomeState,
  runtimeState,
  logger,
  resolveLaunch: (id, session, settings) => resolveAgentRuntimeLaunch(id, session, settings),
  activeTurns,
  recordTurnStart,
  settleCollaboration: (sessionId, turnId) => sessionCollaboration.settle(sessionId, turnId),
});

/**
 * The item ledger's Main side (ADR bot-home-items-waits §7): the mail drain and
 * the worker dispatch.
 *
 * It computes no permission. The ceiling needs the bot's own mode and the task
 * session's row, so `botItems.startWorker` computes it inside the transaction
 * that writes both; Main's job is the one fact only it has — the role names
 * this project offers.
 */

const botItems = createBotItemsWiring({
  runtimeState,
  logger,
  host: {
    // `getHost` throws when the host is gone, which is the right answer here: a
    // drain or a dispatch with no host is a failure the caller must see, not a
    // silent zero.
    call: (method, params) => {
      const host = getHost();
      if (!host) return Promise.reject(new Error("host unavailable"));
      return host.call(method, params as never) as Promise<never>;
    },
  },
  projects: async () => {
    const current = getHost();
    if (!current) throw new Error("host unavailable");
    const listed = (await current.call("projects.list")) as {
      projects?: Array<{ id: number; name: string; path: string }>;
    };
    return (listed.projects ?? []).map((project) => ({
      id: project.id,
      name: project.name,
      path: project.path,
    }));
  },
  // The role names this project offers right now. Read per dispatch, because the
  // documents are files the person may be editing: a list cached at launch would
  // accept a name that no longer resolves and refuse one that just appeared.
  definitions: async (projectPath) => {
    const definitions = await createdSessionLaunchRuntime.resolveSessionAgentDefinitions(
      projectPath ?? undefined,
    );
    return definitions.map((definition) => definition.name);
  },
  announce: (event) => {
    sendToRenderer(IPC.event.botItemsChanged, event);
    // A write may have marked an event owed, so the same moment is when the mail
    // is drained: one function, and a no-op when nothing is owed.
    botItems.drainMail();
  },
});

// The waits poller reaches delivery through this one function, so it cannot grow
// a second way to start a bot's turn (ADR bot-home-items-waits §8).
runtimeState.drainBotWake = () => botItems.drainMail();

const planRuntime = createPlanRuntime({
  runtimeState,
  planState: planRuntimeState,
  logger,
  sendToRenderer,
  coordination: sessionCoordination,
  scheduledRunsBySession,
  activeToolCalls,
  planSubmissionTurnIds,
  approvedExecutionIdsBySession,
  claimedExecutionSessions,
  approvedExecutionTurns,
  startedApprovedExecutions,
  finishedApprovedExecutions,
  dispatchingApprovedExecutions,
  inFlightExecutionFinishes,
  pendingExecutionFinishes,
  announceTurnEnded,
  emitAgentEvent: (envelope) => emitAgentEvent(envelope),
  acquireSessionOperation,
  resolveAgentRuntimeLaunch,
  isQuitting: () => mainState.quitting,
  onTurnSettled: botHome.onTurnSettled,
});
const {
  finishTurn,
  finishApprovedExecution,
  dispatchApprovedPlan,
  drainApprovedPlanExecutions,
  dispatchExecutionForProposal,
} = planRuntime;

const eventPersistence = createEventPersistence({
  runtimeState,
  steeringReplies,
  completionNoticeTurns,
  activeTurns,
  activeToolCalls,
  activeToolCallKey,
  approvedExecutionIdsBySession,
  approvedExecutionTurns,
  pendingExecutionFinishes,
  planSubmissionTurnIds,
  planSubmissionTurnKey,
  inflightCheckpointer,
  persistenceOutbox,
  addActiveTurnUsage,
  logger,
  finishTurn,
  isStaleTerminalEvent,
  transcriptRewrite: sessionCoordination,
  finishApprovedExecution,
  emitAgentEvent: (envelope) => emitAgentEvent(envelope),
  // A bot's own home write is announced from here, not from IPC.
  botHomeWrites: {
    state: botHomeState,
    read: (id) => botHomeHost(() => runtimeState.host).read(id),
    announce: (event) => sendToRenderer(IPC.event.botHomeChanged, event),
    log: (message, data) => logger.app("session", "warn", message, { data }),
  },
});
const { persistAgentEvent } = eventPersistence;

/**
 * One built-in title generator for both triggers: the send path (IPC) and the
 * bounded retry after a settled turn. They share the in-flight guard, so a
 * retry can never race the generation it is meant to complete.
 */
/**
 * The optional extractor (ADR agent-long-term-memory §4). One instance per
 * process: the compaction and idle triggers share its timers and its in-flight
 * guard, and quitting disposes it so no run starts while the app is closing.
 * Every trigger is detached; nothing here can delay a turn.
 */
const memoryExtractionService = createMemoryExtractionService({
  getHost,
  // Read at trigger time, so a settings change applies without a restart.
  getSettings: async () =>
    (await getHost()?.call("settings.get").catch(() => null)) as
      | AppSettings
      | null
      | undefined,
  resolveRuntimeModel,
  vendorOAuth,
  logger,
  // Extraction never runs during a turn: the transcript is still being written.
  isTurnRunning: (sessionId) => activeTurns.has(sessionId),
});

/**
 * The lesson extractor for archived tasks (employee mode 0.5 slice 5).
 *
 * Separate from the two services above because it is triggered by something
 * else — a task leaving the open list — and because its unit of work is a task,
 * not a session. It shares their switch, their model, and their daily budget.
 */
const taskExperienceService = createTaskExperienceService({
  getHost,
  getSettings: async () =>
    (await getHost()?.call("settings.get").catch(() => null)) as
      | AppSettings
      | null
      | undefined,
  resolveRuntimeModel,
  vendorOAuth,
  logger,
});


/**
 * The hourly inspection (employee mode 0.5 slice 5). It asks the host a
 * deterministic question and, when the answer is not empty, hands the findings
 * to the renderer, which owns the wording and the native notification.
 */
const taskInspectionService = createTaskInspectionService({
  getHost,
  notify: (event) => sendToRenderer(IPC.event.taskInspection, event),
  logger,
});

/**
 * The conversation summary generator (ADR conversation-archive §6). It shares
 * the extractor's triggers, its idle window, and its daily budget: one switch in
 * Settings, one promise about what learning costs a day.
 */
const conversationSummaryService = createConversationSummaryService({
  getHost,
  getSettings: async () =>
    (await getHost()?.call("settings.get").catch(() => null)) as
      | AppSettings
      | null
      | undefined,
  resolveRuntimeModel,
  vendorOAuth,
  logger,
  isTurnRunning: (sessionId) => activeTurns.has(sessionId),
});

/**
 * Automatic curation (ADR learned-memory-consolidation §4). Off unless the user
 * turns it on. It waits for the whole app to be idle, takes one dirty scope at a
 * time, and asks the host to apply what the model proposes — the host enforces
 * the cap, the quiet window, the revision check, and the record.
 */
const memoryCurationService = createMemoryCurationService({
  getHost,
  getSettings: async () =>
    (await getHost()?.call("settings.get").catch(() => null)) as
      | AppSettings
      | null
      | undefined,
  resolveRuntimeModel,
  vendorOAuth,
  logger,
  // No pass runs while any session has a turn in flight.
  isAnyTurnRunning: () => activeTurns.size > 0,
});

// Renderer-triggered: the composer asks after a settled local turn, so the
// display-side gates (empty draft, no pending ask or queue) stay renderer-owned
// and main stays a stateless one-shot completion with the title generator's
// guard pattern. Settings are read per request, so a change applies without a
// restart.
const generateFollowUpSuggestion = async (sessionId: string) =>
  generateFollowUpSuggestionImpl(
    { getHost, resolveRuntimeModel, vendorOAuth, logger },
    {
      sessionId,
      session: {},
      settings: (await getHost()
        ?.call("settings.get")
        .catch(() => null)) as AppSettings | null | undefined,
    },
  );

const sidecarRuntime = createSidecarRuntime({
  runtimeState,
  steeringReplies,
  logger,
  sendToRenderer,
  // The `Items` tool: Main-local because a dispatch starts a turn, and every rule
  // behind it is the host's.
  botItems,
  persistAgentEvent,
  activeTurns,
  approvedExecutionIdsBySession,
  claimedExecutionSessions,
  inflightCheckpointer,
  finishTurn,
  isStaleTerminalEvent,
  finishApprovedExecution,
  superviseRestart,
  isQuitting: () => mainState.quitting,
  dataDir,
  agentExtensions,
  vendorOAuth,
  listRuntimeProviders,
  modelsDevCatalog,
  effectiveSubagentModelConfig,
  browserHost,
  plugins,
  sessionProjects,
  loadUserSkillBody,
  activeUserSkills,
  disabledBuiltinSkills,
  pluginActiveInProject,
  currentNetworkProxy,
  sessionCollaboration,
  onAgentCompactionEnd: (sessionId) => {
    memoryExtractionService.onCompactionEnd(sessionId);
    conversationSummaryService.onCompactionEnd(sessionId);
  },
  onAgentTurnSettled: (sessionId) => {
    memoryExtractionService.onAgentEnd(sessionId);
    conversationSummaryService.onAgentEnd(sessionId);
    // One backfill step per settled turn: the queue is only offered while the
    // archive switch is on, and the daily budget still bounds it.
    void conversationSummaryService.backfillOnce().catch(() => undefined);
  },
  // A settled turn is also the point at which the app may go idle, so it arms
  // the curation pass; the timer itself only fires once nothing is running.
  onAgentTurnSettledCuration: () => memoryCurationService.scheduleIdle(),
  cancelMemoryExtraction: (sessionId) => {
    memoryExtractionService.cancel(sessionId);
    conversationSummaryService.cancel(sessionId);
    memoryCurationService.cancelPending();
  },
});
emitAgentEvent = sidecarRuntime.emitAgentEvent;
const { startSidecar } = sidecarRuntime;

const { startHost } = createHostRuntime({
  runtimeState,
  dataDir,
  logger,
  persistenceOutbox,
  activeToolCalls,
  activeToolCallKey,
  sessionProjects,
  plugins,
  userMcp,
  pluginActiveInProject,
  sendToRenderer,
  emitAgentEvent,
  togglePluginLauncher,
  finishTurn,
  isTurnDispatchable,
  finishApprovedExecution,
  activeTurns,
  approvedExecutionIdsBySession,
  claimedExecutionSessions,
  importLegacyScheduled,
  superviseRestart,
  isQuitting: () => mainState.quitting,
  ensureSystemProxyRelay,
  // The phone shows the same committed checklist the desktop dock does. The
  // bridge is created after this runtime exists, so it is read at call time
  // instead of captured here.
  onTodosChanged: (snapshot) => runtimeState.agentHostBridge?.agentHost.applyTodosChanged(snapshot),
});

runtimeLifecycle = createRuntimeLifecycle({
  runtimeState,
  dataDir,
  logger,
  sendToRenderer,
  startHost,
  startSidecar,
  drainApprovedPlanExecutions,
  applyNetworkProxyFromAppSettings,
  plugins,
  initializeWebhooks: () => webhooks.reconcile(),
  setCurrentWorkspacePath,
  rememberPluginScopes,
  refreshUserMcp,
  isQuitting: () => mainState.quitting,
  getDisplayLocale: () => applicationAppearanceState.updaterLocale,
});
const { bootHostStatus, bootBackends } = runtimeLifecycle;

let voiceServiceReference: ReturnType<typeof createVoiceService> | null = null;
const microphoneLeases = new MicrophoneLeaseRegistry(() => {
  const phase = voiceServiceReference?.getState().phase;
  return phase === "preparing" || phase === "starting" || phase === "listening" || phase === "transcribing" || phase === "cancelling";
});
const voiceService = createVoiceService(
  dataDir + "/voice-models",
  getMainWindow,
  (token) => microphoneLeases.acquire("dictation", token),
);
voiceServiceReference = voiceService;
// The docked call widget: a desktop-level window that shows the call chrome
// wherever the user put it and sends every action back to this window, which
// stays the Live Voice owner (media, microphone lease, work scope).
const liveVoiceWidget = createLiveVoiceWidget({
  getMainWindow,
  dataDir,
  safeOpenExternal,
  log: (message, data) => logger.app("diagnostics", "warn", message, data ? { data } : undefined),
});

const liveCallService = createLiveCallService({
  getHost,
  getMainWindow,
  getAgentHostBridge: () => mainState.agentHostBridge,
  getSidecar,
  getBackendRouter: () => startupState.backendRouter,
  getRemoteHosts: () => getActiveRemoteHostsBoot(),
  vendorOAuth,
  microphoneLeases,
  resolveAgentRuntimeLaunch: (sessionId, session, settings, overrides) => {
    if (!sessionLaunchRuntime) return Promise.reject(new Error("session launch runtime is not initialized"));
    return sessionLaunchRuntime.resolveAgentRuntimeLaunch(sessionId, session, settings, {
      ...overrides,
      mode: "agent",
    });
  },
  log: (level, message, data) => logger.app("provider", level, message, { data }),
  onCallView: (view) => liveVoiceWidget.publish(view),
});

function registerIpc() {
  return registerIpcHandlers({
    sessionCollaboration,
    getRuntimeState: () => runtimeState,
    taskChanges,
    generateFollowUpSuggestion,
    startBotGreeting: botHome.startGreeting,
    announceSessionTitleChanged: (sessionId) => void sessionChangeNotifier.titleChanged(sessionId),
    // The extractor's lifecycle is Main's: a deleted session and a switch that
    // went off both cancel the runs already waiting to start.
    cancelMemoryExtraction: (sessionId) => {
      memoryExtractionService.cancel(sessionId);
      conversationSummaryService.cancel(sessionId);
      memoryCurationService.cancelPending();
    },
    onLearnedMemorySettingsChanged: (settings) => {
      memoryExtractionService.onSettingsChanged(settings);
      conversationSummaryService.onSettingsChanged(settings);
      memoryCurationService.onSettingsChanged(settings);
    },
    // A task left the open list: the lesson extraction it owes runs now rather
    // than at the next poll.
    onTaskArchived: () => taskExperienceService.onArchive(),
    restartForStorage: () => {
      shutdownState.quitConfirmed = true;
      app.relaunch({ args: [...process.argv.slice(1).filter((arg) => arg !== "--pi-managed-storage"), "--pi-managed-storage"] });
      app.quit();
    },
    traySessions: applicationLifecycle!.traySessions,
    taskbarUnreadBadge: applicationLifecycle!.taskbarUnreadBadge,
    ipcMain,
    getMainWindow,
    getHost,
    getSidecar,
    getAgentHostBridge: () => mainState.agentHostBridge,
    getBackendRouter: () => startupState.backendRouter,
    getNotificationViewingSessionId: () => mainState.notificationViewingSessionId,
    setNotificationViewingSessionId: (sessionId: string | null) => {
      mainState.notificationViewingSessionId = sessionId;
    },
    getPluginLauncherWindow: () => mainState.pluginLauncherWindow,
    togglePluginLauncher,
    safeOpenExternal,
    updater,
    dataDir,
    activeTurns,
    completionNoticeTurns,
    isTurnDispatchable,
    sessionProjects,
    persistenceOutbox,
    logger,
    plugins,
    webhooks,
    speech,
    sessionCapabilityContext,
    enrichSession,
    acquireSessionOperation,
    beginTranscriptRewrite: eventPersistence.beginTranscriptRewrite,
    forgetTranscriptRewriteHistory: sessionCoordination.forgetTranscriptRewriteHistory,
    recordTurnStart,
    stripWinLongPrefix,
    normalizeSettings,
    validateSettingsWrite,
    testNetworkProxy,
    applyNetworkProxyFromAppSettings,
    currentNetworkProxy,
    applyApplicationMenuSettings,
    applyDeveloperMode,
    applyPreventScreenSleep,
    applyKeepAwakeWhileRunning,
    resolveEffectiveCommandShell,
    modelsDevCatalog,
    vendorOAuth,
    enrichProvider,
    listRuntimeProviders,
    enrichProviderList,
    bindingForModel,
    agentExtensions,
    activeUserSkills,
    pluginActiveInProject,
    getWorkPanelReservationWidth: () => mainState.requestedWorkPanelReservation,
    setWorkPanelReservationWidth: (width: number) => {
      mainState.requestedWorkPanelReservation = width;
    },
    setWorkPanelReservation: (state: WorkPanelReservationState) => {
      mainState.workPanelReservation = state;
    },
    getWorkPanelChatWidthSetter: () => mainState.setWorkPanelChatWidthForWindow,
    applyCloseBehavior,
    getCloseBehavior: () => mainState.closeBehavior,
    isMacosWindowTranslucent: () => mainState.macosWindowTranslucency,
    markMenuRendererReady,
    executeNativeMenuAction,
    scheduledRunsBySession,
    isQuitting: () => mainState.quitting,
    isDevelopmentBuild,
    browserHost,
    clipboardHistory,
    recordPastedClipboardFiles,
    currentWorkspacePath,
    setCurrentWorkspacePath,
    withGitBranch,
    activeTurnUsages,
    approvedExecutionIdsBySession,
    claimedExecutionSessions,
    resolveAgentRuntimeLaunch,
    finishTurn,
    lockAbortReason,
    finishApprovedExecution,
    dispatchApprovedPlan,
    dispatchExecutionForProposal,
    emitAgentEvent,
    userMcp,
    mcpOAuth,
    refreshUserMcp,
    describeError,
    activeUserSubagentDocuments,
    disabledBuiltinSubagents,
    disabledBuiltinSkills,
    pluginViews,
    pluginScopes,
    rememberPluginScopes,
    pluginPanels,
    getUpdaterLocale: () => mainState.updaterLocale,
    getPluginPanelTheme: () => mainState.pluginPanelTheme,
    isDeveloperMode: () => mainState.developerMode,
    sendToRenderer,
    voiceService,
    liveCallService,
    liveVoiceWidget,
  });
}

// Default hardening for every web contents Electron creates, applied before
// the owning surface can wire its own handlers (which replace these). A new
// window that forgets to set a window-open handler therefore denies popups
// and cannot attach a <webview> instead of inheriting Chromium's defaults.
app.on("web-contents-created", (_event, contents) => {
  contents.setWindowOpenHandler(() => ({ action: "deny" }));
  contents.on("will-attach-webview", (event) => {
    event.preventDefault();
  });
});

const liveLifecycleWindows = new WeakSet<BrowserWindow>();
app.on("browser-window-created", (_event, window) => {
  queueMicrotask(() => {
    if (getMainWindow() !== window || liveLifecycleWindows.has(window)) return;
    liveLifecycleWindows.add(window);
    const contentsId = window.webContents.id;
    window.on("hide", () => {
      void liveCallService.endForWebContents(contentsId, "window-hidden");
    });
    window.webContents.on("did-start-navigation", (_event, _url, _inPlace, isMainFrame) => {
      if (isMainFrame) void liveCallService.endForWebContents(contentsId, "window-navigated", true);
    });
    window.webContents.once("render-process-gone", () => {
      void liveCallService.endForWebContents(contentsId, "renderer-gone", true);
    });
    window.webContents.once("destroyed", () => {
      void liveCallService.endForWebContents(contentsId, "renderer-gone", true);
    });
  });
});
void app.whenReady().then(() => {
  installLiveMicrophonePermissionHandlers({
    targetSession: session.defaultSession,
    getMainWindow,
    hasReservation: (owner) => liveCallService.hasMicrophoneReservation(owner),
  });
  powerMonitor.on("suspend", () => void liveCallService.endForLifecycle("app-suspended"));
  powerMonitor.on("lock-screen", () => void liveCallService.endForLifecycle("app-suspended"));
  // Lesson extraction owed by a task archived before the last quit is drained
  // now; until then nothing had asked for it, and the service keeps looking once
  // a minute after that.
  taskExperienceService.start();
  taskInspectionService.start();
  // Whatever the last process left owed to a bot's ledger is delivered now, so a
  // question answered while the app was closed still reaches the bot. Every later
  // write queues another pass.
  botItems.drainMail();
});

// The widget is chrome for a call this window owns; it must never outlive the app.
app.once("will-quit", () => liveVoiceWidget.close());

registerApplicationStartup({
  hasSingleInstanceLock,
  state: startupState,
  dataDir,
  logger,
  updater,
  modelsDevCatalog,
  plugins,
  isSessionBusy,
  drainBotWake: () => botItems.drainMail(),
  getHost,
  getMainWindow,
  sendToRenderer,
  applyDevelopmentBranding,
  createTray,
  dispatchApplicationMenuCommand,
  dispatchNativeMenuAction,
  prewarmPluginLauncher,
  registerIpc,
  bootBackends: async () => {
    await bootBackends();
    await taskChanges.reconcileStages();
  },
  planUiProbe,
  applyApplicationMenuSettings,
  applyDeveloperMode,
  applyMacosWindowTranslucency,
  applyPreventScreenSleep,
  applyKeepAwakeWhileRunning,
  applyPluginLauncherShortcut,
  applyToggleWindowShortcut,
  ensureWindow,
  bootHostStatus,
  flushPendingApplicationMenuCommands,
  invokeSessionCollaboration: sessionCollaboration.invoke,
  onSessionQueueChange: () => {
    void sessionCollaboration.drain().catch((error: unknown) => {
      logger.app("runtime", "warn", "session callback drain failed", { data: String(error) });
    });
  },
});

registerShutdownHandlers({
  hasSingleInstanceLock,
  state: shutdownState,
  getHost,
  getSidecar,
  getMcpControl: () => mainState.mcpControl,
  finishTurn,
  lockAbortReason,
  getAgentHostBridge: () => mainState.agentHostBridge,
  activeTurns,
  persistenceOutbox,
  inflightCheckpointer,
  flushEventPersistence: eventPersistence.flush,
  pluginPanels,
  plugins,
  userMcp,
  mcpOAuth,
  browserHost,
  pluginViews,
  updater,
  logger,
  confirmQuitDialog,
  disposePowerSaveBlockers,
  disposePluginScheduler: pluginServices.disposePluginScheduler,
  disposeTaskExperience: () => taskExperienceService.dispose(),
  disposeTaskInspection: () => taskInspectionService.dispose(),
  liveCallService,
  disposeSystemProxyRelay,
  disposeMemoryExtraction: () => memoryExtractionService.dispose(),
  disposeConversationSummary: () => conversationSummaryService.dispose(),
  disposeMemoryCuration: () => memoryCurationService.dispose(),
});

registerApplicationActivation({
  restoreMainWindow,
  isQuitting: () => mainState.quitting,
  isApplicationBooted: () => applicationLifecycleState.applicationBooted,
  hasVisibleWindow,
});
