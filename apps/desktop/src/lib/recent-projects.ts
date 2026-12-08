import { projectPathKey, type RemoteWorkspace } from "@minih-agent/shared";

export type RecentProject = {
  remote?: RemoteWorkspace;
  path: string;
  name: string;
  branch?: string;
  openedAt: number;
  pinned?: boolean;
  color?: string;
};

const KEY = "pi.desktop.recentProjects";
const MAX = 24;

const COLORS = ["#6b6b6b", "#5d5d5d", "#4f4f4f", "#414141", "#383838", "#303030"];

/**
 * The colour a project is drawn in.
 *
 * The hash input is the caller's string, unchanged: a stored colour must not
 * shift because the key rule was tidied. Callers that need one colour per folder
 * pass `projectPathKey(path)` — see `apps/desktop/test/project-path-key.test.mjs`.
 */
export function projectColor(path: string): string {
  let h = 0;
  for (let i = 0; i < path.length; i++) h = (h * 31 + path.charCodeAt(i)) >>> 0;
  return COLORS[h % COLORS.length];
}

export function loadRecentProjects(): RecentProject[] {
  try {
    const raw = localStorage.getItem(KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw) as RecentProject[];
    if (!Array.isArray(parsed)) return [];
    return parsed
      .filter((p) => p && typeof p.path === "string" && typeof p.name === "string")
      .sort((a, b) => Number(!!b.pinned) - Number(!!a.pinned) || b.openedAt - a.openedAt);
  } catch {
    return [];
  }
}

export function rememberProject(input: {
  remote?: RemoteWorkspace;
  path: string;
  name: string;
  branch?: string | null;
}): RecentProject[] {
  // One folder is one row: the key decides, the stored `path` keeps the spelling
  // the window was opened with (it is what a project row displays).
  const key = projectPathKey(input.path);
  const existing = loadRecentProjects();
  const prev = existing.find((p) => projectPathKey(p.path) === key);
  const list = existing.filter((p) => projectPathKey(p.path) !== key);
  list.unshift({
    ...(input.remote ? { remote: input.remote } : {}),
    path: input.path,
    name: input.name,
    branch: input.branch || undefined,
    openedAt: Date.now(),
    pinned: prev?.pinned,
    color: prev?.color || projectColor(input.path),
  });
  const next = list.slice(0, MAX);
  localStorage.setItem(KEY, JSON.stringify(next));
  return next;
}

export function setProjectPinned(path: string, pinned: boolean): RecentProject[] {
  const key = projectPathKey(path);
  const next = loadRecentProjects().map((p) => (projectPathKey(p.path) === key ? { ...p, pinned } : p));
  next.sort((a, b) => Number(!!b.pinned) - Number(!!a.pinned) || b.openedAt - a.openedAt);
  localStorage.setItem(KEY, JSON.stringify(next));
  return next;
}

export function renameRecentProject(path: string, name: string): RecentProject[] {
  const key = projectPathKey(path);
  const next = loadRecentProjects().map((project) => {
    const projectKey = projectPathKey(project.path);
    return projectKey === key ? { ...project, name } : project;
  });
  localStorage.setItem(KEY, JSON.stringify(next));
  return next;
}

export function removeRecentProject(path: string): RecentProject[] {
  const key = projectPathKey(path);
  const next = loadRecentProjects().filter(
    (project) => projectPathKey(project.path) !== key,
  );
  localStorage.setItem(KEY, JSON.stringify(next));
  return next;
}
