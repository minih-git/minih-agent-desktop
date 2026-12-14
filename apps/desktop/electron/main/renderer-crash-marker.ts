/**
 * [INPUT]: node:fs 与 node:path，以及调用方给的 dataDir。
 * [OUTPUT]: `readRelaunchMarker` / `writeRelaunchMarker` / `RELAUNCH_MARKER_FILE`。
 * [POS]: 崩溃循环重启留下的唯一持久证据。`renderer-crash-recovery.ts` 把它接进决策，
 *   `renderer-recovery.ts` 只通过注入的 read/write 看到它，因此本文件不依赖 electron。
 *
 * Nothing has to clean the file up: the guard only trusts a marker a couple of
 * minutes older than the current process start, and every further relaunch
 * overwrites it.
 */
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import type { RendererRelaunchMarker } from "./renderer-recovery";

/** Marker recording that this launch was itself a restart after a crash loop. */
export const RELAUNCH_MARKER_FILE = "renderer-crash-relaunch.json";

function markerPath(dataDir: string): string {
  return join(dataDir, RELAUNCH_MARKER_FILE);
}

/**
 * Best-effort read: a missing, unreadable, or malformed marker reads as "this
 * launch was not a crash-loop restart", which is the answer that allows one.
 */
export function readRelaunchMarker(dataDir: string): RendererRelaunchMarker | null {
  try {
    const raw: unknown = JSON.parse(readFileSync(markerPath(dataDir), "utf8"));
    if (typeof raw !== "object" || raw === null) return null;
    const { at, reason } = raw as { at?: unknown; reason?: unknown };
    const timestamp = Number(at);
    if (!Number.isFinite(timestamp) || typeof reason !== "string" || reason === "") {
      return null;
    }
    return { at: timestamp, reason };
  } catch {
    return null;
  }
}

export function writeRelaunchMarker(
  dataDir: string,
  marker: RendererRelaunchMarker,
): void {
  try {
    mkdirSync(dataDir, { recursive: true });
    writeFileSync(markerPath(dataDir), JSON.stringify(marker), "utf8");
  } catch {
    // The marker only sharpens the next decision; losing it must not block it.
  }
}
