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

/*
 * Agent-runtime entry points that perform network I/O and are executed in Main.
 * Each must be called with an explicit transport; the default would be Electron
 * `net.fetch`, whose unread bodies keep 2 MB data-pipe regions mapped.
 */
const RUNTIME_NETWORK_ENTRY_POINTS = ["completeOneShot", "createImageBinding", "generateImageBatch"];

test("Main injects the Node transport into every image entry point", () => {
  const imageService = join(ELECTRON_DIR, "main", "services", "image-generation-service.ts");
  const service = stripComments(readFileSync(imageService, "utf8"));
  // createImageBinding gets the transport through its download options, and
  // generateImageBatch takes it directly; both feed API calls and downloads.
  // createImageBinding and generateImageBatch share one downloadOptions object,
  // and that object carries the transport for generated-image downloads.
  assert.match(service, /const downloadOptions = \{[\s\S]*?fetchImpl:\s*options\.fetchImpl/);
  assert.match(service, /createImageBinding\([\s\S]*?downloadOptions\)/);
  assert.match(service, /generateImageBatch\(\{[\s\S]*?fetchImpl:\s*options\.fetchImpl/);
  assert.match(service, /generateImageBatch\(\{[\s\S]*?downloadOptions,/);

  const sidecar = stripComments(readFileSync(join(ELECTRON_DIR, "main", "runtime", "sidecar.ts"), "utf8"));
  assert.match(sidecar, /createImageGenerationTool\(\{[\s\S]*?fetchImpl:\s*lazyProviderFetch/);
});

test("Main never calls a runtime network entry point without a transport", () => {
  const offenders = [];
  for (const file of sourceFiles(ELECTRON_DIR)) {
    if (file === ONE_SHOT_ENTRY) continue;
    const code = stripComments(readFileSync(file, "utf8"));
    for (const entry of RUNTIME_NETWORK_ENTRY_POINTS) {
      const calls = code.split(new RegExp(`\\b${entry}\\s*\\(`)).slice(1);
      for (const rest of calls) {
        // The call is compliant when a transport is passed within its argument list.
        const args = rest.slice(0, 2000);
        if (!/fetchImpl|fetch:|providerFetch|lazyProviderFetch/.test(args)) {
          offenders.push(`${relative(ELECTRON_DIR, file)}: ${entry}`);
        }
      }
    }
  }
  assert.deepEqual(offenders, []);
});
