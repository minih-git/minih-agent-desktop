import { projectDisplayName, projectPathKey, type SessionSummary } from "@minih-agent/shared";

export type SessionProject = {
  path: string;
  name: string;
  updatedAt: number;
};

export function collectSessionProjects(sessions: SessionSummary[]): SessionProject[] {
  const projects = new Map<string, SessionProject>();

  for (const session of sessions) {
    const normalizedPath = projectPathKey(session.projectPath);
    if (!normalizedPath || !session.projectPath) continue;

    const updatedAt = Date.parse(session.updatedAt);
    const existing = projects.get(normalizedPath);
    if (!existing) {
      projects.set(normalizedPath, {
        path: session.projectPath,
        name: projectDisplayName(session.projectPath, null) ?? session.projectPath,
        updatedAt: Number.isFinite(updatedAt) ? updatedAt : 0,
      });
      continue;
    }
    if (Number.isFinite(updatedAt) && updatedAt > existing.updatedAt) {
      existing.updatedAt = updatedAt;
    }
  }

  return [...projects.values()].sort(
    (a, b) => b.updatedAt - a.updatedAt || a.name.localeCompare(b.name),
  );
}
