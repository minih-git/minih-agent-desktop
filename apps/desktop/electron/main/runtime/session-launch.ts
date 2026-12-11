import { join } from "node:path";
import {
  capabilitiesFromModelConfig,
  loadCustomSystemPrompt,
  loadInstructionChain,
  loadSubagentDefinitions,
  modelConfigWithBinding,
  optionalProviderHeaders,
  resolveSubagentProviders,
  type UserSubagentDocument,
} from "@minih-agent/agent-runtime";
import {
  type CommandShellCatalog,
  isActiveInProject,
  isCommandShellCatalog,
  isMinihRouterVendorKey,
  JEV_API_KEY_SECRET_REF,
  type LearnedMemoryIndex,
  type McpServerRecord,
  type Mode,
  type ModelBinding,
  type BotProfile,
  normalizeBotProfile,
  normalizeMode,
  rpcErrorCode,
  type Risk,
  type SessionThinkingLevel,
  ErrorCodes as SharedErrorCodes,
  type SubagentDefinition,
  type UserSkillRecord,
  type UserSubagentRecord,
} from "@minih-agent/shared";
import { getActiveRemoteHostsBoot } from "../bootstrap/remote-hosts";
import { builtinSkills } from "../builtin-skills";
import { resolveMinihRouterEndpoint } from "../ipc/minih-router-ipc";
import type { Logger } from "../logger";
import {
  catalogModelConfigFor,
  type ModelsDevCatalog,
} from "../models-dev-catalog";
import { OAUTH_AUTH_KIND, type VendorOAuth } from "../oauth";
import type { PluginRuntime } from "../plugin-runtime";
import { loadRemoteWorkspaceInstructions } from "../remote/remote-workspace-instructions.js";
import type { LoadedSkillDocument } from "../skill-document";
import type { UserMcpRuntime } from "../user-mcp";
import { resolveBotPersona, resolveTaskPersona, runtimeBotPersona } from "./bot-persona";
import type { RuntimeState } from "./context";
import { createRuntimeModelResolver } from "./model-resolution";
import type { RuntimeProvider } from "./provider-catalog";

const ErrorCodes = {
  ...SharedErrorCodes,
  COMMAND_SHELL_INVALID: "COMMAND_SHELL_INVALID",
  SHELL_NOT_FOUND: "SHELL_NOT_FOUND",
  PLAN_EXECUTION_INTERRUPTED: "PLAN_EXECUTION_INTERRUPTED",
  PLAN_PERMISSION_MODE_REQUIRED: "PLAN_PERMISSION_MODE_REQUIRED",
} as const;

export type SessionLaunchRuntimeDependencies = {
  runtimeState: RuntimeState;
  logger: Logger;
  userMcp: UserMcpRuntime;
  plugins: PluginRuntime;
  sessionProjects: Map<string, string | null>;
  dataDir: string;
  vendorOAuth: VendorOAuth;
  modelsDevCatalog: ModelsDevCatalog;
  getWorkspacePath: () => string | null;
  pluginActiveInProject: (
    pluginId: string,
    projectPath: string | null | undefined,
  ) => boolean;
  bindingForModel: (
    provider: Pick<RuntimeProvider, "models">,
    modelId: string,
  ) => ModelBinding | undefined;
  effectiveSubagentModelConfig: (
    provider: RuntimeProvider,
    modelId: string,
    catalogModelConfig: Parameters<typeof modelConfigWithBinding>[0],
  ) => {
    modelConfig: ReturnType<typeof modelConfigWithBinding>;
    capabilities: ReturnType<typeof capabilitiesFromModelConfig>;
  };
  normalizeThinkingLevel: (value: unknown) => SessionThinkingLevel;
  /**
   * A bot's home, composed for this launch (ADR bot-home-items-waits §2.2).
   *
   * It is injected because reading the folder is two host calls and this module
   * already owns enough of the launch; the state that remembers what a chat has
   * seen lives in `bot-home-state.ts`, which is the only thing that should
   * decide when a read may be skipped.
   */
  botHome?: {
    launchFor: (
      sessionId: string,
      name: string,
      definitionName?: string,
      shellAllowed?: boolean,
    ) => Promise<{ prompt: string; identity: string; shellAllowed: boolean }>;
  };
};

/** Resolve the employee definition a bot session runs as, from what the host stored. */
function botPersonaFor(
  session: { role?: string | null; botProfile?: unknown },
  definitions: readonly SubagentDefinition[],
) {
  const profile = normalizeBotProfile(session.botProfile);
  return resolveBotPersona(session.role ?? undefined, profile, definitions);
}

/**
 * The employee a task session belongs to, as a profile (employee mode 0.5
 * slice 6).
 *
 * A task's own row carries no profile — the definition is the employee's — so
 * this is the read that makes "a task runs as its role" possible. It is one
 * host call because `bot.*` is Main's alone, and an unavailable host is thrown
 * rather than treated as "no employee": a task that silently lost its role
 * would run with every tool the session has.
 */
async function employeeProfileOfTask(
  host:
    | { call: <T>(method: string, params?: Record<string, unknown>) => Promise<T> }
    | null
    | undefined,
  taskSessionId: string,
): Promise<{ profile: BotProfile | null; workerDefinition: string | null }> {
  if (!host) {
    throw new Error(
      "the host is unavailable, so the employee behind this task cannot be read",
    );
  }
  const result = await host.call<{
    employee?: { sessionId?: string; profile?: unknown; workerDefinition?: unknown } | null;
  }>("bot.forTaskSession", { sessionId: taskSessionId });
  return {
    profile: normalizeBotProfile(result?.employee?.profile),
    workerDefinition:
      typeof result?.employee?.workerDefinition === "string"
        ? result.employee.workerDefinition
        : null,
  };
}

export function createSessionLaunchRuntime({
  runtimeState,
  logger,
  userMcp,
  plugins,
  sessionProjects,
  dataDir,
  vendorOAuth,
  modelsDevCatalog,
  getWorkspacePath,
  pluginActiveInProject,
  bindingForModel,
  effectiveSubagentModelConfig,
  normalizeThinkingLevel,
  botHome,
}: SessionLaunchRuntimeDependencies) {
  const resolveRuntimeModel = createRuntimeModelResolver({
    runtimeState, vendorOAuth, modelsDevCatalog, bindingForModel, normalizeThinkingLevel,
  });
  const isHostUnavailable = (error: unknown): boolean =>
    rpcErrorCode(error) === ErrorCodes.HOST_UNAVAILABLE;
  async function refreshUserMcp(
    projectPath: string | null | undefined = getWorkspacePath(),
  ): Promise<McpServerRecord[]> {
    // A dead transport is expected during shutdown and between supervised
    // restarts, and it rejects every call — warning about it would file the
    // routine case under the same log line as a registry that cannot be read.
    // The guard skips the calls that have not started; the catch covers the ones
    // already in flight when the transport closed.
    if (!runtimeState.host?.isAvailable()) return [];
    try {
      const result = await runtimeState.host!.call<{ servers: McpServerRecord[] }>("mcp.active", {
        projectPath: projectPath ?? null,
      });
      const servers = result.servers ?? [];
      userMcp.setRecords(servers);
      return servers;
    } catch (error) {
      if (!isHostUnavailable(error)) {
        logger.app("plugin", "warn", "mcp active list failed", { data: String(error) });
      }
      return [];
    }
  }

  /** The user's own skills, filtered to the ones a session on this project sees. */
  async function activeUserSkills(
    projectPath: string | undefined,
  ): Promise<UserSkillRecord[]> {
    if (!runtimeState.host?.isAvailable()) return [];
    try {
      const result = await runtimeState.host!.call<{ skills: UserSkillRecord[] }>("skills.active", {
        projectPath: projectPath ?? null,
      });
      return result.skills ?? [];
    } catch (error) {
      if (!isHostUnavailable(error)) {
        logger.app("plugin", "warn", "skills list failed", { data: String(error) });
      }
      return [];
    }
  }

  /**
   * The user's own subagent definitions, filtered to the ones a session on this
   * project sees, as documents the runtime can parse (D202).
   *
   * host-core owns the registry and the activation scope; the document text is
   * read here because this is where the other two definition sources are read
   * too, so all three reach `loadSubagentDefinitions` in the same shape.
   */
  async function activeUserSubagentDocuments(
    projectPath: string | undefined,
  ): Promise<UserSubagentDocument[]> {
    if (!runtimeState.host?.isAvailable()) return [];
    let records: UserSubagentRecord[] = [];
    try {
      const result = await runtimeState.host!.call<{ subagents: UserSubagentRecord[] }>(
        "agents.active",
        { projectPath: projectPath ?? null },
      );
      records = result.subagents ?? [];
    } catch (error) {
      if (!isHostUnavailable(error)) {
        logger.app("plugin", "warn", "subagent list failed", { data: String(error) });
      }
      return [];
    }
    const documents: UserSubagentDocument[] = [];
    const { readFile } = await import("node:fs/promises");
    for (const record of records) {
      try {
        documents.push({
          id: record.id,
          document: await readFile(record.path, "utf8"),
          filePath: record.path,
        });
      } catch (error) {
        // A document deleted behind the registry's back is one lost delegate,
        // never a lost turn.
        logger.app("plugin", "warn", "subagent document unreadable", {
          data: { id: record.id, error: String(error) },
        });
      }
    }
    return documents;
  }

  /**
   * Handles whose shipped definition the user turned off (D202 activation for
   * builtins, which are constants and so have no document to scan).
   *
   * host-core owns the state. An unavailable host, or a failed read, contributes
   * no exclusions: losing a delegate the user kept is worse than offering one
   * they switched off.
   */
  async function disabledBuiltinSubagents(): Promise<string[]> {
    if (!runtimeState.host?.isAvailable()) return [];
    try {
      const result = await runtimeState.host!.call<{ disabled: string[] }>(
        "agents.disabledBuiltins",
      );
      return result.disabled ?? [];
    } catch (error) {
      if (!isHostUnavailable(error)) {
        logger.app("plugin", "warn", "builtin subagent state failed", {
          data: String(error),
        });
      }
      return [];
    }
  }

  /**
   * The delegates a project currently offers.
   *
   * One reader for both questions that depend on it: what `Task` may delegate
   * to, and which role a new session may act in (ADR
   * session-create-model-and-role). A builtin the user switched off is dropped
   * here, so it is neither a delegate nor a role.
   *
   * `instructionRoot` is the launch's local instruction root: a remote workspace
   * has none, because project files that merely share the remote path must never
   * be scanned on this machine. `~/.agents/subagents` itself is global, so only
   * the user-document read is project-scoped.
   */
  async function loadProjectSubagentCatalog(
    projectPath: string | undefined,
    instructionRoot: string | undefined,
  ) {
    return loadSubagentDefinitions(instructionRoot, {
      userDocuments: await activeUserSubagentDocuments(projectPath),
      disabledBuiltins: await disabledBuiltinSubagents(),
    });
  }

  /** Built-in skill activation is host-owned and defaults on. */
  async function disabledBuiltinSkills(): Promise<string[]> {
    if (!runtimeState.host?.isAvailable()) {
      throw new Error("host unavailable while reading built-in skill activation");
    }
    try {
      const result = await runtimeState.host!.call<{ disabled: string[] }>(
        "skills.disabledBuiltins",
      );
      return result.disabled ?? [];
    } catch (error) {
      if (!isHostUnavailable(error)) {
        logger.app("plugin", "warn", "builtin skill state failed", {
          data: String(error),
        });
      }
      throw error;
    }
  }

  /**
   * Load one of the user's own skill documents by id, or `null` if there is no
   * such skill — so the caller can fall through to the plugin catalog.
   *
   * The scope check is repeated here rather than trusted from the catalog: a
   * session can outlive the prompt that listed the skill, and re-scoping a skill
   * mid-session should take effect immediately.
   */
  async function loadUserSkillBody(
    id: string,
    projectPath: string | null,
  ): Promise<LoadedSkillDocument | null> {
    if (!runtimeState.host || id.includes("/")) return null;
    const result = await runtimeState.host!.call<{
      skill: UserSkillRecord | null;
      body: string | null;
    }>("skills.read", { id, projectPath });
    const skill = result.skill;
    if (!skill || typeof result.body !== "string") return null;
    if (!isActiveInProject(skill, projectPath)) {
      throw new Error(`skill "${id}" is not enabled for this project`);
    }
    return { id: skill.id, name: skill.name, body: result.body, location: skill.path };
  }

  async function resolveEffectiveCommandShell(): Promise<CommandShellCatalog> {
    if (!runtimeState.host) throw new Error("host unavailable");
    const catalog = await runtimeState.host!.call<CommandShellCatalog>("commandShells.list");
    if (!isCommandShellCatalog(catalog)) {
      throw Object.assign(new Error("Host returned an invalid command shell catalog"), {
        errorCode: ErrorCodes.COMMAND_SHELL_INVALID,
      });
    }
    if (!catalog.effective || !catalog.effective.available) {
      throw Object.assign(
        new Error("No available command shell is configured for this session"),
        { errorCode: ErrorCodes.SHELL_NOT_FOUND },
      );
    }
    return catalog;
  }

  /**
   * The worktree root of an isolated session, resolved by host-core from its
   * own registry; `undefined` for every other session. A missing worktree
   * fails the launch instead of silently falling back to the main checkout.
   */
  async function isolatedWorkspaceRoot(
    sessionId: string,
    session: { worktree?: unknown } | null | undefined,
  ): Promise<string | undefined> {
    if (!session?.worktree) return undefined;
    if (!runtimeState.host) throw new Error("host unavailable");
    const result = await runtimeState.host.call<{ path?: string }>("worktree.location", {
      sessionId,
    });
    const root = typeof result.path === "string" ? result.path.trim() : "";
    if (!root) throw new Error("isolated worktree location unavailable");
    return root;
  }

  async function resolveAgentRuntimeLaunch(
    sessionId: string,
    session: any,
    settings: any,
    overrides: {
      mode?: Mode;
      turnId?: string;
      providerId?: string;
      modelId?: string;
      thinkingLevel?: SessionThinkingLevel;
    } = {},
  ) {
    if (!runtimeState.host) throw new Error("host unavailable");
    const remoteWorkspace = session.remoteWorkspace as { hostKey: string; path: string } | undefined;
    const remoteBoot = remoteWorkspace ? getActiveRemoteHostsBoot() : null;
    if (remoteWorkspace && !remoteBoot) throw new Error("remote host unavailable");
    const commandShell = remoteWorkspace
      ? await remoteBoot!.workspaceCommandShell(remoteWorkspace.hostKey)
      : (await resolveEffectiveCommandShell()).effective!;
    const { provider, modelId, thinkingLevel, providers } = await resolveRuntimeModel(
      session, settings, overrides,
    );
    const projectPath =
      typeof session.projectPath === "string" && session.projectPath.trim()
        ? session.projectPath.trim()
        : undefined;
    const localInstructionRoot = remoteWorkspace ? undefined : projectPath;
    // ADR 0329: an isolated session reads and writes files in its worktree.
    // `projectPath` stays the project identity (memory, skills, plugins, MCP,
    // subagents, group context); only files follow `workspaceRoot`. Remote
    // workspaces are never isolated.
    const workspaceRoot = remoteWorkspace
      ? undefined
      : await isolatedWorkspaceRoot(sessionId, session);
    let projectInstructions = await loadInstructionChain(
      remoteWorkspace ? undefined : (workspaceRoot ?? projectPath),
    );
    if (remoteWorkspace) {
      projectInstructions = await loadRemoteWorkspaceInstructions(
        remoteBoot!.workspaceFiles, remoteWorkspace, projectInstructions,
      );
    }
    // pi-compatible SYSTEM.md / APPEND_SYSTEM.md (issue #542): resolved once
    // per launch; a change retires the runtime through the reuse match.
    const customSystemPrompt = await loadCustomSystemPrompt(localInstructionRoot);
    // The binding's own instruction block: it belongs to the model this launch
    // resolved to, so a model switch on the same provider row swaps it (or
    // drops it) instead of keeping the previous model's rules.
    // `provider` above is the resolved request binding and carries no model
    // list, so the saved row is what names the model's own instructions.
    const configuredRow = (providers.providers ?? []).find(
      (row) => row.id === provider.id,
    );
    const modelSystemPrompt = configuredRow
      ? bindingForModel(configuredRow, modelId)?.systemPrompt
      : undefined;
    let projectMemory: string | undefined;
    if (projectPath) {
      try {
        const result = await runtimeState.host!.call<{
          context?: {
            roots?: Array<{ path?: string }>;
            instructions?: string;
            memory?: { content?: string };
          } | null;
        }>("project.group.context", { path: projectPath });
        const groupRoots = result.context?.roots ?? [];
        // An isolated session's root is its worktree; the group's other roots
        // are outside it and are not advertised (ADR 0329).
        const groupRootGuide = !workspaceRoot && groupRoots.length > 1
          ? [
              `Primary root: ${groupRoots[0]?.path ?? projectPath}`,
              ...groupRoots.slice(1).map((root) => `Additional root: ${root.path}`),
              "Use an absolute path when reading or editing an additional root.",
            ].join("\n")
          : "";
        const groupInstructions = result.context?.instructions?.trim();
        if (groupRootGuide || groupInstructions) {
          projectInstructions = {
            entries: [
              ...(projectInstructions?.entries ?? []),
              ...(groupRootGuide
                ? [{ source: "ChatGPT Project folders", content: groupRootGuide }]
                : []),
              ...(groupInstructions
                ? [{ source: "ChatGPT Project instructions", content: groupInstructions }]
                : []),
            ],
          };
        }
        const groupMemory = result.context?.memory?.content?.trim();
        if (groupMemory) projectMemory = groupMemory;
        if (!result.context) {
          const legacy = await runtimeState.host!.call<{
            memory?: { content?: string };
          }>("project.memory.get", { path: projectPath });
          const content = legacy.memory?.content?.trim();
          if (content) projectMemory = content;
        }
      } catch {
        // Project context is best effort; it must never prevent a session launch.
        try {
          const legacy = await runtimeState.host!.call<{
            memory?: { content?: string };
          }>("project.memory.get", { path: projectPath });
          const content = legacy.memory?.content?.trim();
          if (content) projectMemory = content;
        } catch {
          // Legacy memory is also best effort.
        }
      }
    }
    // Learned memory (ADR agent-long-term-memory): the host returns a bounded,
    // ordered index of the entries this session may read — its project scope
    // plus the user scope, or the user scope alone when the session has no
    // project. It is captured once per launch — the runtime freezes it and
    // never rebuilds a prompt from a later write — and it is best effort: a
    // failing read degrades to no index and must never prevent a launch. The
    // Learned memory (ADR agent-long-term-memory): the host returns a bounded,
    // ordered index of the entries this session may read — its project scope,
    // the user scope, and, when it is one of an employee's tasks, that
    // employee's lessons in their own section (0.5 slice 5). It is captured once
    // per launch — the runtime freezes it and never rebuilds a prompt from a
    // later write — and it is best effort: a failing read degrades to no index
    // and must never prevent a launch. The portable read switch hides the index
    // and both recall tools without deleting anything.
    const learnedMemoryRead = settings.learnedMemoryRead !== false;
    let learnedMemoryIndex: LearnedMemoryIndex | undefined;
    if (learnedMemoryRead) {
      try {
        // The host resolves the scopes from the session itself: a project path
        // alone cannot say whose task this is.
        const result = await runtimeState.host!.call<{ index?: LearnedMemoryIndex }>(
          "memory.index",
          { sessionId },
        );
        if (
          result.index &&
          (result.index.entries.length > 0 || (result.index.lessons?.length ?? 0) > 0)
        ) {
          learnedMemoryIndex = result.index;
        }
      } catch (error) {
        // Only the stable error code is logged: a memory read never puts entry
        // text or host internals into the log.
        const code = rpcErrorCode(error);
        logger.app("session", "warn", "learned memory index unavailable", {
          sessionId,
          data: typeof code === "string" && code ? code : "UNAVAILABLE",
        });
      }
    }
    sessionProjects.set(sessionId, projectPath ?? null);
    // Everything below is filtered by activation scope: a plugin, MCP server or
    // skill limited to certain projects must be invisible to a session on any
    // other one — not merely refused when called, since a tool the model can see
    // is a tool it will try.
    const userSkills = await activeUserSkills(projectPath);
    await refreshUserMcp(projectPath);
    const userMcpTools = await userMcp.toolsForProject(projectPath ?? null);
    // Skill catalog (D174): only id/name/description cross to the sidecar; the
    // document body is fetched on demand through the local `Skill` tool. Host
    // skills come first so a plugin's entry reads as a refinement of them, and
    // the user's own skills come last so they win a name clash in the model's
    // reading order.
    const pluginSkills = [
      ...builtinSkills({
        workspacePath: projectPath,
        pluginPaths: plugins.listLoaded().map((loaded) => loaded.path),
        disabledIds: await disabledBuiltinSkills(),
      }),
      ...plugins
        .getSkills()
        .filter((skill) => pluginActiveInProject(skill.pluginId, projectPath))
        .map((skill) => ({
          id: skill.id,
          name: skill.name,
          description: skill.description,
        })),
      ...userSkills.map((skill) => ({
        id: skill.id,
        name: skill.name,
        description: skill.description,
      })),
    ];
    // Subagents (ADR 0062): definitions are re-read per launch so editing
    // `~/.agents/subagents` or the registry takes effect on the next prompt, and every
    // pinned model is resolved here because credentials and the models.dev catalog
    // live on this side. The user's own definitions (D202) are scope-filtered like the
    // skills above; a delegate the model can see is one it will try to call.
    const subagentCatalog = await loadProjectSubagentCatalog(projectPath, localInstructionRoot);
    // A task runs as the role that owns it (employee mode 0.5 slice 6): the
    // definition is the employee's, read through the task row, because a task
    // session has no profile of its own. A failed read is not "no persona":
    // that would run the task with every tool the session has, which is exactly
    // the permission bug the definition exists to prevent.
    const taskOwner =
      session.role === "task"
        ? await employeeProfileOfTask(runtimeState.host, sessionId)
        : { profile: null, workerDefinition: null };
    const personaResolution =
      session.role === "task"
        ? resolveTaskPersona(
            taskOwner.profile,
            subagentCatalog.definitions,
            // The role a dispatch named, read from the task row: an item's worker
            // runs the definition the bot asked for, not necessarily the bot's own.
            taskOwner.workerDefinition,
          )
        : botPersonaFor(session, subagentCatalog.definitions);
    const botPersona = runtimeBotPersona(personaResolution);
    // A bot's own folder. `role: "bot"` is what makes a session a Home Chat, and
    // it is the only kind that gets one: a task session belongs to an employee
    // rather than being one, so it must never compose its owner's preamble.
    //
    // A failed read refuses the launch. Running a bot without its SOUL.md would
    // put a stranger behind its name, which is the same failure the missing
    // definition rule already refuses.
    const botHomeProfile = session.role === "bot" ? normalizeBotProfile(session.botProfile) : null;
    const botHomeLaunch =
      botHome && botHomeProfile
        ? await botHome.launchFor(
            sessionId,
            botHomeProfile.name,
            personaResolution.kind === "resolved"
              ? personaResolution.definition.name
              : undefined,
            botHomeProfile.allowShell === true,
          )
        : null;
    const subagentBindings = await resolveSubagentProviders({
      definitions: subagentCatalog.definitions,
      providers: providers.providers,
      getSecret: async (id: string) =>
        (await runtimeState.host!.call<{ value?: string }>("providers.getSecret", { id })).value,
      resolveVendorBinding: (pinned, pinnedModelId) =>
        vendorOAuth.bindingFor(pinned.id, pinnedModelId),
      resolveModel: async (pinned, pinnedModelId) => {
        const configuredProvider = providers.providers.find(
          (candidate) => candidate.id === pinned.id,
        );
        // A per-model wire protocol override outranks the row's global style.
        const pinnedStyle =
          configuredProvider &&
          bindingForModel(configuredProvider, pinnedModelId)?.apiStyle;
        const catalogModelConfig = catalogModelConfigFor(modelsDevCatalog, {
          providerId: pinned.id,
          vendorKey: pinned.vendorKey,
          baseUrl: pinned.baseUrl,
          apiStyle: pinnedStyle ?? pinned.apiStyle,
          modelId: pinnedModelId,
        });
        return configuredProvider
          ? effectiveSubagentModelConfig(
              configuredProvider,
              pinnedModelId,
              catalogModelConfig,
            )
          : {
              modelConfig: catalogModelConfig,
              capabilities: capabilitiesFromModelConfig(catalogModelConfig),
            };
      },
    });
    // Delegation model catalog: every model binding flagged
    // `availableForSubagents` is pre-resolved so the system prompt can list
    // them and the parent agent can pass them to `Task.model` without an
    // extra RPC round-trip. Statically pinned entries from definitions take
    // precedence — they were resolved above with stricter diagnostics.
    const subagentModelKeys: string[] = [];
    for (const row of providers.providers) {
      if (!row.enabled) continue;
      for (const binding of row.models ?? []) {
        if (!binding.availableForSubagents) continue;
        let key = `${row.vendorKey ?? row.name}/${binding.id}`;
        // Two provider rows can share a vendor alias. Opting in one row must
        // not authorize the credential-bearing pin resolved from another row.
        if (subagentBindings.providers[key]?.id && subagentBindings.providers[key].id !== row.id) {
          key = `${row.id}/${binding.id}`;
        }
        if (subagentBindings.providers[key]) {
          subagentModelKeys.push(key);
          continue; // already resolved, and independently opted in
        }
        const isVendorAccount = row.authKind === OAUTH_AUTH_KIND;
        let apiKey = "";
        if (!isVendorAccount && row.authKind !== "none") {
          try {
            apiKey =
              (
                await runtimeState.host!.call<{ value?: string }>("providers.getSecret", {
                  id: row.id,
                })
              ).value ?? "";
          } catch {
            continue; // skip if secret unavailable
          }
          if (!apiKey) continue;
        }
        let catalogModelConfig: Parameters<typeof modelConfigWithBinding>[0];
        // Same precedence as the main session: vendor binding, then a per-model
        // override on the row, then the row's global style.
        const bindingApiStyle = binding.apiStyle;
        if (isVendorAccount) {
          const vb = await vendorOAuth.bindingFor(row.id, binding.id);
          if (!vb) continue;
          catalogModelConfig =
            vb.modelConfig ?? catalogModelConfigFor(modelsDevCatalog, {
              providerId: row.id,
            vendorKey: row.vendorKey,
              baseUrl: vb.baseUrl ?? row.baseUrl,
              apiStyle: vb.apiStyle ?? bindingApiStyle ?? row.apiStyle,
              modelId: binding.id,
            });
        } else {
          catalogModelConfig = catalogModelConfigFor(modelsDevCatalog, {
            providerId: row.id,
            vendorKey: row.vendorKey,
            baseUrl: row.baseUrl,
            apiStyle: bindingApiStyle ?? row.apiStyle,
            modelId: binding.id,
          });
        }
        const effective = effectiveSubagentModelConfig(
          row,
          binding.id,
          catalogModelConfig,
        );
        const mc = effective.modelConfig;
        const caps = effective.capabilities;
        subagentBindings.providers[key] = {
          id: row.id,
          name: row.name,
          ...(row.vendorKey ? { vendorKey: row.vendorKey } : {}),
          ...(row.baseUrl ? { baseUrl: row.baseUrl } : {}),
          modelId: binding.id,
          apiKey,
          ...(row.authKind ? { authKind: row.authKind } : {}),
          ...(bindingApiStyle
            ? { apiStyle: bindingApiStyle }
            : row.apiStyle
              ? { apiStyle: row.apiStyle }
              : {}),
          ...optionalProviderHeaders(row.headers),
          supportsReasoning: caps.supportsReasoning,
          supportedThinkingLevels: [...caps.supportedThinkingLevels],
          ...(mc ? { modelConfig: mc } : {}),
        };
        subagentModelKeys.push(key);
      }
    }

    const subagentDiagnostics = [
      ...subagentCatalog.diagnostics,
      ...subagentBindings.diagnostics,
    ];
    if (subagentDiagnostics.length > 0) {
      logger.app("session", "warn", "subagent definitions have problems", {
        sessionId,
        data: { diagnostics: subagentDiagnostics },
      });
    }
    // Bind the vendor-account rows this turn is allowed to sign requests with:
    // the session's own provider plus any row a pinned subagent resolved to. The
    // sidecar may then ask main for request auth, but only for a row named here,
    // and the set is rewritten on every launch.
    runtimeState.sidecar?.setVendorAuthBindings(
      sessionId,
      [
        provider.id,
        ...Object.values(subagentBindings.providers).map((binding) => binding.id),
      ]
        .map((id) => providers.providers.find((row) => row.id === id))
        .flatMap((row) =>
          row?.authKind === OAUTH_AUTH_KIND
            ? [{ providerId: row.id }]
            : [],
        ),
    );
    const mode = normalizeMode(
      overrides.mode ?? session.mode ?? settings.defaultMode ?? "agent",
    );
    let jevApiKey: string | undefined;
    if (mode === "agent" && settings.jevEnabled === true) {
      try {
        const saved = await runtimeState.host!.call<{ value?: string | null }>(
          "secrets.getForRuntime",
          { secretRef: JEV_API_KEY_SECRET_REF },
        );
        if (typeof saved.value === "string" && saved.value.trim().length > 0) {
          jevApiKey = saved.value;
        }
      } catch {
        logger.app("session", "warn", "Jev API key could not be loaded", {
          sessionId,
        });
      }
    }
    for (const [subagentKey, subagentProvider] of Object.entries(subagentBindings.providers)) {
      if (!isMinihRouterVendorKey(subagentProvider.vendorKey)) continue;
      const resolvedSubagentEndpoint = await resolveMinihRouterEndpoint(
        runtimeState.host,
        subagentProvider.baseUrl,
      );
      if (resolvedSubagentEndpoint.activeBaseUrl) {
        subagentBindings.providers[subagentKey] = {
          ...subagentProvider,
          baseUrl: resolvedSubagentEndpoint.activeBaseUrl,
          ...(resolvedSubagentEndpoint.fallbackBaseUrl
            ? { fallbackBaseUrl: resolvedSubagentEndpoint.fallbackBaseUrl }
            : {}),
          ...(subagentProvider.modelConfig
            ? {
                modelConfig: {
                  ...subagentProvider.modelConfig,
                  baseUrl: resolvedSubagentEndpoint.activeBaseUrl,
                },
              }
            : {}),
        };
      }
    }
    return {
      providerId: provider.id,
      modelId,
      projectPath,
      workspaceRoot,
      sidecarParams: {
        sessionId,
        mode,
        ...(overrides.turnId ? { turnId: overrides.turnId } : {}),
        thinkingLevel,
        infiniteProviderRetry: settings.infiniteProviderRetry === true,
        // Which model summarizes context (D691). Only the choice crosses here:
        // the runtime asks this process for that binding's credential when a
        // compaction actually needs it, so no second provider's key rides on
        // every launch.
        compactionModel: settings.compactionModel ?? undefined,
        ...(jevApiKey ? { jevApiKey } : {}),
        commandShell,
        scratchDir: join(dataDir, "scratch", sessionId),
        attachmentsDir: join(dataDir, "attachments"),
        projectPath,
        ...(remoteWorkspace ? { remoteWorkspace } : {}),
        ...(workspaceRoot ? { workspaceRoot } : {}),
        customSystemPrompt,
        ...(modelSystemPrompt ? { modelSystemPrompt } : {}),
        projectInstructions,
        projectMemory,
        ...(learnedMemoryIndex ? { learnedMemoryIndex } : {}),
        learnedMemoryRead,
        provider,
        pluginTools: [
          ...plugins
            .getTools()
            .filter((tool) => pluginActiveInProject(tool.pluginId, projectPath))
            .map((tool) => ({
              name: tool.fullName,
              description: tool.description,
              parameters: tool.schema ?? { type: "object", properties: {} },
              ...(tool.risk === "low" || tool.risk === "medium" || tool.risk === "high"
                ? { risk: tool.risk as Risk }
                : {}),
              // Plan-safe action list is forwarded to host-core so it can
              // admit the tool in Plan/Goal modes (ADR 0211).
              ...(tool.planSafeActions && tool.planSafeActions.length > 0
                ? { planSafeActions: tool.planSafeActions }
                : {}),
            })),
          ...userMcpTools.map((tool) => ({
            name: tool.fullName,
            mcpServerId: tool.serverId,
            description: tool.description,
            parameters: tool.schema ?? { type: "object", properties: {} },
          })),
        ],
        // Plugin skills (D174): only the catalog crosses to the sidecar; the
        // document body is fetched on demand through the local `Skill` tool.
        pluginSkills,
        // Trusted extensions enabled for this project (spec 16 §3.2). The set
        // is part of the runtime match, so a toggle retires the runtime.
        trustedExtensions: plugins
          .getAgentExtensions()
          .filter((extension) => pluginActiveInProject(extension.pluginId, projectPath))
          .map((extension) => ({
            id: extension.id,
            entry: extension.entry,
            label: extension.pluginName,
            source: "plugin" as const,
            root: extension.root,
          })),
        subagents: subagentCatalog.definitions,
        // The delegate role this session acts in (ADR
        // session-create-model-and-role). The runtime resolves the handle against
        // the catalog above on every turn, so deleting or switching off the
        // definition simply stops adding the role section.
        ...(session.agentName ? { agentRoleName: session.agentName } : {}),
        // An employee runs as its definition (ADR bot-sessions-and-steward §2):
        // the definition's prompt and its tool ceiling replace the session's
        // default capability set. A named definition that does not resolve is
        // handed over as missing so the turn fails instead of widening.
        ...(botPersona ? { botPersona } : {}),
        // The bot's home: its preamble is standing context, and its identity is
        // what retires a warm runtime when the soul or the name changed.
        ...(botHomeLaunch ? { botHome: botHomeLaunch } : {}),
        // A task's own session may say it is stuck (employee mode 0.5 slice 4a).
        // The role is Main's to read: the runtime never sees a session's role, and
        // the tool it unlocks writes the task row on the host.
        ...(session.role === "task" ? { taskReporter: true } : {}),
        subagentProviders: subagentBindings.providers,
        subagentModelKeys,
      },
    };
  }

  return {
    refreshUserMcp,
    activeUserSkills,
    activeUserSubagentDocuments,
    disabledBuiltinSubagents,
    disabledBuiltinSkills,
    loadUserSkillBody,
    resolveEffectiveCommandShell,
    resolveRuntimeModel,
    resolveAgentRuntimeLaunch,
    // The role catalog `SessionCreate({ agent })` validates against. Only the
    // user-document read is project-scoped; the definition directory is global.
    resolveSessionAgentDefinitions: async (projectPath: string | undefined) =>
      (await loadProjectSubagentCatalog(projectPath, projectPath)).definitions,
  };
}
