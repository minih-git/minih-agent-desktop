import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import { projectDisplayName, projectPathKey } from "./project-path.js";

/** Read from disk, not bundled: the Rust test reads the same file. */
const fixture = JSON.parse(
  readFileSync(new URL("../fixtures/project-path.fixture.json", import.meta.url), "utf8"),
) as { keys: Array<{ input: string | null; key: string | null; why: string }> };

/*
 * The key rule is shared with Rust: this table is the same JSON file
 * `crates/host-core/src/db/tests.rs` reads, so the authority and this mirror
 * cannot drift. A row added here is asserted on both sides.
 */
for (const row of fixture.keys) {
  it(`projectPathKey(${JSON.stringify(row.input)}) → ${JSON.stringify(row.key)} (${row.why})`, () => {
    expect(projectPathKey(row.input)).toBe(row.key);
  });
}

it("a drive root keeps its separator, which is the bug two copies had", () => {
  // `/\/+$/` turns `C:/` into `C:`; the key must stay `C:/`.
  expect(projectPathKey("C:\\")).toBe("C:/");
  expect(projectPathKey("C:/")).toBe("C:/");
  expect(projectPathKey("//?/C:/")).toBe("C:/");
});

it("the extended-length prefix is only stripped from a drive path", () => {
  expect(projectPathKey("//?/UNC/server/share")).toBe("//?/UNC/server/share");
  expect(projectPathKey("\\\\?\\C:\\Users\\mi")).toBe("C:/Users/mi");
});

it("keys are case-sensitive, because the platform decides identity", () => {
  expect(projectPathKey("/Users/Mi/App")).not.toBe(projectPathKey("/Users/mi/app"));
});

it("the label falls back to the last segment, then to the path itself", () => {
  expect(projectDisplayName("/Users/mi/app")).toBe("app");
  expect(projectDisplayName("C:\\Users\\mi\\app\\")).toBe("app");
  expect(projectDisplayName("/")).toBe("/");
  expect(projectDisplayName(null)).toBeNull();
  expect(projectDisplayName("   ")).toBe("   ");
});

it("a saved name wins, and a whitespace-only name does not blank the row", () => {
  expect(projectDisplayName("/Users/mi/app", " My App ")).toBe("My App");
  // The bug: a name of spaces used to win and render an empty label.
  expect(projectDisplayName("/Users/mi/app", "   ")).toBe("app");
  expect(projectDisplayName("/Users/mi/app", "")).toBe("app");
});

it("a whitespace-only saved name still beats a missing path", () => {
  // With no path there is no segment to fall back to, and the saved name is
  // blank, so the answer is "nothing to show".
  expect(projectDisplayName(null, "  ")).toBeNull();
});
