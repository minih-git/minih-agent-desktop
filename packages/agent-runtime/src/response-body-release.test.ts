import { describe, expect, it } from "vitest";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";

/**
 * Mechanical gate for the 2 MB shared-memory leak class.
 *
 * A Main process `net.fetch` response body arrives through a Chromium data pipe
 * (2 MB, read-only in this process). Leaking it is not a visible error: the
 * mapping simply stays until Chromium's shared-memory quota is exhausted. Two
 * rules therefore live here instead of in prose:
 *
 * 1. `body.cancel()` never releases that pipe — only draining the body or
 *    aborting the request does — so it is allowed only inside
 *    `http-response-body.ts`, where the alternatives are implemented.
 * 2. Every Main one-shot model call goes through `runtime/one-shot.ts` so the
 *    model HTTP runs on the Node transport, never on Electron's `net.fetch`.
 */
const HERE = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = join(HERE, "..", "..", "..");
const MAIN_DIR = join(REPO_ROOT, "apps", "desktop", "electron");
const RUNTIME_DIR = join(REPO_ROOT, "packages", "agent-runtime", "src");
const ONE_SHOT_ENTRY = join(MAIN_DIR, "main", "runtime", "one-shot.ts");
const BODY_HELPER = join(MAIN_DIR, "main", "http-response-body.ts");

function sourceFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    const stats = statSync(full);
    if (stats.isDirectory()) {
      if (entry === "node_modules" || entry === "dist") continue;
      out.push(...sourceFiles(full));
    } else if (entry.endsWith(".ts") && !entry.endsWith(".test.ts") && !entry.endsWith(".d.ts")) {
      out.push(full);
    }
  }
  return out;
}

/** Drop comments so prose about `body.cancel()` never trips the gate. */
function stripComments(source: string): string {
  return source
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/(^|[^:])\/\/[^\n]*/g, "$1");
}

describe("response body release", () => {
  it("never cancels a response body outside the helper that owns the pipe", () => {
    const offenders: string[] = [];
    for (const file of [...sourceFiles(MAIN_DIR), ...sourceFiles(RUNTIME_DIR)]) {
      if (file === BODY_HELPER) continue;
      const code = stripComments(readFileSync(file, "utf8"));
      if (/\.body(?:\?\.)?\.?cancel\s*\(/.test(code) || /body\?\.cancel\s*\(/.test(code)) {
        offenders.push(relative(REPO_ROOT, file));
      }
    }
    expect(offenders).toEqual([]);
  });
});

describe("Main one-shot model calls", () => {
  it("imports completeOneShot only through runtime/one-shot.ts", () => {
    const offenders: string[] = [];
    for (const file of sourceFiles(MAIN_DIR)) {
      if (file === ONE_SHOT_ENTRY) continue;
      const code = readFileSync(file, "utf8");
      if (/import\s*\{[^}]*\bcompleteOneShot\b[^}]*\}\s*from\s*"@minih-agent\/agent-runtime"/.test(code)) {
        offenders.push(relative(REPO_ROOT, file));
      }
    }
    expect(offenders).toEqual([]);
  });

  it("always passes the Node provider transport", () => {
    const code = readFileSync(ONE_SHOT_ENTRY, "utf8");
    expect(code).toContain("fetch: options.fetch ?? fetchProvider");
  });
});
