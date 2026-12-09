#!/usr/bin/env node

import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { extname, resolve } from "node:path";

const root = process.cwd();
const sourceRoots = ["apps", "packages", "crates", "scripts"];
const sourceExtensions = new Set([".js", ".jsx", ".mjs", ".ts", ".tsx", ".rs"]);
const excludedSegments = new Set([
  ".git",
  "node_modules",
  "dist",
  "out",
  "release",
  "target",
  "coverage",
]);

const limits = {
  mainIndex: {
    path: "apps/desktop/electron/main/index.ts",
    max: 1_500,
  },
  appStore: {
    path: "apps/desktop/src/stores/app-store.ts",
    max: 1_000,
  },
  newTypeScript: {
    extension: ".ts/.tsx",
    max: 800,
  },
  rust: {
    extension: ".rs",
    max: 1_000,
  },
};

/** 64 MiB: an order of magnitude above any plausible `ls-files` output here. */
const GIT_MAX_BUFFER = 64 * 1024 * 1024;

function git(args, maxBuffer) {
  return execFileSync("git", args, {
    cwd: root,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    ...(maxBuffer ? { maxBuffer } : {}),
  }).trimEnd();
}

function isSourcePath(filePath) {
  const segments = filePath.split("/");
  if (
    segments.some((segment) => excludedSegments.has(segment)) ||
    !sourceRoots.some(
      (sourceRoot) => filePath === sourceRoot || filePath.startsWith(sourceRoot + "/"),
    )
  ) {
    return false;
  }
  return sourceExtensions.has(extname(filePath));
}

function trackedSourceFiles() {
  // The pathspecs keep the scan to the roots this check measures, and the buffer
  // keeps a worktree with a large untracked directory from killing the process
  // with ENOBUFS before it can report anything.
  return git(
    ["ls-files", "-co", "--exclude-standard", "--", ...sourceRoots],
    GIT_MAX_BUFFER,
  )
    .split("\n")
    .filter(Boolean)
    .filter(isSourcePath)
    // A tracked file deleted in the worktree is still in the index: it has no
    // LOC to measure, and reading it would fail this check instead of reporting
    // a real budget breach.
    .filter((filePath) => existsSync(resolve(root, filePath)));
}

function locFor(filePath) {
  const text = readFileSync(resolve(root, filePath), "utf8");
  const newlineCount = (text.match(/\n/g) || []).length;
  return newlineCount + (text.length > 0 && !text.endsWith("\n") ? 1 : 0);
}

function collectMetrics(filePaths) {
  return filePaths
    .map((path) => ({ path, loc: locFor(path) }))
    .sort((left, right) => right.loc - left.loc || left.path.localeCompare(right.path));
}

function parseArgs() {
  const args = process.argv.slice(2);
  let base = process.env.ARCHITECTURE_BASE || "main";
  for (let index = 0; index < args.length; index += 1) {
    if (args[index] === "--base") {
      base = args[index + 1];
      index += 1;
    }
  }
  return { base };
}

function revisionExists(revision) {
  try {
    git(["rev-parse", "--verify", revision]);
    return true;
  } catch {
    return false;
  }
}

function fallbackBase() {
  try {
    return git(["rev-parse", "HEAD^"]);
  } catch {
    return null;
  }
}

function addedSourceFiles(base) {
  if (!base) return [];
  return git(["diff", "--name-only", "--diff-filter=A", base + "...HEAD"])
    .split("\n")
    .filter(Boolean)
    .filter(isSourcePath);
}

function readAllowlist() {
  const path = resolve(root, "docs/architecture/allowlist.json");
  if (!existsSync(path)) return { typescript: {}, rust: {}, typeEscapes: {} };
  const value = JSON.parse(readFileSync(path, "utf8"));
  return {
    typescript: value.typescript || {},
    rust: value.rust || {},
    typeEscapes: value.typeEscapes || {},
  };
}

/**
 * The `any` escapes in one file.
 *
 * AGENTS § 11 avoids `any` because it turns off the type system at the one place a
 * value from outside the program arrives. A count per package is the cheapest
 * honest measure: it cannot be satisfied by moving a cast to another file in the
 * same package, which is what a per-file ceiling would invite.
 */
const TYPE_ESCAPE_PATTERN = /\bas any\b|:\s*any\b|<any>|\bany\[\]/g;

export function countTypeEscapes(text) {
  return (text.match(TYPE_ESCAPE_PATTERN) || []).length;
}

/** The package a source path belongs to: `apps/<name>` or `packages/<name>`. */
export function packageOf(filePath) {
  const segments = filePath.split("/");
  if (segments.length < 2) return null;
  if (segments[0] === "apps" || segments[0] === "packages") return segments[0] + "/" + segments[1];
  return null;
}

/**
 * Whether this file's `any` casts are the ones the baseline counts: a test file
 * may cast a fixture, and generated or declaration files are not hand-written.
 */
function countsTypeEscapes(filePath) {
  if (!filePath.endsWith(".ts") && !filePath.endsWith(".tsx")) return false;
  if (filePath.endsWith(".d.ts")) return false;
  if (/\.test\.tsx?$/.test(filePath) || filePath.includes("/__tests__/")) return false;
  return true;
}

/** Per-package `any` counts over the files this check reads. */
function collectTypeEscapes(filePaths) {
  const counts = new Map();
  for (const filePath of filePaths) {
    if (!countsTypeEscapes(filePath)) continue;
    const pkg = packageOf(filePath);
    if (!pkg) continue;
    const found = countTypeEscapes(readFileSync(resolve(root, filePath), "utf8"));
    if (found > 0) counts.set(pkg, (counts.get(pkg) || 0) + found);
  }
  return counts;
}

/**
 * The `any` ratchet: a package may not gain escapes, and one that gained lines
 * without gaining escapes is fine. A package absent from the baseline is held to
 * zero, so a new package cannot introduce the first one silently.
 */
function checkTypeEscapes(baseline, counts) {
  let breach = false;
  const names = new Set([...Object.keys(baseline), ...counts.keys()]);
  for (const pkg of [...names].sort()) {
    const budget = typeof baseline[pkg] === "number" ? baseline[pkg] : 0;
    const actual = counts.get(pkg) || 0;
    if (actual > budget) {
      breach = true;
      failures.push(
        pkg +
          " has " +
          actual +
          " `any` escapes, over the recorded " +
          budget +
          ". Remove one, or raise the typeEscapes entry in docs/architecture/allowlist.json with a reason a reviewer can weigh.",
      );
    }
  }
  return breach;
}

function allowlistReason(entries, path) {
  const value = entries[path];
  if (typeof value === "string") return value;
  if (value && typeof value.reason === "string") return value.reason;
  return null;
}

function allowlistMaxLoc(entries, path) {
  const value = entries[path];
  return value && typeof value.maxLoc === "number" ? value.maxLoc : null;
}

/**
 * A grandfathered file may not grow. The entry records the LOC it had when the
 * ratchet was introduced, so a later change either shrinks it or raises the
 * ceiling deliberately in the same diff — where a reviewer sees it.
 *
 * An entry whose file no longer exists is a dead ceiling: it protects nothing
 * and reads as a live exemption, so the file that replaced it can grow into the
 * hole. Deleting such a file in the same change means deleting its entry.
 */
function checkAllowlistCeilings(entries, kind) {
  for (const [path, entry] of Object.entries(entries)) {
    if (!byPath.has(path)) {
      deadEntries += 1;
      failures.push(
        path +
          " is allowlisted but no longer exists (" +
          kind +
          "). Delete its entry; a ceiling on a missing file exempts whatever grows in its place",
      );
      continue;
    }
    const maxLoc = allowlistMaxLoc(entries, path);
    if (maxLoc === null) {
      failures.push(
        path +
          " is allowlisted without a maxLoc ceiling (" +
          kind +
          "); record the current LOC so the file cannot grow unnoticed",
      );
      continue;
    }
    const metric = byPath.get(path);
    if (metric.loc > maxLoc) {
      ceilingBreaches += 1;
      failures.push(
        formatEntry(metric) +
          " grew past its allowlisted ceiling of " +
          maxLoc +
          " LOC. Shrink it back, or raise maxLoc in docs/architecture/allowlist.json with a reason a reviewer can weigh.",
      );
    } else if (typeof entry === "object" && entry && !entry.reason) {
      failures.push(path + " is allowlisted without a reason");
    }
  }
}

let ceilingBreaches = 0;
let deadEntries = 0;

/** How many allowlisted files are over their ceiling, for the summary line. */
function allowlistCeilingBreachCount() {
  return ceilingBreaches;
}

function formatEntry(entry) {
  return entry.path + " (" + entry.loc + " LOC)";
}

const { base: requestedBase } = parseArgs();
const base = revisionExists(requestedBase) ? requestedBase : fallbackBase();
if (requestedBase && requestedBase !== base) {
  console.warn(
    "Architecture base " +
      requestedBase +
      " is unavailable; comparing added files with " +
      (base || "no base") +
      ".",
  );
}

const sourceFilePaths = trackedSourceFiles();
const metrics = collectMetrics(sourceFilePaths);
const byPath = new Map(metrics.map((entry) => [entry.path, entry]));
const allowlist = readAllowlist();
const failures = [];

const counts = new Map([
  [">500", metrics.filter((entry) => entry.loc > 500).length],
  [">1000", metrics.filter((entry) => entry.loc > 1_000).length],
  [">2000", metrics.filter((entry) => entry.loc > 2_000).length],
]);

for (const { path, max } of [limits.mainIndex, limits.appStore]) {
  const entry = byPath.get(path);
  if (!entry) {
    failures.push(path + " is missing");
  } else if (entry.loc > max) {
    failures.push(path + " is " + entry.loc + " LOC; maximum is " + max);
  }
}

checkAllowlistCeilings(allowlist.rust, "rust");
checkAllowlistCeilings(allowlist.typescript, "typescript");

const typeEscapes = collectTypeEscapes(sourceFilePaths);
checkTypeEscapes(allowlist.typeEscapes, typeEscapes);

const largeRust = metrics.filter(
  (entry) => extname(entry.path) === ".rs" && entry.loc > limits.rust.max,
);
for (const entry of largeRust) {
  if (!allowlistReason(allowlist.rust, entry.path)) {
    failures.push(
      formatEntry(entry) +
        " exceeds the Rust limit; add a documented entry to docs/architecture/allowlist.json",
    );
  }
}

const addedFiles = addedSourceFiles(base);
const largeNewTypeScript = addedFiles
  .map((path) => byPath.get(path))
  .filter(
    (entry) =>
      entry &&
      [".ts", ".tsx"].includes(extname(entry.path)) &&
      entry.loc > limits.newTypeScript.max &&
      !entry.path.endsWith(".d.ts"),
  );
for (const entry of largeNewTypeScript) {
  if (!allowlistReason(allowlist.typescript, entry.path)) {
    failures.push(
      formatEntry(entry) +
        " is a new TypeScript source file over " +
        limits.newTypeScript.max +
        " LOC; add a documented entry to docs/architecture/allowlist.json",
    );
  }
}

console.log("Architecture metrics");
console.log("Source files: " + metrics.length);
console.log("Total LOC: " + metrics.reduce((total, entry) => total + entry.loc, 0));
console.log("");
console.log("Largest 30 source files");
for (const entry of metrics.slice(0, 30)) {
  console.log("  " + formatEntry(entry));
}
console.log("");
console.log("LOC thresholds");
for (const threshold of [">500", ">1000", ">2000"]) {
  console.log("  " + threshold + ": " + counts.get(threshold));
}
console.log("");
console.log("Enforced limits");
console.log(
  "  " +
    limits.mainIndex.path +
    ": " +
    byPath.get(limits.mainIndex.path)?.loc +
    " / " +
    limits.mainIndex.max,
);
console.log(
  "  " +
    limits.appStore.path +
    ": " +
    byPath.get(limits.appStore.path)?.loc +
    " / " +
    limits.appStore.max,
);
console.log("  New TS/TSX limit: " + limits.newTypeScript.max + " LOC");
console.log("  Rust limit: " + limits.rust.max + " LOC");
console.log(
  "  Rust exemptions: " +
    largeRust.filter((entry) => allowlistReason(allowlist.rust, entry.path)).length,
);
console.log(
  "  New TS/TSX files checked: " +
    (base ? addedFiles.length : "skipped; no usable base"),
);
console.log(
  "  `any` escapes: " +
    [...typeEscapes.entries()]
      .sort((left, right) => right[1] - left[1])
      .map(([pkg, count]) => pkg + "=" + count)
      .join(", "),
);
console.log(
  "  Allowlist ceilings: " +
    (Object.keys(allowlist.typescript).length + Object.keys(allowlist.rust).length) +
    " files, " +
    allowlistCeilingBreachCount() +
    " over, " +
    deadEntries +
    " pointing at deleted files",
);

if (largeNewTypeScript.length > 0) {
  console.log("");
  console.log("New large TS/TSX files");
  for (const entry of largeNewTypeScript) console.log("  " + formatEntry(entry));
}

if (failures.length > 0) {
  console.error("");
  console.error("Architecture check failed");
  for (const failure of failures) console.error("  " + failure);
  process.exitCode = 1;
} else {
  console.log("");
  console.log("Architecture check passed");
}
