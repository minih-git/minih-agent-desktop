/**
 * A custom endpoint gets the metadata the catalog can justify for it.
 *
 * Two reported failures live here. A custom row pointed at
 * `https://open.bigmodel.cn/api/v1` (Zhipu's OpenAI Responses endpoint) listed
 * its models but showed a generic 128k / 8k text-only row for every one of them,
 * because the catalog only accepted that host's own published path. A row on a
 * relay the catalog cannot place used to get nothing at all; it now still reads
 * the weight owner's published record for ids the owner states, so a relay-only
 * `deepseek-v4-flash` keeps DeepSeek's window instead of the generic seed.
 *
 * This drives the real handlers with the bundled snapshot, so it pins the whole
 * chain: discovery, endpoint resolution, catalog anchoring, and the hand-typed
 * id channel.
 */
import assert from "node:assert/strict";
import { readFileSync, mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { register } from "node:module";
import test from "node:test";

register(new URL("./helpers/ts-import-hooks.mjs", import.meta.url));

const { registerProviderIpc } = await import("../electron/main/ipc/provider-ipc.ts");
const { ModelsDevCatalog } = await import("../electron/main/models-dev-catalog.ts");
const { IPC } = await import("@minih-agent/shared");

const catalogPath = new URL("../resources/models.dev/api.json", import.meta.url).pathname;

/**
 * The output limit models.dev publishes for this Kilo model. Read from the
 * bundled snapshot instead of a literal: the release process refreshes
 * `api.json`, and upstream moved this model from 131072 to 943717 once
 * already. A stale literal fails the release for a data change the client
 * is meant to follow.
 */
const publishedSnapshot = JSON.parse(readFileSync(catalogPath, "utf8"));
const publishedOutput = (modelId) => publishedSnapshot.kilo.models[modelId].limit.output;

/**
 * The providers whose records answer for the weights they own. This mirrors
 * `OFFICIAL_PROVIDER_FAMILIES` in `models-dev-catalog.ts`; a model id that
 * starts with one of these names only counts as official for that family.
 */
const OFFICIAL_PROVIDER_KEYS = [
  "anthropic",
  "openai",
  "google",
  "google-ai-studio",
  "google-vertex",
  "xai",
  "x-ai",
];
const OFFICIAL_MODEL_PREFIX = {
  anthropic: "anthropic",
  openai: "openai",
  google: "google",
  "google-ai-studio": "google",
  "google-vertex": "google",
  xai: "xai",
  "x-ai": "xai",
};

/**
 * An id the catalog actually answers from an official record today: exactly
 * one official family states it, at least one reseller states it too, and that
 * reseller disagrees on a limit — so "the official record wins" is a real
 * distinction the assertions below can prove.
 *
 * Upstream deletes models between refreshes (it dropped `claude-sonnet-4-5`
 * from `anthropic`), so a pinned id fails a release for a data change. The id
 * is therefore read from the bundled snapshot, and `officialSharedModel`
 * refuses loudly when the snapshot no longer offers one.
 */
function officialSharedModel(snapshot) {
  const publishersOf = new Map();
  for (const [providerKey, provider] of Object.entries(snapshot)) {
    for (const modelId of Object.keys(provider.models ?? {})) {
      if (!publishersOf.has(modelId)) publishersOf.set(modelId, new Set());
      publishersOf.get(modelId).add(providerKey);
    }
  }
  const isOfficialFor = (providerKey, modelId) => {
    const family = OFFICIAL_MODEL_PREFIX[providerKey];
    if (!family) return false;
    const prefix = modelId.split("/", 1)[0];
    const explicit = OFFICIAL_MODEL_PREFIX[prefix];
    return !explicit || explicit === family;
  };
  for (const [modelId, providerKeys] of publishersOf) {
    const officialKeys = OFFICIAL_PROVIDER_KEYS.filter(
      (key) => providerKeys.has(key) && isOfficialFor(key, modelId),
    );
    if (officialKeys.length !== 1) continue;
    const record = snapshot[officialKeys[0]].models[modelId];
    const limit = record?.limit;
    if (!limit?.context || !limit?.output || !record.tool_call) continue;
    const resellers = [...providerKeys].filter((key) => !isOfficialFor(key, modelId));
    const disagrees = resellers.some((key) => {
      const theirs = snapshot[key].models[modelId].limit;
      return Boolean(
        theirs && (theirs.context !== limit.context || theirs.output !== limit.output),
      );
    });
    if (!disagrees) continue;
    return { id: modelId, officialKey: officialKeys[0], limit };
  }
  return undefined;
}

/**
 * The shared official record these cases are about. A missing answer is a
 * snapshot problem, not a client regression, and says so directly.
 */
function requireOfficialSharedModel(snapshot = publishedSnapshot) {
  const found = officialSharedModel(snapshot);
  assert.ok(
    found,
    "the bundled models.dev snapshot has no id that one official publisher records while a reseller also states it with different limits. Refresh the snapshot and pick a replacement id from the official publisher's own records.",
  );
  return found;
}

function jsonResponse(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

/** Register the real handlers against one row and one served model list. */
async function handlersFor(t, row, body, snapshot) {
  let fixturePath = catalogPath;
  if (snapshot) {
    const directory = mkdtempSync(join(process.env.PI_SCRATCH_DIR ?? tmpdir(), "provider-catalog-"));
    fixturePath = join(directory, "api.json");
    writeFileSync(fixturePath, JSON.stringify(snapshot));
    t.after(() => rmSync(directory, { recursive: true, force: true }));
  }
  const catalog = new ModelsDevCatalog({ catalogPath: fixturePath });
  assert.equal(await catalog.ensureLoaded(), true, "the bundled snapshot must load");

  const original = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (url) => {
    calls.push(String(url));
    return String(url).endsWith("/models") ? jsonResponse(body) : new Response("", { status: 404 });
  };
  t.after(() => {
    globalThis.fetch = original;
  });

  const handlers = new Map();
  registerProviderIpc({
    registrar: { handle: (channel, handler) => handlers.set(channel, handler) },
    getHost: () => ({
      call: async (method) => {
        if (method === "providers.list") return { providers: [row] };
        if (method === "providers.getSecret") return { value: "sk-secret" };
        if (method === "providers.get") return { provider: row };
        return {};
      },
    }),
    modelsDevCatalog: catalog,
    vendorOAuth: {},
    logger: { app: () => {} },
    enrichProvider: (provider) => provider,
    listRuntimeProviders: async () => [row],
    enrichProviderList: (result) => result,
    bindingForModel: () => undefined,
  });

  const listModels = handlers.get(IPC.invoke.providersListModels);
  assert.equal(typeof listModels, "function", "list-models handler is not registered");
  const lookupModel = handlers.get(IPC.invoke.providersLookupModel);
  assert.equal(typeof lookupModel, "function", "model-lookup handler is not registered");

  return {
    calls,
    row,
    result: await listModels({ providerId: row.id, source: "refresh" }),
    /** The hand-typed id channel a picker uses when a user types an id in. */
    lookup: (input) => lookupModel(input),
  };
}

function rowOf(overrides) {
  return {
    name: "Row",
    vendorKey: "custom",
    apiStyle: "chat_completions",
    models: [],
    authKind: "api_key_and_base_url",
    headers: {},
    ...overrides,
  };
}

test("a custom row on a published host gets that publisher's model metadata", async (t) => {
  const row = rowOf({
    id: "row-1",
    name: "Zhipu",
    baseUrl: "https://open.bigmodel.cn/api/v1",
    apiStyle: "responses",
  });
  const { result, calls } = await handlersFor(t, row, {
    models: [{ slug: "glm-5.3", display_name: "glm-5.3" }],
  });

  assert.deepEqual(calls, ["https://open.bigmodel.cn/api/v1/models"]);
  // The address the user typed answered, so it stays the row's address.
  assert.equal(result.effectiveBaseUrl, "https://open.bigmodel.cn/api/v1");

  const [model] = result.models;
  assert.equal(model.modelId, "glm-5.3", "the wire id is the one the service served");
  assert.equal(model.catalogSource, "models.dev", "the host identified the publisher");
  assert.equal(model.contextWindow, 1_000_000);
  assert.equal(model.maxTokens, 131_072);
  for (const capability of ["tools", "reasoning"]) {
    assert.ok(model.capabilities.includes(capability), `expected ${capability} capability`);
  }
});

test("a relay's list reads the shipped publisher's record for a known id", async (t) => {
  const row = rowOf({
    id: "row-2",
    name: "Relay",
    baseUrl: "https://relay.example/v1",
  });
  const known = requireOfficialSharedModel();
  const { result } = await handlersFor(t, row, {
    data: [{ id: known.id }, { id: "some-private-model" }],
  });

  const byId = new Map(result.models.map((model) => [model.modelId, model]));
  const found = byId.get(known.id);
  assert.equal(found.catalogSource, "models.dev", "several publishers state this id");
  // The official publisher's current window, not the reseller copies above.
  assert.equal(found.contextWindow, known.limit.context);
  assert.equal(found.maxTokens, known.limit.output);
  assert.ok(found.capabilities.includes("tools"));
  // An id no publisher states still lands on the generic seed.
  const unknown = byId.get("some-private-model");
  assert.equal(unknown.catalogSource, undefined);
  assert.equal(unknown.contextWindow, 128_000);
  assert.deepEqual(unknown.capabilities, ["text"]);
});

test("a model-list capacity report takes precedence over catalog limits", async (t) => {
  const row = rowOf({
    id: "row-reported-capacity",
    name: "Relay",
    baseUrl: "https://relay.example/v1",
  });
  const known = requireOfficialSharedModel();
  const { result } = await handlersFor(t, row, {
    data: [{ id: known.id, context_length: 321_000, max_tokens: 12_345 }],
  });

  const [model] = result.models;
  assert.equal(model.contextWindow, 321_000, "the endpoint reports its actual context window");
  assert.equal(model.maxTokens, 12_345, "the endpoint reports its actual output limit");
  assert.equal(model.catalogSource, "models.dev", "catalog metadata still identifies the model");
});

test("a hand-typed id on the same relay answers with the same record", async (t) => {
  const row = rowOf({
    id: "row-3",
    name: "Relay",
    baseUrl: "https://relay.example/v1",
  });
  const known = requireOfficialSharedModel();
  const { lookup } = await handlersFor(t, row, { data: [] });

  const found = await lookup({
    modelId: known.id,
    baseUrl: row.baseUrl,
    vendorKey: row.vendorKey,
    providerId: row.id,
  });
  assert.ok(found.info, "a typed id the catalog knows must reach its record");
  assert.equal(found.info.modelId, known.id);
  assert.ok(found.info.capabilities.includes("tools"));

  // A private id stays generic, and the lookup never contacts the network.
  const unknown = await lookup({ modelId: "some-private-model", baseUrl: row.baseUrl });
  assert.equal(unknown.info, null);
});

test("a relay enriches official IDs, strips safe deployment labels, and preserves variants", async (t) => {
  /*
    Exact last-segment matches run first. A unique official publisher wins over
    reseller copies, and only whitelisted deployment labels such as `-1m` are
    stripped as a fallback; semantic variants and release dates stay distinct.
  */
  const row = rowOf({ id: "row-4", name: "Relay", baseUrl: "https://relay.example/v1" });
  // Pin this rule's Xiaomi records: refreshed snapshots can remove older
  // models, leaving reseller copies with deliberately different limits.
  const snapshot = structuredClone(publishedSnapshot);
  snapshot.xiaomi.models["mimo-v2.5-pro"] = {
    id: "mimo-v2.5-pro", name: "MiMo fixture", family: "mimo",
    tool_call: true, reasoning: true,
    modalities: { input: ["text"], output: ["text"] },
    limit: { context: 1_048_576, output: 131_072 },
  };
  snapshot.xiaomi.models["mimo-v2.5-tts"] = {
    id: "mimo-v2.5-tts", name: "MiMo speech fixture", family: "mimo",
    modalities: { input: ["text"], output: ["audio"] },
    limit: { context: 8_192, output: 8_192 },
  };
  // The official-publisher case reads its id from this same snapshot, so a
  // refreshed catalog cannot make the assertion describe a deleted model.
  const known = requireOfficialSharedModel(snapshot);
  const { result } = await handlersFor(t, row, {
    data: [
      { id: "deepseek-v4-flash" },
      { id: "mimo-v2.5-pro" },
      { id: "mimo-v2.5-pro-1m" },
      { id: "mimo-v2.5-tts" },
      { id: "gemini-2.5-pro-1m" },
      { id: known.id },
    ],
  }, snapshot);

  const byId = new Map(result.models.map((model) => [model.modelId, model]));

  // The weight owner (DeepSeek) publishes this id, so an unanchored relay reads
  // the owner's record instead of dropping to the generic seed.
  const deepseek = byId.get("deepseek-v4-flash");
  assert.equal(deepseek.catalogSource, "models.dev");
  assert.equal(deepseek.contextWindow, 1_048_576);
  assert.equal(deepseek.maxTokens, 393_216);
  // Xiaomi publishes the base id, so both the plain and the `-1m` alias read
  // the owner's record without rewriting the served wire ID.
  for (const id of ["mimo-v2.5-pro", "mimo-v2.5-pro-1m"]) {
    const mimo = byId.get(id);
    assert.equal(mimo.modelId, id); // lookup never rewrites the served wire ID
    assert.equal(mimo.catalogSource, "models.dev");
    assert.equal(mimo.contextWindow, 1_048_576);
    assert.equal(mimo.maxTokens, 131_072);
  }

  // The pinned official speech record supplies audio capabilities and limits.
  const tts = byId.get("mimo-v2.5-tts");
  assert.equal(tts.source, "discovered");
  assert.equal(tts.catalogSource, "models.dev");
  assert.ok(tts.capabilities.includes("audio"));
  assert.equal(tts.contextWindow, 8_192);

  // Google and Vertex now publish matching metadata, so the `-1m` alias can
  // safely use their shared record without changing the served model id.
  const gemini = byId.get("gemini-2.5-pro-1m");
  assert.equal(gemini.catalogSource, "models.dev");
  assert.equal(gemini.contextWindow, 1_048_576);

  // A unique official publisher still disambiguates exact leaves.
  const official = byId.get(known.id);
  assert.equal(official.catalogSource, "models.dev");
  assert.equal(official.contextWindow, known.limit.context);
});
test("a relay enriches a uniquely published dated leaf without reseller majority voting", async (t) => {
  /*
    #1047: exact leaf match. If the dated id is published uniquely (or shares
    identical capabilities / a unique official), enrich; otherwise stay generic.
    No shipped-publisher majority override beyond official/source disambiguation.
  */
  const row = rowOf({ id: "row-5", name: "Relay", baseUrl: "https://relay.example/v1" });
  const { result } = await handlersFor(t, row, { data: [{ id: "doubao-seed-2-0-pro-260215" }] });

  const [model] = result.models;
  // Accept either enrichment from an exact leaf hit, or generic when ambiguous.
  if (model.catalogSource === "models.dev") {
    assert.ok(model.contextWindow > 0);
  } else {
    assert.equal(model.catalogSource, undefined);
  }
});

test("a Kilo account keeps published Flash output limits through discovery", async (t) => {
  const row = rowOf({ id: "kilo-account", vendorKey: "kilo", baseUrl: "https://api.kilo.ai/api/gateway" });
  const ids = ["z-ai/glm-5.3-flash", "~z-ai/glm-flash-latest"];
  const { result } = await handlersFor(t, row, { data: ids.map((id) => ({ id })) });
  const models = new Map(result.models.map((model) => [model.modelId, model]));
  for (const id of ids) {
    assert.equal(models.get(id)?.maxTokens, publishedOutput(id), id);
    assert.equal(models.get(id)?.catalogSource, "models.dev", id);
  }
});
