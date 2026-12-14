/**
 * A `net.fetch` response body that is never read or cancelled keeps a 2 MB
 * read-only pipe mapped in the Electron main process for the life of the process
 * (V8 does not account for it). Measured in a controlled build: one unconsumed
 * body per call, one permanent 2 MB region per call, unread after `global.gc()`.
 *
 * These tests pin the two halves of the fix:
 *
 * 1. the helpers always end with the body consumed, cancelled, or released on
 *    failure — including when the read throws;
 * 2. the Main-side call sites that only look at a status release the body, and a
 *    new status-only `fetch` path cannot appear without a body decision.
 */
import assert from "node:assert/strict";
import { readFile, readdir } from "node:fs/promises";
import { dirname, join } from "node:path";
import { register } from "node:module";
import { test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
register(pathToFileURL(join(here, "helpers/ts-import-hooks.mjs")));

const MAIN = join(here, "..", "electron", "main");
const {
  readResponseBody,
  readResponseExcerpt,
  readResponseJson,
  readResponseText,
} = await import("../electron/main/http-response-body.ts");

/**
 * A Response stand-in that reports whether its body was READ. Measured on this
 * build: `cancel()` alone leaves the 2 MB pipe mapped, exactly like never
 * touching the body; only reading it to the end releases it.
 */
function trackedResponse({ body = null, json, text, chunks } = {}) {
  const calls = { read: 0, cancel: 0, text: 0 };
  const stream =
    body === null
      ? null
      : {
          async *[Symbol.asyncIterator]() {
            calls.read++;
            for (const chunk of chunks ?? [new Uint8Array([1])]) yield chunk;
            if (chunks === "throw") throw new Error("stream error");
          },
          cancel: async () => { calls.cancel++; },
        };
  return {
    calls,
    response: {
      body: stream,
      ...(json === "absent"
        ? {}
        : { json: async () => { if (json === undefined) throw new Error("bad json"); return json; } }),
      text: async () => {
        calls.text++;
        if (text === undefined) throw new Error("bad text");
        return text;
      },
    },
  };
}

test("discarding a body reads it to the end instead of cancelling it", async () => {
  const withBody = trackedResponse({ body: {}, chunks: [new Uint8Array([1]), new Uint8Array([2])] });
  await readResponseBody(withBody.response);
  assert.equal(withBody.calls.read, 1, "the body is drained, which is what releases the pipe");
  assert.equal(withBody.calls.cancel, 0, "cancel() alone leaves the pipe mapped");

  // No body at all is a well-formed empty answer, not an error.
  const withoutBody = trackedResponse();
  await readResponseBody(withoutBody.response);
  assert.equal(withoutBody.calls.read, 0);

  // A stream that errors mid-read is already released by Chromium.
  const failing = trackedResponse({ body: {}, chunks: "throw" });
  await readResponseBody(failing.response);
});

test("reading JSON parses the body and releases the pipe", async () => {
  // `json()` is the reader that drains the data pipe; it stays the first choice.
  const viaJson = trackedResponse({ body: {}, text: '{"value":1}', json: { value: 1 } });
  assert.deepEqual(await readResponseJson(viaJson.response), { value: 1 });

  // A response with no JSON reader still gets a fully read body.
  const viaText = trackedResponse({ body: {}, text: '{"value":2}', json: "absent" });
  assert.deepEqual(await readResponseJson(viaText.response), { value: 2 });
  assert.equal(viaText.calls.text, 1, "the body was read to the end");

  const bad = trackedResponse({ body: {}, text: "{not json", json: "absent" });
  await assert.rejects(() => readResponseJson(bad.response));
  assert.equal(bad.calls.text, 1, "the body was still read to the end");
});

test("reading text returns the body and reports a failed read", async () => {
  const ok = trackedResponse({ body: {}, text: "hello" });
  assert.equal(await readResponseText(ok.response), "hello");

  const bad = trackedResponse({ body: {}, text: undefined });
  await assert.rejects(() => readResponseText(bad.response));

  const empty = trackedResponse();
  assert.equal(await readResponseBody(empty.response), undefined, "an empty response drains to nothing");
});

test("an error excerpt truncates without leaving the body unread", async () => {
  const ok = trackedResponse({ body: {}, text: "x".repeat(500) });
  assert.equal((await readResponseExcerpt(ok.response, 10)).length, 10);
  assert.equal(ok.calls.text, 1);

  const bad = trackedResponse({ body: {}, text: undefined });
  assert.equal(await readResponseExcerpt(bad.response), "");
});

/**
 * The guard that keeps the class of bug from returning: a Main module that
 * inspects `response.ok` / `response.status` and then leaves the function must
 * either read the body through one of the helpers or release it explicitly.
 */
async function mainSources(dir) {
  const entries = await readdir(dir, { withFileTypes: true });
  const out = [];
  for (const entry of entries) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === "node_modules") continue;
      out.push(...(await mainSources(path)));
    } else if (entry.name.endsWith(".ts") && !entry.name.endsWith(".test.ts")) {
      out.push(path);
    }
  }
  return out;
}

/**
 * The regression half: every Main `fetch` site that inspects a status instead of
 * reading the body must settle it through the shared helpers. Each entry names
 * the module and the shape that must be present, so dropping a helper (or
 * rewriting the branch back to a bare `throw`) fails here rather than after a
 * multi-hour session fills the address space.
 */
const SETTLED_SITES = [
  { file: "mcp-oauth.ts", shapes: ["readResponseBody(probeRes)", "readResponseBody(res)", "readResponseJson(res)", "readResponseExcerpt(res)", "readResponseExcerpt(tokenRes)"] },
  { file: "minih-router-client.ts", shapes: ["readResponseBody(response)", "readResponseJson(response)"] },
  { file: "update-source.ts", shapes: ["readResponseBody(response)", "readResponseJson(response)"] },
  { file: "remote/ssh-bootstrap.ts", shapes: ["readResponseBody(response)", "readResponseText(response)"] },
  { file: "services/plugin-services.ts", shapes: ["readResponseBody(response)", "readResponseJson(response)"] },
  { file: "vendor-live-models.ts", shapes: ["readResponseBody(response)", "readResponseJson(response)", "readResponseText(response)"] },
  { file: "network-proxy.ts", shapes: ["readResponseBody(res)"] },
  { file: "plugin-mcp.ts", shapes: ["readResponseBody(response)"] },
  { file: "plugin-net-fetch.ts", shapes: ["readResponseBody(res)", "readResponseText(res)"] },
  { file: "public-https-fetch.ts", shapes: ["readResponseJson(response)", "readResponseText(response)"] },
  { file: "models-dev-catalog.ts", shapes: ["readResponseJson(response)"] },
  { file: "model-discovery.ts", shapes: ["readResponseJson(res)"] },
  { file: "mcp-registry-catalog.ts", shapes: ["readResponseBody(response)", "readResponseText(response)"] },
  { file: "jev-probe.ts", shapes: ["readResponseExcerpt(response"] },
  { file: "remote/gateway-link/account-desktop-client.ts", shapes: ["readResponseJson<Record<string, unknown>>(response)"] },
];

test("every settled fetch site keeps its body decision", async () => {
  const missing = [];
  for (const site of SETTLED_SITES) {
    const source = await readFile(join(MAIN, site.file), "utf8");
    for (const shape of site.shapes) {
      if (!source.includes(shape)) missing.push(`${site.file}: ${shape}`);
    }
  }
  assert.deepEqual(missing, [], `these body decisions are gone:\n${missing.join("\n")}`);
});

test("the helper module is the only place that reads a Main fetch body raw", async () => {
  // A new `response.json()` / `response.text()` outside the helpers re-opens the
  // leak: the text is consumed but an early throw after it leaves the pipe
  // mapped, and the next author has no reminder that a body needs settling.
  const sources = await mainSources(MAIN);
  const offenders = [];
  for (const path of sources) {
    const source = await readFile(path, "utf8");
    if (!/(^|[\s=(,])(?:net\.|ses\.)?fetch\(|fetchImpl\(/.test(source)) continue;
    for (const line of source.split("\n")) {
      if (/\b(?:response|res|probeRes|tokenRes|tokenResponse)\.(?:json|text|arrayBuffer)\(/.test(line)) {
        offenders.push(`${path.slice(MAIN.length + 1)}: ${line.trim()}`);
      }
    }
  }
  assert.deepEqual(offenders, [], `read bodies through http-response-body.ts:\n${offenders.join("\n")}`);
});
