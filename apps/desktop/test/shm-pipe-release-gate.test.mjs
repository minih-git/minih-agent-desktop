import assert from "node:assert/strict";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

/*
 * Main-process rules for the 2 MB shared-memory leak class.
 *
 * A Main `net.fetch` response body arrives through a Chromium data pipe that
 * stays mapped unless the body is drained or the request is aborted. Two rules
 * keep that class from coming back; both are cheaper to enforce here than in a
 * reviewer's memory, and both belong to this package because they are about
 * `apps/desktop` code.
 */

const HERE = dirname(fileURLToPath(import.meta.url));
const ELECTRON_DIR = join(HERE, "..", "electron");
const ONE_SHOT_ENTRY = join(ELECTRON_DIR, "main", "runtime", "one-shot.ts");
const BODY_HELPER = join(ELECTRON_DIR, "main", "http-response-body.ts");

function sourceFiles(dir) {
  const out = [];
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) {
      if (entry === "node_modules" || entry === "dist" || entry === "out") continue;
      out.push(...sourceFiles(full));
    } else if (entry.endsWith(".ts") && !entry.endsWith(".test.ts") && !entry.endsWith(".d.ts")) {
      out.push(full);
    }
  }
  return out;
}

/** Drop comments so prose about `body.cancel()` never trips the rule. */
function stripComments(source) {
  return source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:])\/\/[^\n]*/g, "$1");
}

test("Main never cancels a response body outside the helper that owns the pipe", () => {
  const offenders = [];
  for (const file of sourceFiles(ELECTRON_DIR)) {
    if (file === BODY_HELPER) continue;
    const code = stripComments(readFileSync(file, "utf8"));
    if (/body\?\.cancel\s*\(|\.body\.cancel\s*\(/.test(code)) {
      offenders.push(relative(ELECTRON_DIR, file));
    }
  }
  assert.deepEqual(offenders, []);
});

test("Main one-shot model calls import completeOneShot only through runtime/one-shot.ts", () => {
  const offenders = [];
  for (const file of sourceFiles(ELECTRON_DIR)) {
    if (file === ONE_SHOT_ENTRY) continue;
    if (/import\s*\{[^}]*\bcompleteOneShot\b[^}]*\}\s*from\s*"@minih-agent\/agent-runtime"/.test(readFileSync(file, "utf8"))) {
      offenders.push(relative(ELECTRON_DIR, file));
    }
  }
  assert.deepEqual(offenders, []);
});

test("the one-shot wrapper always injects the Node provider transport", () => {
  const code = readFileSync(ONE_SHOT_ENTRY, "utf8");
  assert.match(code, /options\.fetch\s*\?\?/);
  assert.match(code, /import\(\"\.\.\/network-proxy\.ts\"\)/);
  assert.match(code, /\.fetchProvider/);
});
