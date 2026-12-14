import {
  useEffect,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
} from "react";
import { isRemoteSession } from "../lib/remote-session-safety";
import { normalizeProjectPath } from "../lib/sidebar-session-groups";
import { sideNotesWorkPanelTab } from "../lib/work-panel-tabs";
import {
  KEYBOARD_SHORTCUTS,
  MAX_SESSION_TITLE_LENGTH,
  isTaskInterrupted,
  keybindingDisplayParts,
  projectDisplayName,
  resolveKeybinding,
  soulPurpose,
  type ShortcutPlatform,
} from "@minih-agent/shared";
import { useTranslation } from "react-i18next";
import { useAppStore } from "../stores/app-store";
import {
  scheduledReturnFor,
  scheduledReturnUsesHistory,
} from "../features/scheduled/scheduled-return";
import {
  IconChat,
  IconChevronLeft,
  IconFolder,
  IconSidebar,
  IconNewSession,
  IconSearch,
} from "./icons";
import { Button, Input, TooltipButton } from "./ui";
import { SessionOriginBreadcrumb } from "./SessionOriginBreadcrumb";
import { useBots } from "../features/bots/use-bots";
import { useBotHome } from "../features/bots/use-bot-home";
import { api } from "../lib/api";
import { botInitials } from "../features/bots/bot-status";
import { useTasks } from "../features/bots/use-tasks";
import { taskStageLabelKey } from "../features/bots/bot-task-stage";
import { taskStatusTone } from "../features/bots/bot-status";
import { taskRepoName } from "../features/bots/BotTaskList";
import { TaskRestartButton } from "../features/bots/TaskRestartButton";
import { TaskWorkspaceStatus } from "../features/bots/TaskWorkspaceStatus";
import { TaskArchiveButton } from "../features/bots/TaskArchiveButton";


function isDefaultSessionTitle(title?: string | null) {
  const trimmed = (title || "").trim().toLowerCase();
  if (!trimmed) return true;
  return ["new task", "new chat", "新建任务", "新对话"].includes(trimmed);
}

export function ConversationTopbar({
  sidebarCollapsed,
  workPanelOpen,
  onToggleSidebar,
  onNewTask,
  onOpenSearch,
}: {
  sidebarCollapsed: boolean;
  workPanelOpen: boolean;
  onToggleSidebar: () => void;
  onNewTask: () => void;
  onOpenSearch: () => void;
}) {
  const { t } = useTranslation();
  const activeSessionId = useAppStore((s) => s.activeSessionId);
  const sessions = useAppStore((s) => s.sessions);
  const workspace = useAppStore((s) => s.workspace);
  const projectMeta = useAppStore((s) => s.projectMeta);
  const renameSession = useAppStore((s) => s.renameSession);
  const showToast = useAppStore((s) => s.showToast);
  const keybindings = useAppStore((s) => s.settings?.keybindings);
  const navStack = useAppStore((s) => s.navStack);
  const navIndex = useAppStore((s) => s.navIndex);
  const navBack = useAppStore((s) => s.navBack);
  const setPage = useAppStore((s) => s.setPage);
  const activeWorkPanelTabId = useAppStore((s) => s.activeWorkPanelTabId);
  const openWorkPanelTab = useAppStore((s) => s.openWorkPanelTab);
  const platform = (
    typeof window === "undefined" ? "darwin" : window.minihAgent?.platform ?? "darwin"
  ) as ShortcutPlatform;
  const newTaskShortcut = KEYBOARD_SHORTCUTS.find(
    (shortcut) => shortcut.id === "newTask",
  );
  const searchShortcut = KEYBOARD_SHORTCUTS.find(
    (shortcut) => shortcut.id === "openSearch",
  );
  const newTaskBinding = newTaskShortcut
    ? resolveKeybinding(newTaskShortcut, keybindings, platform)
    : null;
  const searchBinding = searchShortcut
    ? resolveKeybinding(searchShortcut, keybindings, platform)
    : null;
  const newTaskShortcutLabel = keybindingDisplayParts(newTaskBinding, platform).join(
    platform === "darwin" ? "" : "+",
  );
  const searchShortcutLabel = keybindingDisplayParts(searchBinding, platform).join(
    platform === "darwin" ? "" : "+",
  );
  const newTaskTooltip = newTaskShortcutLabel
    ? t("nav.actionWithShortcut", {
        action: t("nav.newTask"),
        shortcut: newTaskShortcutLabel,
      })
    : t("nav.newTask");
  const searchTooltip = searchShortcutLabel
    ? t("nav.actionWithShortcut", {
        action: t("nav.search"),
        shortcut: searchShortcutLabel,
      })
    : t("nav.search");

  const activeSession = sessions.find((session) => session.id === activeSessionId);
  // A task session's header answers "whose work is this, where, and who is
  // holding it" (ADR bot-sessions-and-steward §7, prototype ③). The task row is
  // the authority; the session only says it is one.
  const isTaskSession = activeSession?.role === "task";
  // Every task, not one employee's: the header asks "which task is this
  // session", which a per-employee read cannot answer.
  const taskState = useTasks(null, { includeArchived: true });
  const task = isTaskSession
    ? taskState.tasks.find((row) => row.sessionId === activeSessionId)
    : undefined;
  // A bot's own session is its Home Chat (ADR bot-home-items-waits §5): the
  // header names the bot, shows the first line of its SOUL.md, and offers the
  // two things a person does from here — open the profile, or start over.
  const botSession = activeSession?.role === "bot";
  const bots = useBots();
  const homeBot = botSession
    ? bots.bots.find((bot) => bot.sessionId === activeSessionId)
    : undefined;
  const home = useBotHome(botSession ? activeSessionId : null);
  const [restarting, setRestarting] = useState(false);
  const setBotProfile = useAppStore((s) => s.setBotProfile);
  const purpose = home.snapshot ? soulPurpose(home.snapshot.soul) : "";
  const restart = async () => {
    if (!activeSessionId) return;
    setRestarting(true);
    try {
      // Starting over keeps the conversation and discards its context: the next
      // turn re-reads SOUL.md and MEMORY.md through the same launch every turn
      // uses, so nothing has to be re-created for the bot to know itself again.
      await api.compact({ sessionId: activeSessionId });
    } catch (error) {
      showToast(error instanceof Error ? error.message : String(error), { variant: "error" });
    } finally {
      setRestarting(false);
    }
  };
  // The task's origin chip names the steward by its current name, which is the
  // employee's own profile name — not a word this build wrote down.
  const taskEmployee = task
    ? bots.bots.find((bot) => bot.sessionId === task.employeeSessionId)
    : undefined;

  /*
   * Inline rename. The editor is keyed by the session it belongs to, so a
   * conversation switch can never commit one task's draft onto another; the
   * effect below also drops the key so returning to the first session does not
   * resurrect a closed editor.
   */
  const [editingId, setEditingId] = useState<string | null>(null);
  const [draft, setDraft] = useState("");
  const inputRef = useRef<HTMLInputElement | null>(null);
  /* Set once an Enter/Escape/blur has resolved the draft; the next blur is the
     same commit, not a second one. */
  const renameSettledRef = useRef(false);

  const remoteSession = isRemoteSession(activeSession);
  /* Scheduled runs and remote transcripts are host-owned: their titles are not
     editable from this desktop. */
  const canRename = Boolean(
    activeSession && !isRemoteSession(activeSession) && !activeSession.scheduledRun,
  );
  const editing = editingId !== null && editingId === activeSession?.id;

  useEffect(() => {
    setEditingId(null);
  }, [activeSessionId]);

  useEffect(() => {
    if (!editing) return;
    /* The input only exists after this render; select-all must follow it. */
    const frame = requestAnimationFrame(() => {
      inputRef.current?.focus();
      inputRef.current?.select();
    });
    return () => cancelAnimationFrame(frame);
  }, [editing]);

  const beginRename = () => {
    if (!canRename || !activeSession) return;
    renameSettledRef.current = false;
    setDraft(activeSession.title ?? "");
    setEditingId(activeSession.id);
  };

  const cancelRename = () => {
    if (!editing) return;
    renameSettledRef.current = true;
    setEditingId(null);
  };

  const commitRename = () => {
    if (!editing || !activeSession || renameSettledRef.current) return;
    renameSettledRef.current = true;
    const sessionId = activeSession.id;
    const previousTitle = activeSession.title;
    const nextTitle = draft.trim();
    setEditingId(null);
    if (!nextTitle || nextTitle === previousTitle) return;
    void renameSession(sessionId, nextTitle).catch((error) => {
      showToast(error instanceof Error ? error.message : String(error), {
        variant: "error",
      });
    });
  };

  const onRenameKeyDown = (event: ReactKeyboardEvent<HTMLInputElement>) => {
    /* An IME owns Enter and Escape while a composition is in flight. */
    if (event.nativeEvent.isComposing) return;
    if (event.key === "Enter") {
      event.preventDefault();
      commitRename();
      return;
    }
    if (event.key === "Escape") {
      event.preventDefault();
      /* Escape belongs to the editor here, not to a window-level dismisser. */
      event.stopPropagation();
      cancelRename();
    }
  };

  /*
   * A scheduled run's conversation is read from the Scheduled route, and the
   * session list keeps automation transcripts out, so this row is the way
   * back. The remembered origin is what restores the task and run exactly.
   */
  const scheduledSession = activeSession?.scheduledRun === true ? activeSession : null;
  const scheduledReturn = scheduledSession ? scheduledReturnFor(scheduledSession.id) : null;
  const backAction = t("nav.backToScheduledAction");
  const backTooltip = scheduledReturn
    ? t("nav.backToScheduledTask", { title: scheduledReturn.taskTitle })
    : backAction;
  const goBackToScheduled = () => {
    /* History first: it re-enters the route with the reader's own stack. */
    if (scheduledReturnUsesHistory(navStack, navIndex)) navBack();
    else setPage("scheduled");
  };

  const fullTaskTitle = isDefaultSessionTitle(activeSession?.title)
    ? t("chat.untitledTask")
    : activeSession?.title || t("chat.untitledTask");
  /*
   * The crumb names the project the conversation lives in, not the workspace
   * the app happens to show: a task can be opened from a project other than
   * the active one. A remote session carries its display-only label; a local
   * one resolves its project path through the sidebar's naming preferences,
   * and a temporary session keeps the plain title. Before the first prompt
   * there is no session yet, so the active workspace names the draft.
   */
  const sessionProjectPath = remoteSession ? null : activeSession?.projectPath;
  const projectKey = sessionProjectPath
    ? normalizeProjectPath(sessionProjectPath)
    : null;
  const project = remoteSession
    ? activeSession?.remoteWorkspaceLabel?.trim() || null
    : projectKey
      ? projectMeta[projectKey]?.name?.trim() || projectDisplayName(sessionProjectPath)
      : activeSession
        ? null
        : projectDisplayName(workspace?.path, workspace?.name);
  const breadcrumbTitle = project
    ? `${project} · ${fullTaskTitle}`
    : fullTaskTitle;

  return (
    <div
      className={`conversation-topbar${sidebarCollapsed ? " ct-collapsed" : ""}${
        workPanelOpen ? " ct-work-panel-open" : ""
      }`}
      role="toolbar"
      aria-label={t("nav.conversation")}
    >
      <div className="ct-left">
        {/*
          Always mounted: the slot animates from 0 to 28px with the dock, so
          unmounting it would reintroduce the first-frame title jump. While the
          sidebar is open the slot is zero-width and hidden from AT.
        */}
        <div className="ct-lead" aria-hidden={!sidebarCollapsed}>
          <TooltipButton
            type="button"
            className="ct-icon-btn"
            tooltip={t("nav.toggleSidebar")}
            ariaLabel={t("nav.toggleSidebar")}
            tabIndex={sidebarCollapsed ? undefined : -1}
            onClick={onToggleSidebar}
          >
            <IconSidebar size={15} />
          </TooltipButton>
        </div>
        {scheduledSession ? (
          <button
            type="button"
            className="ct-back"
            data-nav="back-to-scheduled"
            aria-label={backAction}
            title={backTooltip}
            onClick={goBackToScheduled}
          >
            <IconChevronLeft size={13} aria-hidden />
            <span className="ct-back-label">{t("nav.backToScheduled")}</span>
          </button>
        ) : null}
        {botSession && homeBot ? (
          /* A Home Chat's own header (ADR bot-home-items-waits §5): the bot, its
             first SOUL.md line, and the two actions a person takes from here. It
             replaces the crumb rather than adding to it — a bot lives in no
             project, and "which project" is the question this header must not
             raise. */
          <div className="ct-title-wrap bot-home-topbar" data-bot-home-topbar={homeBot.sessionId}>
            <span className="bot-home-avatar" aria-hidden="true">
              {botInitials(homeBot.profile.name)}
            </span>
            <h1 className="ct-title">{homeBot.profile.name}</h1>
            {purpose ? <span className="bot-home-purpose">{purpose}</span> : null}
          </div>
        ) : (
        <div
          className="ct-title-wrap"
          title={editing ? undefined : breadcrumbTitle}
        >
          {project ? (
            <>
              <span className="ct-project">
                <IconFolder size={12} aria-hidden />
                <span className="ct-project-name">{project}</span>
              </span>
              <span className="ct-sep" aria-hidden>
                /
              </span>
            </>
          ) : null}
          {editing ? (
            <Input
              ref={inputRef}
              className="ct-title-input"
              value={draft}
              aria-label={t("session.renameLabel")}
              spellCheck={false}
              autoComplete="off"
              autoCorrect="off"
              autoCapitalize="off"
              onChange={(event) =>
                setDraft(
                  Array.from(event.target.value)
                    .slice(0, MAX_SESSION_TITLE_LENGTH)
                    .join(""),
                )
              }
              onKeyDown={onRenameKeyDown}
              onBlur={commitRename}
            />
          ) : (
            <h1 className="ct-title">
              {canRename ? (
                <Button
                  type="button"
                  variant="ghost"
                  className="ct-title-trigger"
                  aria-label={t("session.renameAction", { title: fullTaskTitle })}
                  onClick={beginRename}
                >
                  {fullTaskTitle}
                </Button>
              ) : (
                fullTaskTitle
              )}
            </h1>
          )}
          {remoteSession && <span className="thread-item-source">{t("remote:remote")} · {activeSession?.remoteHostLabel}</span>}
          {/* Where this conversation came from, when the host recorded a creator:
              one compact chain, each ancestor one click away. */}
          <SessionOriginBreadcrumb session={activeSession} />
          {task ? (
            <div className="ct-task-meta" data-task-header={task.id}>
              {/* The only chip a narrow header keeps is this one, so it is also
                  the one that truncates: the full "employee @ repository" stays
                  available as the chip's own tooltip. */}
              <span
                className="ct-chip"
                data-task-origin={task.origin}
                title={[taskEmployee?.profile.name ?? task.employeeSessionId, taskRepoName(task)]
                  .filter(Boolean)
                  .join(" @ ")}
              >
                {taskEmployee?.profile.name ?? task.employeeSessionId}
                {taskRepoName(task) ? ` @ ${taskRepoName(task)}` : ""}
              </span>
              {/* Where it works, which branch it got, which commit it started
                  from and how its work will be delivered, as chips that may be
                  dropped at a narrow width. A failed preparation is one red
                  chip here; its words and its retry live in the banner below
                  the band, where they fit. */}
              <TaskWorkspaceStatus task={task} />
              {task.archivedAt ? (
                <span className="ct-chip archived" data-task-stage="archived">
                  {t("bots.tasks.archived")}
                </span>
              ) : isTaskInterrupted(task) ? (
                // The startup fence stopped this work and nothing will resume
                // it; the stage vocabulary has no word for that, so it gets its
                // own chip rather than a stage the host does not hold.
                <span className="ct-chip interrupted" data-task-stage="interrupted">
                  {t(taskStageLabelKey(task.stage, { interrupted: true }))}
                </span>
              ) : (
                <span className={`ct-chip ${taskStatusTone(task)}`} data-task-stage={task.stage}>
                  {t(taskStageLabelKey(task.stage))}
                </span>
              )}
              {/* 「重新开工」 is an action on the task, so it goes with the other
                  actions below rather than reading as one more chip: the chip
                  row says what happened, the action group is what the person
                  can do about it (same place #252 put the archive button). */}
              <span className="ct-chip" data-task-optional="early">
                {t("bots.workbench.originDirect")}
              </span>
              <span className="ct-chip" data-task-optional="early">
                #{task.shortId}
              </span>
            </div>
          ) : null}
        </div>
        )}
      </div>

      <div className="ct-right">
        <div className="ct-actions">
          {/* The two things a person does from a Home Chat's header: open the
              profile, or start the conversation over without losing it. */}
          {botSession && homeBot ? (
            <>
              <button
                type="button"
                className="bot-home-action"
                data-action="open-bot-profile"
                onClick={() => setBotProfile(homeBot.sessionId)}
              >
                {t("bots.home.topbarProfile")}
              </button>
              <button
                type="button"
                className="bot-home-action"
                data-action="restart-bot-chat"
                disabled={restarting}
                onClick={() => void restart()}
              >
                {restarting ? t("bots.home.restarting") : t("bots.home.topbarRestart")}
              </button>
            </>
          ) : null}
          {/* Starting an interrupted task again, and archiving a finished one:
              both act on the task, so both sit here instead of in the chip
              row. */}
          {task ? (
            <TaskRestartButton task={task} onRestarted={() => void taskState.reload()} />
          ) : null}
          {task && !task.archivedAt ? <TaskArchiveButton task={task} /> : null}
          <TooltipButton
            type="button"
            className="ct-icon-btn"
            tooltip={newTaskTooltip}
            ariaLabel={t("nav.newTask")}
            onClick={onNewTask}
          >
            <IconNewSession size={15} />
          </TooltipButton>
          <TooltipButton
            type="button"
            className="ct-icon-btn"
            tooltip={searchTooltip}
            ariaLabel={t("nav.search")}
            onClick={onOpenSearch}
          >
            <IconSearch size={15} />
          </TooltipButton>
          <TooltipButton
            type="button"
            className="ct-icon-btn"
            data-testid="topbar-side-notes"
            tooltip={t("panel.tabs.sideNotes")}
            ariaLabel={t("panel.tabs.sideNotes")}
            aria-pressed={workPanelOpen && activeWorkPanelTabId === "side-notes"}
            disabled={!activeSessionId || isRemoteSession(activeSession)}
            onClick={() => {
              openWorkPanelTab(sideNotesWorkPanelTab());
              if (typeof document !== "undefined") {
                requestAnimationFrame(() => {
                  document
                    .querySelector<HTMLTextAreaElement>("textarea.side-notes-input:not(:disabled)")
                    ?.focus();
                });
              }
            }}
          >
            <IconChat size={15} />
          </TooltipButton>
        </div>
      </div>
    </div>
  );
}
