import { describe, expect, it } from "vitest";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";

/**
 * Mechanical gate for the 2 MB shared-memory leak class inside this package.
 *
 * A Main `net.fetch` response body arrives through a Chromium data pipe that
 * stays mapped unless the body is drained or the request is aborted; cancelling
 * a body is the shape that leaks. The runtime is transport-agnostic, so the
 * rule here is only "the runtime never cancels a body" — the Main-side rules
 * live with the Main process (`apps/desktop/test/shm-pipe-release-gate.test.mjs`).
 */
const HERE = dirname(fileURLToPath(import.meta.url));
const RUNTIME_SRC = HERE;
/** The one file allowed to cancel: it documents why Node transports do not leak. */
const RELEASE_HELPER = join(HERE, "release-response-body.ts");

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
  it("never cancels a response body in the runtime", () => {
    const offenders: string[] = [];
    for (const file of sourceFiles(RUNTIME_SRC)) {
      if (file === RELEASE_HELPER) continue;
      const code = stripComments(readFileSync(file, "utf8"));
      if (/body\?\.cancel\s*\(|\.body\.cancel\s*\(/.test(code)) {
        offenders.push(relative(RUNTIME_SRC, file));
      }
    }
    expect(offenders).toEqual([]);
  });
});
