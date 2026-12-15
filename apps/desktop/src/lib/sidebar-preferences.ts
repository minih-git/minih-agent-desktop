import { projectDisplayName, projectPathKey, type ProjectWorkspace, type SessionSort } from "@minih-agent/shared";
import {
  normalizeOrigins,
  type SessionOrigin,
} from "../features/sessions/session-origin-tags.ts";

/** Which session list a project group renders: the plain list, or branches. */
export type SessionListMode = "recent" | "branches";
export type { SessionSort } from "@minih-agent/shared";
export { sortSessions, sessionIsPinned, sessionIsArchived } from "@minih-agent/shared";

/**
 * The sidebar's key for a project path: the shared rule, or `null` when the path
 * is blank. Kept as a re-export rather than a copy so the sidebar, the session
 * list, and the Host's `projects` table cannot disagree about one folder.
 */
export function normalizeProjectPath(projectPath?: string | null): string | null {
  return projectPathKey(projectPath);
}

export type ProjectSort = "recent" | "created" | "oldest" | "name" | "manual";
export type SessionMeta = {
  pinned?: boolean;
  archived?: boolean;
  order?: number;
  /** Survives renderer restarts so automatic titles never replace a manual one. */
  manualTitle?: boolean;
};
export const MAX_PROJECT_NAME_CHARS = 80;
export type ProjectMeta = {
  /** Renderer-only display name; the project path remains authoritative. */
  name?: string;
  pinned?: boolean;
  archived?: boolean;
  collapsed?: boolean;
  order?: number;
};
export type SidebarPreferences = {
  sessionMeta: Record<string, SessionMeta>;
  projectMeta: Record<string, ProjectMeta>;
  projectSort: ProjectSort;
  sessionView: {
    sort: SessionSort;
    archived: boolean;
    /**
     * Which origins the sidebar lists (ADR persisted-session-origin). A copy
     * written before the filter existed has no such key, which reads as "all".
     */
    origins: SessionOrigin[];
    /**
     * Which list the project groups render. A copy written before branch mode
     * existed has no such key, which reads as the plain recent list.
     */
    listMode: SessionListMode;
    /**
     * Explicitly folded branch ids. Branch mode now starts folded, so a folded
     * entry records a manual fold (which still beats a reveal).
     */
    branchCollapsed: Record<string, true>;
    /**
     * Explicitly expanded branch ids. A branch is open only when it is here
     * and not in branchCollapsed; absent means folded. Old records without this
     * key load as every branch folded.
     */
    branchExpanded: Record<string, true>;
  };
  openProjectPaths: string[];
};

export const SIDEBAR_PREFERENCES_KEY = "pi.desktop.sidebarPreferences";
let mirrorSidebar: ((value: SidebarPreferences) => Promise<void>) | undefined;
let sidebarRevision = 0;
let restoreGeneration = 0;
let latestSidebar: SidebarPreferences | undefined;
export const SIDEBAR_WIDTH_KEY = "pi.desktop.sidebarWidth";
export const SIDEBAR_WIDTH_MIN = 240;
export const SIDEBAR_WIDTH_DEFAULT = 275;
export const SIDEBAR_WIDTH_MAX = 520;

export function clampSidebarWidth(value: number, max = SIDEBAR_WIDTH_MAX): number {
  if (!Number.isFinite(value)) return SIDEBAR_WIDTH_DEFAULT;
  const upper = Math.min(
    SIDEBAR_WIDTH_MAX,
    Math.max(SIDEBAR_WIDTH_MIN, Math.round(max)),
  );
  return Math.round(Math.min(upper, Math.max(SIDEBAR_WIDTH_MIN, value)));
}

function storage(): Storage | null {
  try {
    return typeof globalThis !== "undefined" && "localStorage" in globalThis
      ? globalThis.localStorage
      : null;
  } catch {
    return null;
  }
}
function read(key: string): unknown {
  const store = storage();
  if (!store) return undefined;
  try {
    const value = store.getItem(key);
    return value ? JSON.parse(value) : undefined;
  } catch {
    return undefined;
  }
}
function write(key: string, value: unknown): void {
  const store = storage();
  if (!store) return;
  try {
    store.setItem(key, JSON.stringify(value));
  } catch {
    // Preferences are best effort and must never block the app.
  }
}
function object(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}
function bool(value: unknown): boolean | undefined {
  return typeof value === "boolean" ? value : undefined;
}
function manualOrder(value: unknown): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0
    ? value
    : undefined;
}
export function normalizeProjectName(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const name = value.trim();
  if (!name || Array.from(name).length > MAX_PROJECT_NAME_CHARS) return undefined;
  return name;
}
function cleanSessionMeta(value: unknown): Record<string, SessionMeta> {
  if (!object(value)) return {};
  const output: Record<string, SessionMeta> = {};
  for (const [id, raw] of Object.entries(value)) {
    if (!id || !object(raw)) continue;
    const item: SessionMeta = {};
    const pinned = bool(raw.pinned);
    const archived = bool(raw.archived);
    const order = manualOrder(raw.order);
    const manualTitle = bool(raw.manualTitle);
    if (pinned !== undefined) item.pinned = pinned;
    if (archived !== undefined) item.archived = archived;
    if (order !== undefined) item.order = order;
    if (manualTitle !== undefined) item.manualTitle = manualTitle;
    if (Object.keys(item).length) output[id] = item;
  }
  return output;
}
function cleanProjectMeta(value: unknown): Record<string, ProjectMeta> {
  if (!object(value)) return {};
  const output: Record<string, ProjectMeta> = {};
  for (const [rawPath, raw] of Object.entries(value)) {
    const path = normalizeProjectPath(rawPath);
    if (!path || !object(raw)) continue;
    const item: ProjectMeta = {};
    const name = normalizeProjectName(raw.name);
    const pinned = bool(raw.pinned);
    const archived = bool(raw.archived);
    const collapsed = bool(raw.collapsed);
    const order = manualOrder(raw.order);
    if (name !== undefined) item.name = name;
    if (pinned !== undefined) item.pinned = pinned;
    if (archived !== undefined) item.archived = archived;
    if (collapsed !== undefined) item.collapsed = collapsed;
    if (order !== undefined) item.order = order;
    if (Object.keys(item).length) output[path] = item;
  }
  return output;
}
function cleanPaths(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const seen = new Set<string>();
  const output: string[] = [];
  for (const item of value) {
    if (typeof item !== "string") continue;
    const path = normalizeProjectPath(item);
    if (!path || seen.has(path)) continue;
    seen.add(path);
    output.push(item.trim());
  }
  return output;
}
function sessionSort(value: unknown): SessionSort {
  return value === "created" || value === "oldest" || value === "name" || value === "manual"
    ? value
    : "recent";
}
function projectSort(value: unknown): ProjectSort {
  return value === "created" || value === "oldest" || value === "name" || value === "manual"
    ? value
    : "recent";
}

/**
 * A stored list mode.
 *
 * An unknown or absent value reads as `recent`: every record written before
 * branch mode existed, and every record this build cannot interpret, must open
 * the list the person already knows.
 */
function sessionListMode(value: unknown): SessionListMode {
  return value === "branches" ? "branches" : "recent";
}

/** Folded branch ids, dropping anything that is not a `true` flag on a real id. */
function cleanBranchCollapsed(value: unknown): Record<string, true> {
  if (!object(value)) return {};
  const output: Record<string, true> = {};
  for (const [id, folded] of Object.entries(value)) {
    if (id && folded === true) output[id] = true;
  }
  return output;
}

/** Expanded branch ids, dropping anything that is not a `true` flag on a real id. */
function cleanBranchExpanded(value: unknown): Record<string, true> {
  if (!object(value)) return {};
  const output: Record<string, true> = {};
  for (const [id, open] of Object.entries(value)) {
    if (id && open === true) output[id] = true;
  }
  return output;
}

export function loadSidebarPreferences(raw: unknown = read(SIDEBAR_PREFERENCES_KEY)): SidebarPreferences {
  const root = object(raw) ? raw : {};
  const view = object(root.sessionView) ? root.sessionView : {};
  const result: SidebarPreferences = {
    sessionMeta: cleanSessionMeta(root.sessionMeta),
    projectMeta: cleanProjectMeta(root.projectMeta),
    projectSort: projectSort(root.projectSort),
    sessionView: {
      sort: sessionSort(view.sort),
      archived:
        typeof view.archived === "boolean"
          ? view.archived
          : typeof view.showArchived === "boolean"
            ? view.showArchived
            : false,
      origins: normalizeOrigins(view.origins),
      listMode: sessionListMode(view.listMode),
      branchCollapsed: cleanBranchCollapsed(view.branchCollapsed),
      branchExpanded: cleanBranchExpanded(view.branchExpanded),
    },
    openProjectPaths: cleanPaths(root.openProjectPaths),
  };
  // Migrate the old pin-only preferences once. Do not re-apply them after
  // the new record has been written, otherwise an explicit unpin is lost.
  if (!object(raw)) {
    const oldSessionPins = read("pi.desktop.pinnedSessions");
    if (Array.isArray(oldSessionPins)) {
      for (const id of oldSessionPins) {
        if (typeof id === "string" && id) {
          result.sessionMeta[id] = { ...result.sessionMeta[id], pinned: true };
        }
      }
    }
    const oldProjectPins = read("pi.desktop.pinnedProjects");
    if (Array.isArray(oldProjectPins)) {
      for (const rawPath of oldProjectPins) {
        if (typeof rawPath !== "string") continue;
        const path = normalizeProjectPath(rawPath);
        if (path) result.projectMeta[path] = { ...result.projectMeta[path], pinned: true };
      }
    }
  }
  return result;
}

export function saveSidebarPreferences(value: SidebarPreferences): void {
  const normalized: SidebarPreferences = {
    sessionMeta: cleanSessionMeta(value.sessionMeta),
    projectMeta: cleanProjectMeta(value.projectMeta),
    projectSort: projectSort(value.projectSort),
    sessionView: {
      sort: sessionSort(value.sessionView.sort),
      archived: value.sessionView.archived === true,
      origins: normalizeOrigins(value.sessionView.origins),
      listMode: sessionListMode(value.sessionView.listMode),
      branchCollapsed: cleanBranchCollapsed(value.sessionView.branchCollapsed),
      branchExpanded: cleanBranchExpanded(value.sessionView.branchExpanded),
    },
    openProjectPaths: cleanPaths(value.openProjectPaths),
  };
  cacheSidebarPreferences(normalized);
  void mirrorSidebar?.(normalized).catch(() => {
    console.warn("Sidebar backup could not be saved; the renderer cache is retained");
  });
}

function cacheSidebarPreferences(value: SidebarPreferences): void {
  sidebarRevision += 1;
  latestSidebar = value;
  write(SIDEBAR_PREFERENCES_KEY, value);
}

function validPreferences(value: unknown): value is SidebarPreferences {
  return object(value) && object(value.sessionMeta) && object(value.projectMeta)
    && Array.isArray(value.openProjectPaths) && object(value.sessionView);
}

/** Restore before startup writes the selected project into a fresh cache. */
export async function restoreSidebarPreferences(port: {
  read: () => Promise<unknown>;
  write: (value: SidebarPreferences) => Promise<void>;
  listProjects: () => Promise<{ projects: Array<{ path: string }> }>;
}): Promise<SidebarPreferences | null> {
  const generation = ++restoreGeneration;
  mirrorSidebar = undefined;
  const revision = sidebarRevision;
  let backup: unknown;
  try { backup = await port.read(); }
  catch {
    console.warn("Sidebar backup could not be read; automatic replacement is disabled");
    return null;
  }
  if (generation !== restoreGeneration) return null;
  const local = read(SIDEBAR_PREFERENCES_KEY);
  let restored = loadSidebarPreferences();
  if (revision !== sidebarRevision && latestSidebar) {
    restored = latestSidebar;
  } else if (validPreferences(backup)) {
    restored = loadSidebarPreferences(backup);
  } else if (!validPreferences(local)) {
    const { projects } = await port.listProjects();
    if (generation !== restoreGeneration) return null;
    if (revision !== sidebarRevision) restored = latestSidebar ?? loadSidebarPreferences();
    else restored.openProjectPaths = cleanPaths(projects.map(project => project.path));
  }
  // Persist the recovered snapshot before enabling subsequent mutation writes.
  try { await port.write(restored); }
  catch { console.warn("Sidebar recovery could not save its backup; the recovered layout is retained"); }
  if (generation !== restoreGeneration) return null;
  mirrorSidebar = port.write;
  if (revision !== sidebarRevision) {
    restored = latestSidebar ?? loadSidebarPreferences();
    saveSidebarPreferences(restored);
  } else cacheSidebarPreferences(restored);
  return restored;
}

export function sidebarPreferencesState(preferences: SidebarPreferences) {
  return {
    ...preferences,
    sessionView: {
      ...preferences.sessionView,
      sortBy: preferences.sessionView.sort,
      showArchived: preferences.sessionView.archived,
      listMode: preferences.sessionView.listMode,
      branchCollapsed: preferences.sessionView.branchCollapsed,
      branchExpanded: preferences.sessionView.branchExpanded,
      origins: preferences.sessionView.origins,
    },
    openProjects: preferences.openProjectPaths.map(path => {
      const project = projectWorkspaceFromPath(path);
      const name = preferences.projectMeta[normalizeProjectPath(path) ?? ""]?.name;
      return name ? { ...project, name } : project;
    }),
    projectCollapsed: Object.fromEntries(Object.entries(preferences.projectMeta)
      .filter(([, meta]) => meta.collapsed === true).map(([path]) => [path, true])),
  };
}

export function loadSidebarWidth(): number {
  const value = read(SIDEBAR_WIDTH_KEY);
  return typeof value === "number" ? clampSidebarWidth(value) : SIDEBAR_WIDTH_DEFAULT;
}

export function saveSidebarWidth(value: number): void {
  write(SIDEBAR_WIDTH_KEY, clampSidebarWidth(value));
}

export function projectIsPinned(path: string, meta: Record<string, ProjectMeta>): boolean {
  const key = normalizeProjectPath(path);
  return !!key && meta[key]?.pinned === true;
}
export function projectIsArchived(path: string, meta: Record<string, ProjectMeta>): boolean {
  const key = normalizeProjectPath(path);
  return !!key && meta[key]?.archived === true;
}
export function projectIsCollapsed(path: string, meta: Record<string, ProjectMeta>): boolean {
  const key = normalizeProjectPath(path);
  return !!key && meta[key]?.collapsed === true;
}

export type SidebarProject = Pick<ProjectWorkspace, "path" | "name" | "branch"> & {
  openedAt?: number;
  createdAt?: number;
};
function compareOptionalNumber(
  a: number | undefined,
  b: number | undefined,
  descending: boolean,
): number {
  const hasA = typeof a === "number" && Number.isFinite(a);
  const hasB = typeof b === "number" && Number.isFinite(b);
  if (!hasA && !hasB) return 0;
  if (!hasA) return 1;
  if (!hasB) return -1;
  return descending ? (b as number) - (a as number) : (a as number) - (b as number);
}
export function sortProjects<T extends SidebarProject>(
  projects: T[],
  meta: Record<string, ProjectMeta>,
  sort: ProjectSort = "recent",
): T[] {
  return [...projects].sort((a, b) => {
    const pinned = Number(projectIsPinned(b.path, meta)) - Number(projectIsPinned(a.path, meta));
    if (pinned) return pinned;
    const ak = normalizeProjectPath(a.path) || a.path;
    const bk = normalizeProjectPath(b.path) || b.path;
    if (sort === "name") {
      const byName = (a.name || a.path).localeCompare(b.name || b.path, undefined, {
        sensitivity: "base",
      });
      if (byName) return byName;
    } else if (sort === "created") {
      const byCreated = compareOptionalNumber(a.createdAt, b.createdAt, true);
      if (byCreated) return byCreated;
    } else if (sort === "oldest") {
      const byCreated = compareOptionalNumber(a.createdAt, b.createdAt, false);
      if (byCreated) return byCreated;
    } else if (sort === "manual") {
      const byOrder = (manualOrder(meta[ak]?.order) ?? Number.MAX_SAFE_INTEGER) -
        (manualOrder(meta[bk]?.order) ?? Number.MAX_SAFE_INTEGER);
      if (byOrder) return byOrder;
    } else {
      const byOpened = compareOptionalNumber(a.openedAt, b.openedAt, true);
      if (byOpened) return byOpened;
    }
    return ak.localeCompare(bk, undefined, { sensitivity: "base" });
  });
}
export function projectWorkspaceFromPath(path: string): ProjectWorkspace {
  const normalized = normalizeProjectPath(path) || path;
  const parts = normalized.split("/").filter(Boolean);
  return { path, name: parts[parts.length - 1] || path };
}

export type SwitcherProject = {
  key: string;
  path: string;
  name: string;
  pinned: boolean;
  openedAt?: number;
};

export function switcherProjectName(
  path: string,
  fallback?: string | null,
): string {
  const named = fallback?.trim();
  if (named) return named;
  return projectWorkspaceFromPath(path).name;
}

/**
 * Open sidebar projects in the same set the home switcher lists: retained
 * tabs, the active workspace, minus archived records.
 */
export function listSwitcherProjects(input: {
  openProjectPaths: readonly string[];
  openProjects: readonly { path: string; name?: string }[];
  workspace?: { path?: string | null; name?: string | null } | null;
  projectMeta: Record<string, ProjectMeta>;
  projectSort: ProjectSort;
}): SwitcherProject[] {
  const byKey = new Map<string, SwitcherProject>();
  const add = (
    rawPath: string | null | undefined,
    name?: string | null,
    openedAt?: number,
  ) => {
    const trimmed = rawPath?.trim();
    const key = normalizeProjectPath(trimmed);
    if (!trimmed || !key) return;
    if (projectIsArchived(trimmed, input.projectMeta)) return;
    const existing = byKey.get(key);
    const metaName = input.projectMeta[key]?.name;
    const display = switcherProjectName(
      trimmed,
      metaName ?? name ?? existing?.name,
    );
    if (existing) {
      existing.name = display;
      existing.pinned ||= projectIsPinned(trimmed, input.projectMeta);
      if (typeof openedAt === "number") {
        existing.openedAt = Math.max(existing.openedAt ?? 0, openedAt);
      }
      return;
    }
    byKey.set(key, {
      key,
      path: trimmed,
      name: display,
      pinned: projectIsPinned(trimmed, input.projectMeta),
      openedAt,
    });
  };

  for (const [index, path] of input.openProjectPaths.entries()) {
    const record = input.openProjects.find(
      (project) => normalizeProjectPath(project.path) === normalizeProjectPath(path),
    );
    add(path, record?.name, index + 1);
  }
  if (input.workspace?.path) {
    add(
      input.workspace.path,
      input.workspace.name,
      input.openProjectPaths.length + 1,
    );
  }

  return sortProjects([...byKey.values()], input.projectMeta, input.projectSort);
}

export function filterSwitcherProjects(
  projects: readonly SwitcherProject[],
  query: string,
): SwitcherProject[] {
  const needle = query.trim().toLocaleLowerCase();
  if (!needle) return [...projects];
  return projects.filter(
    (project) =>
      project.name.toLocaleLowerCase().includes(needle) ||
      project.path.toLocaleLowerCase().includes(needle),
  );
}
