/**
 * The one spelling of a project path, and the label a project is shown by.
 *
 * A project path reaches the renderer from four directions — the workspace
 * picker, the `projects` table, a session row, and the sidebar's saved
 * preferences — and each was normalised its own way. Two of the copies stripped a
 * trailing slash with `/+$`, which turns a Windows drive root `C:/` into `C:`;
 * one skipped the `//?/` prefix; one returned `""` where the others returned
 * `null`. The same folder could therefore be one project in the session list and
 * a different one in the sidebar.
 *
 * `projectPathKey` mirrors `normalize_project_path` in
 * `crates/host-core/src/db/repositories.rs`, the authoritative Rust rule, so a
 * path the user picks compares equal to the row the Host stored. Both sides read
 * `project-path.fixture.json`, so the two implementations cannot drift.
 *
 * Keys are case-sensitive on purpose: the platform decides whether two spellings
 * are one directory, and this function does not guess. Only the activation-scope
 * comparison is case-insensitive, and it is a separate function
 * (`activation.ts`).
 */

/**
 * Storage spelling of a project path: forward slashes, no trailing separator, no
 * Windows extended-length prefix. `null` for a blank path.
 */
export function projectPathKey(path: string | null | undefined): string | null {
  const trimmed = (path ?? "").trim();
  if (!trimmed) return null;
  let normalized = trimmed.replace(/\\/g, "/");
  // Older Windows versions stored the forward-slash extended-length prefix
  // (`//?/C:/Users/...`). Only the drive form is a prefix artifact; a
  // `//?/UNC/...` path is a real UNC spelling and stays as it is.
  if (normalized.length >= 7 && normalized.startsWith("//?/") && normalized[5] === ":" && normalized[6] === "/") {
    normalized = normalized.slice(4);
  }
  // Drop trailing separators, but keep the one that makes a drive root a root.
  while (normalized.length > 1 && normalized.endsWith("/") && !normalized.slice(0, -1).endsWith(":")) {
    normalized = normalized.slice(0, -1);
  }
  return normalized;
}

/**
 * The label a project is shown by: the user's own name when it has one, else the
 * last segment of the path, else the path itself.
 *
 * A name the user saved is trimmed before it is used, so a name that holds only
 * whitespace falls back to the path segment instead of rendering a blank row.
 * This is the renderer's label rule; the `projects.name` column the Host stores
 * is a different concept (`project_display_name` in `host-core`, which answers
 * `workspace` when it has no segment) and is not merged with this one.
 */
export function projectDisplayName(path: string, savedName?: string | null): string;
export function projectDisplayName(path: null | undefined, savedName?: string | null): null;
export function projectDisplayName(
  path: string | null | undefined,
  savedName?: string | null,
): string | null;
export function projectDisplayName(
  path: string | null | undefined,
  savedName?: string | null,
): string | null {
  const name = savedName?.trim();
  if (name) return name;
  if (!path) return null;
  const segments = path.split(/[/\\]/).filter(Boolean);
  return segments.at(-1) || path;
}
