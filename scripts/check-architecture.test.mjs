import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";

/*
 * The size ratchet, proven on throwaway repositories.
 *
 * Two things are being pinned here, both of which have failed in practice:
 *
 *  1. An allowlisted file may not grow past its recorded `maxLoc`. Before this,
 *     an entry was a permanent free pass: the file could double and the check
 *     still passed.
 *  2. The file scan survives a workspace with a large untracked directory. The
 *     old invocation (`git ls-files -co --exclude-standard`, no pathspec, no
 *     `maxBuffer`) died with ENOBUFS before it could report anything.
 *
 * Every case runs the real script in its own repository, so the proof is the
 * script's exit code, not a re-implementation of its logic.
 */

const script = new URL("./check-architecture.mjs", import.meta.url).pathname;

/** A throwaway git repo with `files` written, an allowlist, and a base commit. */
function fixtureRepo(files, allowlist) {
  const root = mkdtempSync(join(tmpdir(), "pi-arch-fixture-"));
  const git = (args) =>
    execFileSync("git", args, { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  git(["init", "-q", "-b", "main"]);
  git(["config", "user.email", "fixture@example.com"]);
  git(["config", "user.name", "fixture"]);
  // The two files the checker requires to exist, so a fixture only adds cases.
  const required = {
    "apps/desktop/electron/main/index.ts": "export const main = 1;\n",
    "apps/desktop/src/stores/app-store.ts": "export const store = 1;\n",
  };
  for (const [path, content] of Object.entries({ ...required, ...files })) {
    const target = join(root, path);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, content);
  }
  if (allowlist) {
    mkdirSync(join(root, "docs/architecture"), { recursive: true });
    writeFileSync(join(root, "docs/architecture/allowlist.json"), JSON.stringify(allowlist, null, 2));
  }
  git(["add", "-A"]);
  git(["commit", "-q", "-m", "fixture"]);
  return { root, git };
}

function run(root) {
  try {
    const stdout = execFileSync(process.execPath, [script, "--base", "HEAD"], {
      cwd: root,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      maxBuffer: 64 * 1024 * 1024,
    });
    return { status: 0, output: stdout };
  } catch (error) {
    return { status: error.status ?? 1, output: `${error.stdout ?? ""}${error.stderr ?? ""}` };
  }
}

const lines = (count) => Array.from({ length: count }, (_, index) => `// line ${index}`).join("\n") + "\n";

test("an allowlisted file at its ceiling passes", (t) => {
  const { root } = fixtureRepo(
    { "packages/big/src/hot.ts": lines(900) },
    { typescript: { "packages/big/src/hot.ts": { maxLoc: 900, reason: "historical" } }, rust: {} },
  );
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const result = run(root);
  assert.equal(result.status, 0, result.output);
});

test("an allowlisted file that grew past its ceiling fails", (t) => {
  const { root } = fixtureRepo(
    // The file is the same size as in the passing case; only its recorded
    // ceiling is lower, which is what a real "it grew" diff looks like.
    { "packages/big/src/hot.ts": lines(900) },
    { typescript: { "packages/big/src/hot.ts": { maxLoc: 800, reason: "historical" } }, rust: {} },
  );
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const result = run(root);
  assert.equal(result.status, 1, "growth must fail the check");
  assert.match(result.output, /grew past its allowlisted ceiling of 800 LOC/);
  assert.match(result.output, /Shrink it back, or raise maxLoc/);
});

test("an allowlist entry without a ceiling fails, so a free pass cannot be added", (t) => {
  const { root } = fixtureRepo(
    { "packages/big/src/hot.ts": lines(20) },
    { typescript: { "packages/big/src/hot.ts": "a reason but no ceiling" }, rust: {} },
  );
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const result = run(root);
  assert.equal(result.status, 1);
  assert.match(result.output, /without a maxLoc ceiling/);
});

test("a rust file over the limit with a ceiling is reported the same way", (t) => {
  const { root } = fixtureRepo(
    { "crates/host-core/src/big.rs": lines(1_100) },
    { typescript: {}, rust: { "crates/host-core/src/big.rs": { maxLoc: 1_050, reason: "historical" } } },
  );
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const result = run(root);
  assert.equal(result.status, 1);
  assert.match(result.output, /grew past its allowlisted ceiling of 1050 LOC/);
});

test("an entry left behind by a deleted file fails, so its ceiling cannot shelter a replacement", (t) => {
  const { root } = fixtureRepo(
    { "packages/big/src/replacement.ts": lines(900) },
    {
      typescript: {},
      rust: { "crates/host-core/src/deleted.rs": { maxLoc: 1_142, reason: "historical" } },
    },
  );
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const result = run(root);
  assert.equal(result.status, 1, "a ceiling on a missing file must fail the check");
  assert.match(result.output, /crates\/host-core\/src\/deleted\.rs is allowlisted but no longer exists/);
  assert.match(result.output, /0 over, 1 pointing at deleted files/);
});

test("a large untracked directory no longer breaks the scan", (t) => {
  const { root } = fixtureRepo(
    { "packages/small/src/ok.ts": "export const x = 1;\n" },
    { typescript: {}, rust: {} },
  );
  t.after(() => rmSync(root, { recursive: true, force: true }));
  // Enough untracked paths to exceed `execFileSync`'s default 1 MiB buffer, which
  // is what made the old invocation die with ENOBUFS. Long names keep the fixture
  // small; the directory sits outside the measured roots, where real junk
  // (`.artifacts/`, `target/`) lives.
  const junk = join(root, ".artifacts/bulk");
  mkdirSync(junk, { recursive: true });
  const name = "n".repeat(180);
  for (let index = 0; index < 6_000; index += 1) {
    writeFileSync(join(junk, `${name}-${index}.js`), "x");
  }

  // The old invocation, reproduced verbatim: no pathspec, no buffer.
  let oldFailure = null;
  try {
    execFileSync("git", ["ls-files", "-co", "--exclude-standard"], {
      cwd: root,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });
  } catch (error) {
    oldFailure = error.code ?? "unknown";
  }
  assert.equal(oldFailure, "ENOBUFS", "the old invocation must be shown to overflow");

  const result = run(root);
  assert.equal(result.status, 0, result.output);
  assert.match(result.output, /Architecture check passed/);
});

test("a package that adds an `any` escape fails, and the count is printed", (t) => {
  const { root } = fixtureRepo(
    { "packages/typed/src/cast.ts": "export const first: any = 1;\nexport const second = 2;\n" },
    { typescript: {}, rust: {}, typeEscapes: { "packages/typed": 1 } },
  );
  t.after(() => rmSync(root, { recursive: true, force: true }));
  // The fixture is committed with one escape and the baseline says one, so the
  // first run passes and proves the baseline itself is honoured.
  assert.equal(run(root).status, 0);

  writeFileSync(
    join(root, "packages/typed/src/cast.ts"),
    "export const first: any = 1;\nexport const second: any = 2;\n",
  );
  const grown = run(root);
  assert.equal(grown.status, 1, grown.output);
  assert.match(grown.output, /packages\/typed has 2 `any` escapes, over the recorded 1/);
  // The summary line is how a reader sees the real numbers without opening files.
  assert.match(grown.output, /`any` escapes: packages\/typed=2/);
});

test("a package that removes an escape passes, without touching the baseline", (t) => {
  const { root } = fixtureRepo(
    { "packages/typed/src/cast.ts": "export const clean = 1;\n" },
    { typescript: {}, rust: {}, typeEscapes: { "packages/typed": 3 } },
  );
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const result = run(root);
  assert.equal(result.status, 0, result.output);
});

test("a package nobody recorded is held to zero", (t) => {
  const { root } = fixtureRepo(
    { "packages/fresh/src/cast.ts": "export const first = 1 as any;\n" },
    { typescript: {}, rust: {}, typeEscapes: {} },
  );
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const result = run(root);
  assert.equal(result.status, 1, result.output);
  assert.match(result.output, /packages\/fresh has 1 `any` escapes, over the recorded 0/);
});

test("a test file's casts are not counted as escapes", (t) => {
  const { root } = fixtureRepo(
    { "packages/typed/src/cast.test.ts": "const fixture = {} as any;\n" },
    { typescript: {}, rust: {}, typeEscapes: {} },
  );
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const result = run(root);
  assert.equal(result.status, 0, result.output);
});
