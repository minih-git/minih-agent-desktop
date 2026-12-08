import { expect, it } from "vitest";
import { formatModelKey, parseModelKey } from "./model-key.js";

it("round-trips a plain key", () => {
  expect(formatModelKey({ providerId: "openai", modelId: "gpt-5" })).toBe("openai/gpt-5");
  expect(parseModelKey("openai/gpt-5")).toEqual({ providerId: "openai", modelId: "gpt-5" });
});

it("splits at the first slash, so a model id may contain one", () => {
  expect(parseModelKey("openrouter/meta-llama/llama-3")).toEqual({
    providerId: "openrouter",
    modelId: "meta-llama/llama-3",
  });
  expect(parseModelKey("p1/a/b/c")).toEqual({ providerId: "p1", modelId: "a/b/c" });
});

it("rejects a key with an empty part or no slash", () => {
  for (const key of ["", "/", "/model", "provider/", "no-slash", "/x", "x/"]) {
    expect(parseModelKey(key)).toBeNull();
  }
});

it("does not trim, because a stored key is compared with a stored key", () => {
  expect(parseModelKey(" p1/m1")).toEqual({ providerId: " p1", modelId: "m1" });
  expect(parseModelKey("p1/m1 ")).toEqual({ providerId: "p1", modelId: "m1 " });
  expect(parseModelKey("p1 / m1")).toEqual({ providerId: "p1 ", modelId: " m1" });
});

it("formats without validating, so a caller owns what it passes", () => {
  expect(formatModelKey({ providerId: "", modelId: "m1" })).toBe("/m1");
});
