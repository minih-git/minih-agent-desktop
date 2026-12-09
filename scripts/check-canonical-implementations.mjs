#!/usr/bin/env node
/**
 * Canonical-implementation guard.
 *
 * Usage:
 *   node scripts/check-canonical-implementations.mjs          # verify
 *   node scripts/check-canonical-implementations.mjs --write  # regenerate the table
 *
 * One business concept has one canonical implementation. This check reads
 * `docs/architecture/canonical-implementations.json` and, for every concept,
 * scans the tracked sources under `apps/`, `packages/`, and `crates/` for the forbidden
 * patterns that mean "a second copy was written here". A hit that is not covered
 * by an allow entry fails the check.
 *
 * `docs/architecture/canonical-implementations.md` is generated from the JSON so
 * a person or an agent can find the canonical module without reading the
 * registry. Without `--write` a stale table fails the check: the two views
 * cannot drift.
 *
 * The file list comes from `git ls-files` with pathspecs and a large buffer, so a
 * worktree with big untracked directories cannot overflow the scan.
 */
import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const registryPath = join(root, "docs/architecture/canonical-implementations.json");
const tablePath = join(root, "docs/architecture/canonical-implementations.md");

export const SCAN_PATHSPECS = ["apps", "packages", "crates"];
const MAX_BUFFER = 64 * 1024 * 1024;

/** @typedef {{regex: string, message: string}} ForbiddenPattern */
/** @typedef {{glob: string, reason: string}} AllowEntry */
/** @typedef {{id: string, concept: string, canonical: string, exports: string[], rule: string, patterns: ForbiddenPattern[], allow: AllowEntry[]}} Concept */

/** Tracked files under the scanned roots; deleted-but-indexed paths are dropped. */
function trackedFiles() {
  const output = execFileSync(
    "git",
    ["ls-files", "-z", "--", ...SCAN_PATHSPECS],
    { cwd: root, encoding: "utf8", maxBuffer: MAX_BUFFER, stdio: ["ignore", "pipe", "pipe"] },
  );
  return output.split("\0").filter(Boolean);
}

function globToRegExp(glob) {
  let out = "";
  for (let index = 0; index < glob.length; index += 1) {
    const char = glob[index];
    if (char === "*" && glob[index + 1] === "*") {
      out += ".*";
      index += 1;
      if (glob[index + 1] === "/") index += 1;
      continue;
    }
    if (char === "*") {
      out += "[^/]*";
      continue;
    }
    out += char.replace(/[.+?^${}()|[\]\\]/g, "\\$&");
  }
  return new RegExp(`^${out}$`);
}

/**
 * Whether an allow entry covers this file — and, when the entry names a `match`
 * pattern, this particular line.
 *
 * A whole-file allow is the weakness of this guard: the newest copy of a concept
 * almost always lands in a file that already has one, and a glob over the whole
 * file cannot see it. An entry may therefore carry `match`, a regex over the line
 * text, which exempts only the lines it names. A whole-file entry must say why the
 * file is exempt in full.
 */
function isAllowed(matchers, filePath, line) {
  return matchers.some(
    (matcher) =>
      matcher.glob.test(filePath) && (matcher.match === null || matcher.match.test(line)),
  );
}

/** One allow list compiled once, so the scan does not rebuild a regex per line. */
function compileAllows(concept) {
  return concept.allow.map((entry) => ({
    glob: globToRegExp(entry.glob),
    match: entry.match === undefined ? null : new RegExp(entry.match),
  }));
}

/**
 * Allow entries that exempted nothing.
 *
 * An entry goes dead in two ways: the file it names was deleted, or the code it
 * excused was replaced by a call to the canonical module. Either way the entry
 * stays in the registry looking like a considered decision, and the next reader
 * cannot tell it from a live one. A dead entry fails the check so it is removed
 * in the same change that killed it.
 *
 * A whole-file entry is dead by the *same* rule as a scoped one: it must cover at
 * least one line the concept's patterns match. Treating "the file still exists" as
 * enough hid the commonest kind of rot — an exemption whose call site was
 * rewritten months ago and which now exempts nothing while still reading like a
 * decision.
 *
 * The two entries that are not exemptions are marked, not inferred. `canonical`
 * names the module the concept lives in, and `tests` names a behaviour table; the
 * canonical module may match its own patterns (that is what it is), and a test
 * builds the shapes a boundary must read rather than a second implementation.
 * Neither is dead when it matches nothing.
 */
export function findDeadAllows(concepts, files, readFile = (path) => readFileSync(join(root, path), "utf8")) {
  const dead = [];
  for (const concept of concepts) {
    const patterns = concept.patterns.map((pattern) => new RegExp(pattern.regex));
    const texts = new Map();
    for (const entry of concept.allow) {
      if (entry.canonical === true || entry.tests === true) continue;
      const matcher = globToRegExp(entry.glob);
      const lineMatcher = entry.match === undefined ? null : new RegExp(entry.match);
      let covered = false;
      for (const filePath of files) {
        if (!matcher.test(filePath)) continue;
        if (!texts.has(filePath)) texts.set(filePath, readFile(filePath).split("\n"));
        const hit = texts
          .get(filePath)
          .some(
            (line) =>
              (lineMatcher === null || lineMatcher.test(line)) &&
              patterns.some((pattern) => pattern.test(line)),
          );
        if (hit) {
          covered = true;
          break;
        }
      }
      if (!covered) dead.push({ concept: concept.id, entry });
    }
  }
  return dead;
}

/**
 * Every violation in the tracked sources: the concept, the file, the line, the
 * matched text, and the message the registry gives for that pattern.
 */
export function findViolations(concepts, files, readFile = (path) => readFileSync(join(root, path), "utf8")) {
  const violations = [];
  for (const concept of concepts) {
    const patterns = concept.patterns.map((pattern) => ({
      ...pattern,
      test: new RegExp(pattern.regex),
    }));
    const matchers = compileAllows(concept);
    for (const filePath of files) {
      const text = readFile(filePath);
      const lines = text.split("\n");
      for (let index = 0; index < lines.length; index += 1) {
        if (isAllowed(matchers, filePath, lines[index])) continue;
        for (const pattern of patterns) {
          if (pattern.test.test(lines[index])) {
            violations.push({
              concept: concept.id,
              file: filePath,
              line: index + 1,
              text: lines[index].trim(),
              message: pattern.message,
            });
          }
        }
      }
    }
  }
  return violations;
}

/** The generated table a person or an agent reads to find the canonical module. */
export function renderTable(concepts) {
  const lines = [
    "# Canonical implementations",
    "",
    "<!-- Generated by `node scripts/check-canonical-implementations.mjs --write`. -->",
    "<!-- Edit docs/architecture/canonical-implementations.json, then re-run it. -->",
    "",
    "Before writing a helper, look it up here. One business concept has one",
    "canonical implementation; `pnpm lint` fails when a second copy appears in a",
    "tracked source file without a recorded reason.",
    "",
  ];
  for (const concept of [...concepts].sort((left, right) => left.id.localeCompare(right.id))) {
    lines.push(`## ${concept.id}: ${concept.concept}`, "");
    lines.push(`- Canonical module: \`${concept.canonical}\``);
    lines.push(`- Exports: ${concept.exports.map((name) => `\`${name}\``).join(", ")}`);
    lines.push(`- Rule: ${concept.rule}`, "");
    lines.push("Forbidden outside the canonical module:", "");
    for (const pattern of concept.patterns) {
      lines.push(`- \`${pattern.regex}\` — ${pattern.message}`);
    }
    if (concept.allow.length > 0) {
      lines.push("", "Allowed with a reason:", "");
      for (const entry of concept.allow) {
        const scope =
          entry.canonical === true
            ? " [canonical]"
            : entry.tests === true
              ? " [tests]"
              : entry.match === undefined
                ? ""
                : ` [line: \`${entry.match}\`]`;
        lines.push(`- \`${entry.glob}\`${scope} — ${entry.reason}`);
      }
    }
    lines.push("");
  }
  return `${lines.join("\n").trimEnd()}\n`;
}

function main() {
  const write = process.argv.includes("--write");
  const registry = JSON.parse(readFileSync(registryPath, "utf8"));
  /** @type {Concept[]} */
  const concepts = registry.concepts;
  if (!Array.isArray(concepts) || concepts.length === 0) {
    console.error("canonical-implementations: the registry lists no concepts");
    process.exit(1);
  }

  let failed = false;
  const table = renderTable(concepts);
  if (write) {
    writeFileSync(tablePath, table);
    console.log(`canonical-implementations: wrote ${relative(root, tablePath)} (${concepts.length} concepts)`);
  } else {
    let current = "";
    try {
      current = readFileSync(tablePath, "utf8");
    } catch {
      console.error(`canonical-implementations: ${relative(root, tablePath)} is missing; run with --write`);
      failed = true;
    }
    if (!failed && current !== table) {
      console.error(
        `canonical-implementations: ${relative(root, tablePath)} is stale; run with --write`,
      );
      failed = true;
    }
  }

  const violations = findViolations(concepts, trackedFiles());
  for (const violation of violations) {
    console.error(`${violation.file}:${violation.line}: ${violation.concept}: ${violation.message}`);
    console.error(`    ${violation.text}`);
  }
  if (violations.length > 0) {
    console.error(
      `\ncanonical-implementations: ${violations.length} violation(s). Use the canonical module, or record a reason in docs/architecture/canonical-implementations.json.`,
    );
    failed = true;
  }

  const dead = findDeadAllows(concepts, trackedFiles());
  for (const { concept, entry } of dead) {
    console.error(
      `canonical-implementations: ${concept}: the allow entry for ${entry.glob}` +
        (entry.match === undefined ? "" : ` matching ${entry.match}`) +
        " exempts nothing any more; delete it.",
    );
  }
  if (dead.length > 0) failed = true;

  if (failed) process.exit(1);
  console.log(`canonical-implementations: ${concepts.length} concepts, no violations.`);
}

if (process.argv[1] && import.meta.url === new URL(`file://${process.argv[1]}`).href) {
  main();
}
