/**
 * [INPUT]: Enabled role fixtures and the session creation parameter factory.
 * [OUTPUT]: Schema contracts for optional catalog-bound session roles.
 * [POS]: Agent-runtime declaration regression coverage, independent of providers.
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */
import { Type } from "@earendil-works/pi-ai";
import type { SubagentDefinition } from "@minih-agent/shared";
import { Check } from "typebox/value";
import { describe, expect, it } from "vitest";

import { sessionCreateParameters, sessionToolParameters } from "./session-tools.js";

const role = (name: string): SubagentDefinition => ({
  name,
  description: `The ${name} role.`,
  tools: ["Read"],
  prompt: "Read the task.",
  source: "user",
});

describe("SessionCreate catalog-bound parameters", () => {
  it("omits the role selector when no enabled definitions exist", () => {
    const schema = Type.Object(sessionCreateParameters([]));
    expect(Object.keys(schema.properties).sort()).toEqual(["model", "title"]);
    expect(schema.required).toEqual(["title"]);
    expect(Check(schema, { title: "Review" })).toBe(true);
    expect(Check(schema, { title: "Review", model: "fixture/reviewer" })).toBe(true);
    expect(Check(schema, {})).toBe(false);
  });

  it.each([
    { names: ["reviewer"] },
    { names: ["reviewer", "implementer"] },
  ])(
    "accepts only enabled roles from $names while keeping the selector optional",
    ({ names }) => {
      const schema = Type.Object(sessionCreateParameters(names.map(role)));
      expect(schema.required).toEqual(["title"]);
      expect(Check(schema, { title: "Review" })).toBe(true);
      for (const agent of names) {
        expect(Check(schema, { title: "Review", agent })).toBe(true);
      }
      for (const agent of ["", "invented-role", "disabled-role", "none"]) {
        expect(Check(schema, { title: "Review", agent })).toBe(false);
      }
      expect(Check(schema, { title: "Review", agent: null })).toBe(false);
      expect(Check(schema, { title: "Review", agent: names[0], model: "fixture/reviewer" })).toBe(true);
    },
  );

  it("rebuilds from the current catalog without mutating the base parameters", () => {
    const first = Type.Object(sessionCreateParameters([role("reviewer")]));
    const second = Type.Object(sessionCreateParameters([role("implementer")]));
    const empty = Type.Object(sessionCreateParameters([]));
    expect(Check(first, { title: "Review", agent: "reviewer" })).toBe(true);
    expect(Check(second, { title: "Review", agent: "reviewer" })).toBe(false);
    expect(Check(second, { title: "Review", agent: "implementer" })).toBe(true);
    expect(empty.properties).not.toHaveProperty("agent");
    expect(sessionToolParameters.SessionCreate).not.toHaveProperty("agent");
    expect(empty.properties.model).toEqual(first.properties.model);
  });
});
