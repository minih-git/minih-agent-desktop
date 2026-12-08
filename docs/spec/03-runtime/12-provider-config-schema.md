# 12. Provider Config Schema

## 1. Storage location

Owned by Rust host DB/settings store.

Tables (canonical DDL in [04-data-storage](04-data-storage.md) §4.3–4.4, §4.11):

- `providers`
- `models` (single catalog table; `source: bundled | discovered | user` replaces the old `provider_models` / `model_catalog_cache` split)
- `secrets_meta` (no raw secret values)
- recent-model MRU lives in `kv(ns='cache')`, not a table

## 2. Provider record JSON schema (logical)

```json
{
  "$id": "minih-agent-desktop.provider.v1",
  "type": "object",
  "required": ["id", "name", "vendorKey", "type", "protocol", "enabled", "authKind"],
  "properties": {
    "id": { "type": "string", "minLength": 1 },
    "name": { "type": "string", "minLength": 1 },
    "vendorKey": { "type": "string", "minLength": 1 },
    "type": { "enum": ["native", "openai_compatible", "custom"] },
    "protocol": {
      "enum": ["openai", "anthropic", "google", "openai_compatible", "bedrock", "custom_http"]
    },
    "enabled": { "type": "boolean" },
    "baseUrl": { "type": "string" },
    "authKind": {
      "enum": [
        "api_key",
        "api_key_and_base_url",
        "bearer",
        "azure_api_key",
        "aws_sdk_default",
        "custom_headers",
        "oauth",
        "none"
      ]
    },
    "secretRef": { "type": "string" },
    "ownerPluginId": { "type": ["string", "null"] },
    "headers": {
      "type": "object",
      "additionalProperties": { "type": "string" },
      "maxProperties": 32
    },
    "userAgent": {
      "type": "string",
      "maxLength": 256,
      "description": "legacy; migrates into headers.User-Agent"
    },
    "apiStyle": {
      "enum": [
        "chat_completions",
        "opencode_go",
        "responses",
        "anthropic_messages",
        "google_generative_ai",
        "openai_codex_responses",
        "pi_messages",
        "auto"
      ]
    },
    "compatibility": {
      "type": "object",
      "properties": {
        "supportsTools": { "type": "boolean" },
        "supportsVision": { "type": "boolean" },
        "supportsStreaming": { "type": "boolean" },
        "supportsReasoning": { "type": "boolean" },
        "supportedThinkingLevels": {
          "type": "array",
          "items": {
            "enum": ["off", "minimal", "low", "medium", "high", "xhigh", "max"]
          },
          "uniqueItems": true
        }
      }
    },
    "defaultModelId": { "type": "string" },
    "models": {
      "type": "array",
      "items": {
        "type": "object",
        "required": ["id"],
        "properties": {
          "id": { "type": "string", "minLength": 1 },
          "alias": { "type": "string", "maxLength": 60 },
          "systemPrompt": {
            "type": "string",
            "maxLength": 8000,
            "description": "Instruction block appended to the system prompt while this model is the session's main model; a blank value is stored as absent."
          },
          "contextWindow": { "type": "integer", "minimum": 0 },
          "contextWindowSource": { "enum": ["catalog", "user", "gateway"] },
          "maxTokens": { "type": "integer", "minimum": 0 },
          "maxTokensSource": { "enum": ["catalog", "user", "gateway"] },
          "supportsReasoningEffort": { "type": ["boolean", "null"] },
          "thinkingLevels": {
            "type": "array",
            "items": { "enum": ["off", "minimal", "low", "medium", "high", "xhigh", "max"] },
            "uniqueItems": true
          },
          "defaultThinkingLevel": {
            "type": ["string", "null"],
            "enum": ["off", "minimal", "low", "medium", "high", "xhigh", "max", "omit", null]
          },
          "thinkingProtocol": {
            "enum": ["legacy", "adaptive"],
            "description": "Provider request protocol used when thinking is enabled; absent preserves legacy behavior."
          },
          "supportsImages": { "type": ["boolean", "null"] },
          "supportsDocuments": { "type": ["boolean", "null"] },
          "availableForSubagents": { "type": "boolean", "default": false },
          "apiStyle": {
            "enum": [
              "chat_completions", "responses", "anthropic_messages",
              "google_generative_ai", "openai_codex_responses",
              "pi_messages", "opencode_go"
            ],
            "description": "Per-model wire protocol override; absent follows the provider row's own apiStyle."
          },
          "profileSources": {
            "type": "object",
            "description": "Per-field provenance of a Minih Router binding: `gateway` still follows the gateway's model profile, `user` is the user's own answer. Absent on records written before the markers existed.",
            "propertyNames": {
              "enum": [
                "alias", "contextWindow", "maxTokens", "thinkingLevels",
                "defaultThinkingLevel", "thinkingProtocol", "apiStyle",
                "supportsImages", "supportsDocuments", "nativeWebSearch",
                "systemPrompt", "kind", "imageGeneration"
              ]
            },
            "additionalProperties": { "enum": ["gateway", "user"] }
          }
        }
      }
    },
    "createdAt": { "type": "string" },
    "updatedAt": { "type": "string" }
  }
}
```

`models[].alias` is an optional display label (ADR 0192). `models[].id`
remains the identity sent to the provider and the alias is never used for
provider or model resolution; UI naming and clearing rules are specified in
[04-ux/08-component-spec](../04-ux/08-component-spec.md). Host-core trims the
alias, drops a blank one, and enforces the 60-character limit by rejecting an
over-long alias with `MODEL_ALIAS_TOO_LONG`.

`models[].contextWindowSource` and `models[].maxTokensSource` independently
record where their corresponding limit came from. `catalog` marks a models.dev
snapshot that a later correction may replace (a lookup that falls back to the
generic shape is not a correction); `user` marks a value entered in Settings
and is never replaced; `gateway` marks a value the Minih Router gateway's own
model profile resolved for its route, which neither a models.dev correction nor
an unpinned edit replaces. In particular, changing the context window does not
change ownership of the output cap. All three properties are optional, so
configs written before a marker stay readable and older clients ignore them.
Host-core keeps only `catalog`, `user` and `gateway` and drops other values.
Legacy rows without a source marker preserve their stored limit, including the
generic 128,000 / 8,192 values, because the old record cannot reveal whether a
value was an explicit user choice.

`models[].profileSources` records, per field, whether a binding still follows
the gateway's model profile (`gateway`) or carries the user's own answer
(`user`). It exists only on bindings a `minih-router` row maintains; the two
limits keep their `contextWindowSource` / `maxTokensSource` markers instead of
appearing twice, and `imageGeneration` covers the image-model designation,
which lives in `settings.imageGenerationModels` rather than on the binding. The
property is optional and additive: a record written before it existed is read
with the historical rule (a `user` limit, a non-empty alias and a non-empty
`systemPrompt` are the user's; everything else follows the gateway), and a
client that does not know it simply stores the map back. Host-core keeps only
known field names with the two values and drops everything else, so a reader
never meets a third state. The merge itself is specified in
[§ Gateway model profile](#gateway-model-profile).
The resolution rule is specified in
[13-model-catalog-and-selection](13-model-catalog-and-selection.md) §9.1.

`models[].supportsReasoningEffort` is optional and tri-state: absent or `null`
keeps automatic endpoint/model compatibility; `true` explicitly permits the
Chat Completions `reasoning_effort` parameter; `false` omits it. Apply an explicit
binding after inferred compatibility, only for the effective Chat Completions
adapter (including its aliases), not Responses or Anthropic. This is independent
of the model's thinking-level capability. Preserve `false` and `null` through
normalization, copy, persistence and config sync. Existing records without the
field remain readable, with no SQL schema change. Older strict importers may
reject an export containing the additive field; do not silently discard it.

Custom endpoints derive auth from the effective key: a new blank/whitespace key
saves `authKind: "none"`; a supplied trimmed key selects API-key auth. Blank
editing keeps the saved key. Clear saved key stages removal until Save and
immediately excludes that key from discovery; cancel changes nothing. A replacement
key overrides the staged removal. Failed Save retains an actionable error. Named
presets, including Minih Router, keep their authentication, address and protocol
rules. See [model selection](13-model-catalog-and-selection.md).

`compatibility.supportsReasoning` and
`compatibility.supportedThinkingLevels` remain readable for stored-record and
older-client compatibility, but Electron main ignores them during runtime
model resolution. The public provider shape is enriched from the local
models.dev snapshot. Unknown free-form models initially expose
`supportsReasoning=false` and `supportedThinkingLevels=["off"]`; Settings may
still persist an explicit thinking-level binding for an endpoint that supports
it. The raw secret and internal compatibility JSON remain hidden.
A hand-typed custom model id is matched against that snapshot before its
binding is seeded (`providers.lookupModel`, §9), so a published record supplies
the binding's context window, max output tokens, and thinking levels even
though the id is absent from every discovered list; an unpublished id keeps the
generic seed.

Anthropic Messages providers may store either the service root or a URL ending
in `/v1`. Model discovery preserves that configured path and requests
`/v1/models` exactly once; runtime request setup removes the trailing `/v1`
before invoking pi-ai, whose Anthropic SDK adds `/v1` to the messages route.
Both forms therefore send messages to the configured service's
`/v1/messages` endpoint rather than a doubled `/v1/v1/messages` path.
The same rule applies independently to the primary and fallback addresses.
An already normalized primary root must not cause an unnormalized fallback
`/v1` prefix to be prepended to the SDK's `/v1/messages` route. Transport and
`502/503/504` fallback, including subsequent requests during the tunnel cooldown,
preserve the service path prefix and query without duplicating the API version.

For OpenAI-compatible Chat Completions models, the runtime defaults
`compat.supportsDeveloperRole` to `false`, so system instructions are sent as
`role: "system"` even when the selected model supports reasoning. A resolved
model record may explicitly set it to `true` for an upstream that accepts
`role: "developer"`; this override is model-scoped.

`authKind: "oauth"` marks a vendor-account row (ADR 0095, D237, D240): the credential
is an OAuth grant under `secret:provider:<id>:oauth` rather than a pasted key,
so the row carries no `secretRef` for it and launches with an empty key. The
two account-only apiStyle values are vendor-account wire APIs — `openai_codex_responses`
(the Codex conversation envelope) and `pi_messages` (the radius gateway) — and
are not offered in the custom-provider dialog because neither works against a
hand-typed base URL with a pasted key. New custom services offer only
Chat Completions, Responses, Anthropic Messages, and Google Generative AI;
OpenCode Go remains a named service. Existing non-OAuth rows with either
account-only style remain editable: their current format is shown as a disabled
legacy option with an explanation and can be saved unchanged. Merely opening
the editor does not derive another protocol, name, or URL from a matching
endpoint preset. Selecting another format is an explicit change. Copying such
a row preserves its draft format for review, but saving and discovery remain
disabled with a visible explanation until a supported format is explicitly
chosen. No existing authentication kind or credential is migrated. A vendor row's style is not fixed by the
vendor: GitHub Copilot serves Anthropic, Chat Completions, and Responses
models, so the style follows the selected model and is rewritten on each model
change. The vendor account editor uses the same multi-model binding controls as
an AI service: authenticated catalog models and custom IDs can be selected,
and each binding persists its context window, max output tokens, thinking levels,
and default thinking level in `models`. `config_json.oauth.accountLabel` holds the non-secret display label for
the signed-in account.
Each successful login creates a new row even when another row has the same
`vendorKey`; the row id scopes the credential and runtime binding. The vendor
catalog exposes these rows as an `accounts` array with `providerId`, an optional
non-secret `accountLabel`, and a `connected` flag. The custom-provider dialog
does not edit or delete OAuth rows; the Vendor accounts card calls
`providers.delete` for the selected row.

Plugin-owned OAuth rows use the same `authKind` and encrypted secret reference,
but keep the manifest-owned row id `plugin:<pluginId>:<declaredId>`. The
`provider.oauth` callback handles login and refresh for that row, and one
credential is stored per declared provider contribution. Signing out deletes
only its OAuth secret; the provider row remains until the plugin is disabled,
uninstalled, or removes the declaration. Plugin-owned rows and their secrets
are excluded from portable configuration capture because the plugin manifest
recreates the row on the destination host.

`models` is the provider's selected model binding array. Each binding owns its
context/output limits and explicit thinking configuration. Published catalog
levels seed a newly selected known model, but the binding may enable any
canonical level so a proxy or newly released endpoint is configurable before
the catalog is updated. `defaultModelId` remains a
read compatibility field and is kept equal to the first binding when a new
provider is saved. When an older record has only `defaultModelId`, the host
materializes one binding on read with a 128,000 context window, 8,192 max
output, no enabled thinking levels, and a null default. The settings editor
still renders all canonical choices for that legacy binding, and the next write
stores the explicit binding array in `config_json.models`.

`models[].contextWindow` and `models[].maxTokens` are optional on the wire. An
absent key, or an explicit `0`, is not a per-model choice: the host reads it as
zero and seeds the generic default (128,000 / 8,192) — the same value the
legacy binding above is materialized with, and the same value a plugin
manifest that declares no limits already produces. The stored array and the
manifest therefore agree on what a model without limits means (D610).

For `supportsImages` and `supportsDocuments`, absent or `null` follows the
published capability until the user explicitly changes the checkbox. Either
explicit boolean is then pinned, even when it equals today's published value;
a later catalog correction cannot reverse the user's choice.

Each entry of a stored `models` array is decoded on its own. An entry that no
longer matches the schema is skipped and reported on the host log with the
provider id, its index and the reason, instead of discarding the whole array.
The read remains usable, but it is marked degraded: invalid JSON, a non-object
config, a non-array `models` value, or any unreadable entry is reported. An
absent `models` key and an empty array remain legal legacy states; an array
whose entries are all unreadable still falls back to the legacy binding and is
reported. To prevent a partial settings view from erasing stored data,
`providers.update` rejects an explicit model-array replacement with
`MODEL_BINDINGS_DEGRADED` while the stored value is degraded. Updates to
unrelated provider fields remain allowed.

For context resolution, that 128,000 value is a backward-compatible generic
seed, not a reason to hide a published long-context limit. If models.dev now
publishes a positive `limit.context`, the effective runtime and inspector window
follow it; a non-default value entered in the model's Advanced controls remains
an explicit per-model override. Unknown IDs continue to use 128,000.

`apiStyle` is an optional, persisted override **per model**: absent means the
model follows the provider row's own `apiStyle` (the global configuration), so
one gateway row can serve models that speak different wire APIs. A value outside
the enum is dropped by normalization, which makes the model fall back to the
global style instead of failing the whole save. Precedence when a request is
resolved: a vendor account's own binding wins, then this per-model override,
then the row's `apiStyle`.

`availableForSubagents` is an optional, persisted opt-in on each model binding.
Host read/write and normalization preserve `true`; records created before this
field existed remain disabled by default. This flag is what Electron main uses
to build the delegation model catalog, so changing it survives provider edits
and application restarts.

`systemPrompt` is an optional, persisted instruction block per model binding
(Settings → Models → Advanced). Host write paths reject more than 8,000
characters, normalization trims the edges and stores a whitespace-only value as
absent, and the cross-host provider sync carries it as a multi-line string.
Electron main resolves the binding of the model a launch lands on and sends it
as `modelSystemPrompt`; the runtime appends it to the composed system prompt
(see `02-agent-runtime.md` §7.0.2). The block follows the model, not the
provider row: switching to another model on the same row drops it.

`apiStyle: "opencode_go"` is a first-class OpenCode Go preset layered on the
OpenAI-compatible provider type. It persists as its own style so the UI can
identify the service, but runtime requests use the OpenAI Chat Completions
wire adapter. The Service select offers OpenCode Go next to named Zhipu
endpoints. The preset always uses `name: "OpenCode Go"` and
`baseUrl: "https://opencode.ai/zen/go/v1"`; the common path is Service + API
key, with the host shown as a summary. Model discovery calls the fixed
`/models` endpoint with a Bearer key, and the raw key continues to follow the
normal secret-store path.

OpenCode Go (and any `opencode.ai` host) requires a stable
`x-opencode-session` header on LLM requests. Agent-runtime sends that header
plus `x-opencode-client: minih-agent-desktop` and `User-Agent: minih-agent-desktop/<APP_VERSION>`
on session turns, subagent turns, plugin-owned prompt enhancement, and other
plugin one-shots.
Caller-supplied headers override the client and User-Agent values; a missing
or empty session header is always restored from the conversation id.

`headers` is an optional per-row map stored in `config_json.headers`. Empty,
omitted, or update `{}` keeps the adapter default (pi-ai's `pi (…)` string,
Anthropic OAuth's `claude-cli/<version>`, or OpenCode's
`minih-agent-desktop/<APP_VERSION>`). A non-empty map is last-writer on that row's
outbound HTTP — session turns, subagents, plugin one-shots (including
plugin-owned prompt enhancement),
`/models` discovery (including unsaved form values), connection tests, and
OAuth token refresh. A fetch wrapper is the last writer so Codex and the
Anthropic SDK cannot overwrite it; pi-ai's Google adapters receive the same
values on stream-option headers instead, because they reject any other `fetch`
(issue #1072). The same values are also placed on stream-
option headers so OpenCode's caller-wins rule stays true. Keys are
case-insensitive unique, at most 32 entries, name ≤ 256 bytes, value ≤ 4096
bytes, no CR/LF, names alphanumeric plus hyphen. Values are folded to
half-width first — the fullwidth block (U+FF01–U+FF5E) and the ideographic
space (U+3000) become their ASCII counterparts — then trimmed, then checked:
HTAB, printable ASCII and the Latin-1 supplement may travel, while Han, emoji,
curly quotes, NUL and every other control character are refused with
`HEADERS_INVALID` naming the character and its index. Folding is what covers
the case users actually hit: a fullwidth character is what an IME or a
fullwidth-formatted page produces, and an unfixed value makes `Headers.set`
throw `Cannot convert argument to a ByteString` mid-turn. A full NFKC pass is
deliberately not used — it would rewrite halfwidth katakana into code points
above U+00FF and produce combining marks. The Advanced editor also says, next
to the rows, when a value will be folded and when it will be refused.

The same rule is applied at three boundaries with three different failure
modes, deliberately: **the editor's save** refuses an unusable row with the
character and its index (`HEADERS_INVALID`), because a user is there to fix it;
**a stored map** is folded on read and the unusable rows dropped, so a store
written before the rule cannot fail a turn; and **a sync bundle** is folded and
dropped before it is deserialized into a write input, so a row a peer on an
older build (or a pre-rule backup) still carries cannot fail a whole revision.
The read path and the sync path therefore agree, and only the interactive write
reports an error. Reserved keys
(`authorization`, `proxy-authorization`, `host`, `content-type`,
`content-length`, `cookie`, `set-cookie`, `connection`, `transfer-encoding`,
`te`, `trailer`, `upgrade`, `keep-alive`, `x-api-key`, `api-key`,
`chatgpt-account-id`, `x-opencode-session`) are rejected so this cannot smash
signing or app routing. This is not a secret. Leftover `config_json.userAgent`
migrates into `headers["User-Agent"]` on read; writing `headers` drops it.
Overriding Anthropic OAuth's `claude-cli/…` User-Agent can make Claude Pro/Max
reject the request. First OAuth login does not collect headers; they are
edited on the account after it exists. Advanced UI is a compact key/value
editor, not a dedicated User-Agent field.

Copilot OAuth rows also retain the static IDE identity headers from the pinned
pi-ai transport model (`Editor-Version`, `Editor-Plugin-Version`, and
`Copilot-Integration-Id`) even though runtime models use the local row id for
account isolation. Agent-runtime supplies Copilot's context-sensitive request
headers per call; a saved custom header with the same name overrides the
default.


A row a plugin declared through `contributes.providers` carries
`ownerPluginId` (its row id is `plugin:<pluginId>:<declaredId>`), and it is a
normal provider row for model resolution, discovery, connection testing, and
session binding. It is read-only for the user path: `providers.update` and
`providers.delete` refuse it with a `PROVIDER_OWNED_BY_PLUGIN` error. The
declaration is re-read from the plugin manifest on every plugin load and is
authoritative for its own fields, while stored `headers`, the OAuth account
label, and a credential the user entered are kept. Disabling the plugin keeps
the row and turns it off; uninstalling it, or removing the declaration, deletes
the row and both credential refs (ADR 0259,
`07-plugins/02-plugin-manifest-schema.md` §5.4).
### Copy a provider into an independent draft

Model configuration offers **Copy** on ordinary non-OAuth provider rows. The
action normally opens a new custom-service draft with an editable API format,
allowing the same endpoint and model bindings to be reused for another
protocol. OpenCode Go is the exception: its copy retains the named service and
fixed `opencode_go` format; selecting Custom service first makes the ordinary
API formats editable. OAuth account rows do not offer this action.

The draft is built from an explicit allowlist: the source name, `baseUrl`,
`apiStyle`, and declared `models` binding fields. Model objects and nested
`thinkingLevels` arrays are copied independently so draft edits cannot mutate
the source. A copy label may distinguish the suggested name; the user can edit
it before saving. No source `id`, credential or credential reference,
`hasSecret` state, OAuth metadata, custom `headers`, or unknown fields are
copied. All custom headers are omitted because an otherwise permitted header
may contain a token. The dialog explains that credentials and custom headers
must be supplied again when needed.

A malformed Base URL, a non-HTTP(S) scheme, or a URL containing user info,
query parameters, or a fragment is left blank in the draft so legacy URL
credentials are not copied.

The draft uses the normal new-provider discovery path: it must not pass the
source provider id to model discovery or connection testing to resolve that
provider's stored key. Any authenticated discovery uses only credentials
explicitly supplied for the new draft. Copying does not read or duplicate
secret-store values.

Canceling the draft performs no provider/configuration persistence. Saving
uses the existing `createProvider` / `providers.create` flow and assigns a new
provider identity and, when a new key is entered, that provider's own secret
reference. The source provider and global default provider/model selections
remain unchanged. The first selected model remains the new provider's own
default through the existing create behavior. Copying adds no IPC method,
storage schema, or permission boundary.

## 3. Built-in vendor presets

Presets only prefill form defaults; they are not a closed world.

| vendorKey | default protocol | authKind | baseUrl required |
|---|---|---|---|
| openai | openai | api_key | no |
| anthropic | anthropic | api_key | no |
| google | google | api_key | no |
| openrouter | openai_compatible | api_key_and_base_url | yes |
| deepseek | openai_compatible | api_key_and_base_url | yes |
| groq | openai_compatible | api_key_and_base_url | yes |
| together | openai_compatible | api_key_and_base_url | yes |
| fireworks | openai_compatible | api_key_and_base_url | yes |
| mistral | openai_compatible or native | api_key | optional |
| xai | openai_compatible | api_key_and_base_url | yes |
| azure_openai | openai_compatible | azure_api_key | yes |
| bedrock | bedrock | aws_sdk_default | no |
| ollama | openai_compatible | none | yes |
| lmstudio | openai_compatible | none | yes |
| custom | openai_compatible | api_key_and_base_url by default; `none` when the endpoint needs no authentication | yes |

The custom endpoint form keeps API-key authentication as its default and lets
the user explicitly select `authKind: "none"` for endpoints that accept
unauthenticated requests. Named cloud presets retain their declared auth kind.

### Fixed API-style presets

| apiStyle | provider type | authKind | name | baseUrl |
|---|---|---|---|---|
| `opencode_go` | `openai_compatible` | `api_key_and_base_url` | `OpenCode Go` | `https://opencode.ai/zen/go/v1` |

### Minih Router (primary gateway preset)

Minih Router is the first-party model gateway and the first named preset. It
is a normal `type: "openai_compatible"` row with `vendorKey: "minih-router"`,
`apiStyle: "chat_completions"`, and an AccessKey ("token") stored like any API
key under `secret:provider:<id>:api_key`. Unlike the other named presets its
address is only a default (`customBaseUrl: true`):

- Base URL defaults to `https://router.hmini.org/v1` and stays editable, so a
  self-hosted Router can be used. A console address
  (`https://router.example.com`) is saved as its API address
  (`https://router.example.com/v1`); a path mount before `/v1` is kept.
- API format defaults to Chat Completions and may be set to OpenAI Responses,
  Anthropic Messages, or Google Generative AI (Gemini), globally or per model.
  An explicit model override wins; an absent override follows the row. Like a
  custom endpoint, the saved format is authoritative at runtime: a borrowed
  catalog record never retargets a Router row to another wire API.
- For Router Gemini requests only, runtime maps the stored `/v1` suffix to
  `/v1beta`, retaining the origin and reverse-proxy prefix, including resolved
  LAN endpoints. The stored URL and account/catalog control-plane routes do
  not change, so other models can retain OpenAI or Anthropic protocols.
  Non-Router Google/custom endpoints keep their literal configured URL.
- `matchNamedPreset` identifies the row by `vendorKey` wherever it points; the
  default address alone also matches the preset. A custom row that already
  points at a Router is not reclassified automatically; Edit → Change service
  → Minih Router converts it and keeps its address, format, models and key.
- The Add Service chooser shows it alone in a leading **Recommended** group,
  and the empty model-configuration page offers **Connect Minih Router** as
  its primary action. Adding it follows the ordinary default-provider rule: it
  becomes the default only when no runnable default exists.
- `vendorKey` is not a models.dev provider, so model metadata resolves through
  the relay rule in "Which publisher a row is read against" below.
- **Network center (virtual LAN) channel**: Rust `host-core` embeds an EasyTier
  node whose identity is **issued by the gateway** (ADR
  `network-center-gateway-issued-identity`). Settings live under
  `settings.app.easytier`, whose `identity` field is `gateway` (default) or
  `manual`; persisted data written before the field existed reads back as
  `gateway`.
- **Strict mode: authenticate first, start second.** Only a successful
  `GET <root>/api/easytier/bootstrap` with `Authorization: Bearer <AccessKey>`
  authorises a start. It answers `networkName`, `networkSecret`, optional
  `gatewayVirtualIpv4`, optional `router_lan_access`, optional `peers`, and an
  optional `ttlSeconds`. `router_lan_access` (the gateway's own control-plane
  URL, e.g. `http://11.11.11.10:3001`) is normalized to its `/v1` spelling and
  becomes `routerLanUrl`; without it the host is derived from
  `gatewayVirtualIpv4`, keeping the user's port and API path.
- **No built-in identity, no fallback.** The retired built-in shared secret
  (`DEFAULT_EASYTIER_NETWORK_SECRET`) is gone from every layer, Rust and TypeScript alike: a checked-in key in a
  public source tree is a published key, and silently joining that network both
  undermined the tunnel's confidentiality and sent "LAN first" traffic to the
  wrong gateway. A failure to obtain an answer — `404` from a gateway that never
  shipped the endpoint, `401`/`403` from a rejected key, a transport error — does
  **not** start the tunnel. The channel holds: backend disabled, state `error`,
  `usingLan: false`, `activeRouterBaseUrl` = the public endpoint, and
  `EasyTierStatus.bootstrapError` carries the reason. Nothing is retried
  automatically, because the gateway locks an IP after a handful of failed
  authentications.
- **The identity is fetched from the Router row's own address**, which must be
  reachable without the tunnel; an identity only the tunnel could fetch would be
  a deadlock. The request therefore never goes through the No-TUN forward.
- **Manual identity (developer mode only).** `identity: "manual"` uses exactly
  the parameters the user typed (`networkName`, `networkSecret`, `peers`,
  `routerLanUrl`) and never asks the gateway; the secret is required and no
  built-in value stands in for it. Everything else — the status block, the
  reconnect control, the two tunnel modes — is shown to every profile, but the
  section itself renders **only in developer mode**, because a normal install has
  nothing here to configure. User-visible copy calls it the "Network Center"
  (zh-CN: 网络中心配置) and never names EasyTier; internal identifiers, protocol
  fields and log names are unchanged.
- **Cache key: control-plane root + AccessKey digest.** The digest means the key
  itself is never retained; the root means switching the Router endpoint (or the
  same key against another gateway) misses instead of serving the previous
  gateway's identity. Entries live at most seven days and at least a minute, so a
  broken `ttlSeconds` can neither disable caching nor pin a compromised key
  indefinitely. `providers.create/update/setSecret/delete` refresh the identity —
  bypassing the cache, once, fire-and-forget — when the affected row (before or
  after the write) is `minih-router`; no other row touches the channel.
- **The credential row is the first `minih-router` row that has both a base URL
  and a non-empty AccessKey**, in creation order: the same row Settings shows.
  Taking the first row regardless left the desktop asking nobody while a
  credentialed row sat behind it.
- **Brand parameters are prefills only.** `networkName: "minih-router"`, the
  bootstrap peers and `http://11.12.0.1:3001/v1` are the `minih` brand values a
  `DESKTOP_BRAND=hungraim` build replaces with its own (`hungraim-router`,
  `router-mesh.hungraim.com:11023`, `http://11.123.0.1:3001/v1`,
  `https://aiapi.hungraim.com/v1`) from the same brand profile
  (`packages/shared/src/brand.ts`). They prefill manual mode and never start a
  gateway-mode tunnel. The virtual range is `11.12.0.0/24`, chosen so it cannot
  overlap a private network (`11.11.11.0/24`) the user already runs; a deployment
  whose gateway sits on another range pins its address with `dhcp: false` plus
  `ipv4` (an IPv4 literal, `/32` accepted).
- `EasyTierStatus` reports the mode it ran in (`identity`), `bootstrapSource`
  (`gateway` / `local` / `disabled`, where `local` now means a manual identity)
  and `bootstrapNetworkName`. By default it starts in user-space **No-TUN** mode
  (`no_tun = true`, `dhcp = true`) with a local loopback TCP port forward
  (`127.0.0.1:<local_port> -> <gateway overlay>:3001`) requiring no administrator
  privileges; users may optionally request administrator elevation to switch into
  system **TUN** mode (`--easytier-tun-runner`), automatically falling back to
  `no_tun` if elevation is declined or unavailable. The elevated runner receives
  the identity already resolved inside its spec and never fetches one, so no
  privileged process starts without an identity. Whether the LAN tunnel may
  carry a request is decided by a background health probe, never on the request
  path. Host Core runs `unavailable → probing → healthy` over the No-TUN
  forward: it asks `<forward>/health` every 4 s, promotes the state to `healthy`
  only after a stable 12 s streak of answers, and demotes immediately on the
  first failed probe, on a failure the agent runtime reports
  (`easytier.reportTunnelFailure`, see below), or on a detected local network
  change. `easytier.resolveMinihRouterEndpoint` only *reads* that state: a
  `healthy` tunnel hands back the loopback LAN address, and every other state
  (disabled, held, probing, degraded) hands back the row's public `baseUrl`, so
  a request never starts on a tunnel nobody has certified. When the LAN address
  *is* returned, the public base URL travels with it as the fallback the runtime
  retries against on transport errors or `502/503/504` gateway errors.
  A tunnel that is down still leaves its No-TUN forward listening, so the
  request is accepted and never answered rather than failing. A late response
  header is not evidence of that: the gateway writes headers only after the
  whole upstream answer for a non-streaming reply, and a streamed one can also
  be buffered behind an internal channel retry. Runtime requests therefore give
  the tunnel 3 s for its response headers and then probe the tunnel origin with
  a credential-free `GET` bounded to 3 s, repeating that probe every 3 s for as
  long as the answer stays silent. Any HTTP answer (401, 404, anything) means
  the tunnel is reachable and the in-flight request simply keeps waiting — no
  public re-send, no parked tunnel; a rejected or timed-out probe means the
  tunnel is gone, so that attempt is abandoned and retried against the row's
  public `baseUrl`. A body that has started but then delivers nothing for 10 s
  is probed the same way: a probe that answers leaves the stream alone, and a
  probe that fails ends the stream as a retryable stream failure, which the
  existing transient retry re-runs against the public address. A caller abort
  never triggers either branch.
  A failure the runtime proves this way is reported once to Host Core
  (`easytier.reportTunnelFailure`), which degrades the shared state, so the next
  request in *every* session resolves to the public address instead of
  rediscovering the dead tunnel. That report is fire-and-forget: an unavailable
  Host never affects the request that noticed the failure. A `502/503/504`
  answered through the tunnel is a gateway or upstream failure, not a tunnel
  failure — headers arrived, so the tunnel carried them — and is retried on the
  public address without degrading the shared state. After a real tunnel failure
  the provider binding also keeps using the public address for 60 s before it
  tries the tunnel again, so one outage does not spend every request's timeout
  budget on the dead tunnel.
  A local network change (a new interface address, or another default route) is
  detected by sampling the route every 4 s. It degrades the shared state at once
  and rebuilds the node from the cached bootstrap identity — never by re-fetching
  bootstrap, which would walk into the gateway's per-IP lockout — keeping the
  previous loopback forward ports so an established remote Host link is not
  re-registered under a new local address. `EasyTierStatus.routerLanReachable`
  and `activeRouterBaseUrl` report that same health state.

The same token also reads the gateway's key-scoped control plane, which
Settings uses for the balance and model plaza (§6, Minih Router account).

- **Remote-control account binding (D666).** The same key-scoped bootstrap answer
  gains an optional additive `remote_gateway { hostlink_url, public_origin,
  ca_pem }` object (ADR `remote-control-router-account-binding`, protocol §11.5).
  The Router writes snake_case; the desktop accepts that spelling and the
  camelCase one (`remoteGateway { hostlinkUrl, publicOrigin, caPem }`) field by
  field, so a Router that renames its keys later still works:

  - `hostlink_url` is the Gateway's `wss://` Host-link endpoint the desktop dials
    with mutual TLS (protocol §11.4);
  - `public_origin` is the HTTPS origin a phone or browser uses for the client
    API;
  - `ca_pem` is the Gateway's CA certificate the desktop pins, replacing the
    hand-pasted PEM of the self-hosted flow.
- **A malformed account-mode object never fails the bootstrap.** Unlike the
  network fields of the same answer — where a present-but-malformed value fails
  the whole response, because silently ignoring it would leave the node on a
  network the gateway does not expect — the account-mode object is additive and
  never touches the mesh. `hostlink_url` must be `wss://` with a host and no
  credentials, query or fragment; `public_origin` must be an `https://` origin
  with no path, query or fragment; `ca_pem` must be a PEM bundle whose blocks are
  all certificates and whose bodies decode as DER. Each field is capped (512
  characters for the two URLs, 16 KiB for the certificate bundle). A value that
  breaks any of these leaves the network identity in effect and reports account
  mode as unavailable with a reason; a private key pasted into `ca_pem` is
  refused rather than cached and displayed.

  An absent object, a `null`, or a `404` answer means the Router does not offer
  account mode: the desktop keeps the self-hosted enrollment flow (Gateway URL,
  CA PEM, one-time enrollment code) and shows no account-mode affordances. The
  object is covered by the bootstrap cache rules above — same
  control-plane-root-plus-AccessKey-digest key, same seven-day ceiling, same
  one-minute floor — so it is never cached
  longer than the answer it arrived in. It carries no secret: a CA certificate is public, and
  the field never carries the AccessKey, which goes only to the Gateway in the
  enrollment request.
- **Second overlay forward for the Host link (D666).** No-TUN mode installs one
  loopback forward derived from `routerLanUrl` (to the Router's HTTP port, data
  plane and control plane alike) and, when the Router advertised account mode, a
  second one for the Host link: `127.0.0.1:<hostlink_local_port>` forwards to the
  Gateway's overlay address and Host-link port. The desktop never listens on the
  mesh and the Host dials out, so that forward is what makes the Host link
  reachable at all. Two rules fix the destination:

  - a `hostlink_url` host that is already an IP literal is the overlay address
    itself, so the forward targets that address and port;
  - a `hostlink_url` host that is a name cannot be resolved onto the overlay by
    DNS, so the Gateway is taken to sit on the Router's own overlay node and the
    bootstrap's `gatewayVirtualIpv4` supplies the address; the name stays the
    service identity for TLS. No subnet is hard-coded: the minih mesh is
    `11.12.0.0/24`, the hungraim mesh is `11.123.0.0/24`, and both come from the
    answer.

  The local port is a second loopback port that never reuses the Router
  forward's. `EasyTierStatus.remoteGateway` reports account mode as the panel and
  the Host-link client see it: `available`, `hostlinkUrl`, `publicOrigin`,
  `caPem`, `dialUrl` (the loopback forward in No-TUN mode, the overlay address in
  TUN mode, empty when unavailable), `tlsServerName` (always the name in
  `hostlinkUrl`, never `127.0.0.1`, because certificate validation includes the
  service identity — security §5.1), `localForwardPort` (set only in No-TUN mode)
  and `unavailableReason`. TUN mode installs no second forward: it routes the
  overlay address itself and dials the Gateway directly. A Router that advertises
  nothing leaves the tunnel exactly as it is today — one forward, and
  `remoteGateway.available` false.
- **Desktop enrollment from that status (D666, package E2).** Settings ▸
  Accounts ▸ Remote control reads `EasyTierStatus.remoteGateway` and nothing
  else: the desktop never parses a bootstrap answer itself. When the Router
  advertises a usable
  endpoint **and** the user has switched remote control on, the desktop enrolls
  with the account AccessKey (`Authorization: Bearer`, + CSR) against `dialUrl`,
  pinning `caPem` and validating `tlsServerName`; the key is read from the saved
  `minih-router` provider row inside the main process, used for that one
  request, and dropped. An unavailable advertisement, a missing or refused key,
  and a new endpoint are all reported on the same page, and the
  registration-code form stays available so a user without a Router key can
  still enroll. The switch stays the security default: with it off nothing is
  enrolled and no link is dialled, whatever the Router advertises.
- **When the answer is fetched, and from where.** The desktop asks for this
  bootstrap on every start of the virtual LAN channel, including the start at
  boot: the request is signed with the saved `minih-router` row, so a desktop
  that never touches a setting still learns the Gateway configuration. No-TUN
  mode cannot route the Router's overlay address, so there the request goes to
  the loopback forward the tunnel installs, and a start that came up without an
  answer asks once more through that forward and restarts the tunnel a single
  time so the answered identity (peers, Router address, network secret) applies.
  TUN mode asks the configured address. When no answer is in effect the account
  mode reason names the last failure, states that nothing has been fetched yet,
  or states that the Router does not offer account mode (it answered without a
  `remote_gateway` object) — never an empty reason.
- **Registration identity and dial address are different things.** The identity
  is the advertised endpoint — `hostlinkUrl`, `caPem`, and `tlsServerName` —
  and only one of those changing means the Gateway changed and the desktop has
  to enroll again. `dialUrl` is not identity: in No-TUN mode it is a loopback
  forward whose port host-core allocates afresh on every overlay start, so a
  moved port is the same Gateway and the stored certificate keeps working
  (ADR decision 8 — a disabled key blocks a *new* enrollment, never the link
  this Host already has). The credential therefore records the advertised
  endpoint, never the port that happened to be dialled, and the desktop resolves
  the address to dial from the current status on every connection *and* every
  reconnect, so it follows an overlay that restarted while the link was up.
  A status answer with no usable endpoint fails that attempt and is retried with
  backoff instead of dialling a stale address.

### Named endpoint presets

These rows are created from the add-provider **Service** select, not from a
new protocol. They remain `type: "openai_compatible"`. The common path is
Service + API key; the summary shows the endpoint host and path so subscription
routes remain visible (wrapping when needed), and the display name is
editable in Advanced. Custom endpoint shows Name beside Base URL, then API key
beside API format. `vendorKey` is the models.dev provider key.

International: OpenAI (`responses`), Anthropic (`anthropic_messages`), Google
Gemini (`google_generative_ai`), OpenRouter, Groq, xAI, Mistral, Together AI,
Fireworks, OpenCode Go (`opencode_go`), Z.AI / Z.AI Coding Plan, Ant Ling,
Baseten, Cerebras, Hugging Face (`huggingface`, aliases `hugging-face` / `hf`),
Meta (`responses`), MiniMax (International) (`anthropic_messages` at
`https://api.minimax.io/anthropic/v1`), Moonshot AI (International)
(`moonshotai` at `https://api.moonshot.ai/v1`), NVIDIA (alias `nim`), OpenCode
Zen (`opencode` at `https://opencode.ai/zen/v1`, alias `opencode-zen`), Vercel
AI Gateway (`vercel` at `https://ai-gateway.vercel.sh/v1`, alias
`vercel-ai-gateway`).

`builtinProviders()` from pi-ai is the source for this list: every built-in
provider is either reachable through one of the presets above or is an
intentional exception with a recorded reason — Amazon Bedrock, Azure OpenAI,
Cloudflare AI Gateway, Cloudflare Workers AI, and Google Vertex AI (their URLs
carry account, region, project, or deployment ids), GitHub Copilot and OpenAI
Codex (vendor-account rows), and Radius (`pi_messages` is account-only in this
app). `packages/agent-runtime/src/pi-ai-provider-sync.test.ts` fails when a new
built-in provider is neither covered nor excepted.

China: DeepSeek, Qwen DashScope (`alibaba-cn`), Moonshot (`moonshotai-cn`),
Zhipu AI / Coding Plan, SiliconFlow (`siliconflow-cn`), Volcengine Ark,
MiniMax (`anthropic_messages` at `https://api.minimaxi.com/anthropic/v1`),
MiniMax (OpenAI) (`chat_completions` at `https://api.minimaxi.com/v1`, aliases
`minimax-openai` / `minimax-compatible`), Kimi For Coding (`anthropic_messages`),
Qwen Token Plan (`alibaba-token-plan`, aliases `qwen-token-plan` /
`qwen-token-plan-individual`), Qwen Token Plan (China)
(`alibaba-token-plan-cn`, alias `qwen-token-plan-cn`), Xiaomi Token Plan
(`xiaomi-token-plan-cn` / `-ams` / `-sgp`).

StepFun Plan uses the `stepfun-plan` preset with catalog vendor key
`stepfun-step-plan`, Base URL `https://api.stepfun.com/step_plan/v1`, and
`anthropic_messages`. The existing Anthropic adapter removes the trailing
`/v1` before the SDK appends `/v1/messages`, preserving the subscription path.
Step 5 Preview capabilities come from the bundled first-party models.dev
record; no supplemental catalog or hard-coded limits are needed. The ordinary
StepFun API and existing custom-provider rows retain their configuration.

Its model list is asked differently from its chat route: this deployment
publishes `GET /step_plan/v1/models` to `Authorization: Bearer`, so the preset
declares `discoveryStyle: "openai_models"` — a declared model-list style, not
one derived from `anthropic_messages`. Chat stays on Anthropic Messages while
the model-list probe and the connection test both send a Bearer token.

A declared style is a statement about the endpoint, not about one spelling of
it: it holds for the base URL and for a URL pasted with an operation suffix
(`/models`, `/messages`), which is stripped before resolution. Pasting back the
address the settings dialog itself offered therefore keeps the same model-list
authentication.

Zhipu / Z.AI Completions requests still receive `thinkingFormat: "zai"` and
`zaiToolStream: true`. pi-ai `zai-coding-cn` remains an alias of
`zhipuai-coding-plan`. DeepSeek-family Completions requests receive
`requiresReasoningContentOnAssistantMessages: true` when the vendor key, URL,
model id, or catalog family identifies DeepSeek. `thinkingFormat` is unchanged.

### Vendor-account presets

These rows are created by signing in (Settings -> Model configuration ->
Vendor accounts), not by the custom-provider dialog. The list is derived at
runtime from `models.getProviders().filter(p => p.auth.oauth)`, so it tracks
pi-ai rather than this table; every login creates a separate row, and
`baseUrl`, `apiStyle`, and `defaultModelId` are filled in from that account's
own catalog after login. Matching models.dev records provide the binding
metadata; an account model absent from the snapshot remains generic.

| vendorKey | subscription | typical apiStyle | login shape |
|---|---|---|---|
| anthropic | Claude Pro/Max | anthropic_messages | PKCE + local callback |
| openai-codex | ChatGPT Plus/Pro | openai_codex_responses | PKCE + local callback, or pasted code |
| github-copilot | Copilot | varies by model | device code |
| openrouter | account credit | chat_completions | PKCE + local callback |
| kimi-coding | Kimi | chat_completions (headers-only auth) | device code |
| xai | xAI | chat_completions | device code |
| radius | Radius | pi_messages | PKCE + local callback |

## 4. Model catalog cache record

```ts
type ModelCatalogCacheRecord = {
  providerId?: string // empty for global bundled
  modelId: string
  displayName: string
  vendorKey: string
  capabilities: string[]
  contextWindow?: number
  source: "bundled" | "discovered" | "user"
  /** Renderer annotation for a row resolved from the bundled models.dev snapshot. */
  catalogSource?: "models.dev"
  updatedAt: string
  raw?: unknown
}
```

## 5. Bundled models.dev snapshot

The raw public catalog is checked into the release resource at
`apps/desktop/resources/models.dev/api.json` and packaged at
`resources/models.dev/api.json`. `scripts/release.mjs` fetches and validates
`https://models.dev/api.json`, then atomically replaces the checked-in file
before creating a release tag. Electron main reads this bundled snapshot at
startup without network I/O. Settings → Model configuration can refetch the
URL, but a successful response updates only the current process's in-memory
catalog; it never writes the packaged resource or a user cache. Cache reads
never send provider credentials to models.dev. The Rust `models` table continues
to store only normalized provider selection rows; it does not need a schema
change for the raw snapshot.

## 6. IPC / host methods (provider domain)

- `providers.list`
- `providers.reorder`
- `providers.get`
- `providers.create`
- `providers.update`
- `providers.delete`
- `providers.testConnection`
- `providers.listModels`
- `providers.lookupModel`
- `providers.cacheModels` (internal Electron-main to host persistence bridge)
- `providers.refreshModels`
- `providers.upsertUserModel`
- `providers.deleteUserModel`
- `easytier.status`
- `easytier.configure`
- `easytier.reconnect`
- `easytier.requestElevation`
- `easytier.resolveMinihRouterEndpoint`

### Minih Router account & EasyTier virtual LAN (Electron main / host-core)

Three renderer invoke channels read a saved `minih-router` row's gateway account,
and four renderer invoke channels inspect or control the built-in EasyTier
virtual LAN node (`easytier/status`, `easytier/configure`, `easytier/reconnect`,
`easytier/requestElevation`).
Electron main loads the row (`providers.get`) and its key
(`providers.getSecret`) itself; the renderer sends only the row id and never
receives the key. A row whose `vendorKey` is not `minih-router` is refused with
`INVALID_ARGUMENT` before its secret is read, a row without a key fails with
`PROVIDER_SECRET_MISSING`, and all channels are on the MCP control-surface
blocklist.

| Channel | Input | Gateway / Host action | Result |
|---|---|---|---|
| `providers/minihRouter/account` | `{ providerId }` | `GET <root>/api/home`, plus best-effort `GET <root>/api/usage` for the last 30 days | `MinihRouterAccount`: key name/mask, status, expiry, price multiplier, RPM limit, `allowed` + `nextAvailableAtMs`, cost-limit quotas (USD decimals), usage summary or `null` |
| `providers/minihRouter/modelDetails` | `{ providerId, modelIds ≤ 200 }` | the plaza, read in pages until each id is answered (≤ 5000 models scanned) | `MinihRouterModel[]` for the ids the gateway prices; ids it does not list are absent |
| `providers/minihRouter/models` | `{ providerId, page, pageSize ≤ 100, query? }` | `GET <root>/api/models?group_status=enabled&page&page_size[&q]` | `MinihRouterModelPage`: models with vendor, category, protocols, lowest input/output/cache price in USD per 1M tokens, starting-price and tiered flags, context/output limits; pagination |
| `easytier/status` | `void` | `easytier.status` on `host-core` | `EasyTierStatus` (connection state, effective mode `no_tun` vs `tun`, virtual IPv4, peer count, active vs fallback Router URL) |
| `easytier/configure` | `EasyTierSettings` | `easytier.configure` on `host-core` | Updated `EasyTierStatus` after persisting `settings.app.easytier` and reconfiguring the node |
| `easytier/reconnect` | `void` | `easytier.reconnect` on `host-core` | Updated `EasyTierStatus` after restarting the tunnel |
| `easytier/requestElevation` | `void` | `easytier.requestElevation` on `host-core` | Updated `EasyTierStatus` in `tun` mode if administrator elevation succeeded, or `no_tun` fallback |

`<root>` is the active Router base URL (preferring the EasyTier LAN tunnel when
reachable and automatically retrying on the row's configured public base URL on
transport or `502/503/504` errors) without its trailing `/v1`. Requests carry the
key as `Authorization: Bearer`, use a 15 s timeout, follow redirects only
within the same origin, and redact the key from every error. HTTP 401/403 map
to `PROVIDER_UNAUTHORIZED`, 429 to `PROVIDER_RATE_LIMITED`, and other failures
to `PROVIDER_ERROR`. A usage read failure leaves `usage: null` and still
returns the balance. A response without `current_access_key` (an
administrator key) is refused.

### Client-backup contract (Router)

Configuration sync stores encrypted objects in the Minih Router's per-account
client-backup namespace. The desktop client speaks four endpoints; nothing else
about the gateway is part of this contract.

| Endpoint | Request | Response |
|---|---|---|
| `POST <root>/api/client-backup/probe` | no body | `{ conditionalWrites: boolean, namespaceId?: string, usedBytes?: number, quotaBytes?: number }` |
| `GET <root>/api/client-backup/list?prefix=<p>&cursor=<c>&limit=<n>` | `limit` clamped to 1–1000 | `{ items: [{ name, size, updatedAtMs }], nextCursor? }` |
| `GET <root>/api/client-backup/objects/<path>` | — | the object bytes with a strong `ETag` |
| `PUT <root>/api/client-backup/objects/<path>` | object bytes; optional `If-Match` / `If-None-Match` | stored object; `412` when the precondition fails |
| `DELETE <root>/api/client-backup/objects/<path>` | optional `If-Match` | `200` on deletion, `404` when absent, `412` when the precondition fails |

`<root>` is the account's gateway base URL without its trailing `/v1`; every
request carries the AccessKey as `Authorization: Bearer`. Envelopes use the
gateway's `{ code, data, message }` shape: `code !== 0` is a failure, and the
client never shows server text.

`namespaceId` is an opaque string the gateway derives from the AccessKey in a
way that survives a key rotation (the AccessKey row is updated in place, so the
namespace does not move). The desktop stores it and uses it as the identity of
the destination: a changed token fingerprint with an unchanged `namespaceId` is
a rotation, not a different account. The client never sends it, and an
administrator-scoped key does not receive one.

`usedBytes` and `quotaBytes` describe the account's backup footprint. The page
shows them when present and shows no figure when absent.

Degradation is part of the contract, not an error path:

- A Router that returns only `conditionalWrites` keeps the previous behavior:
  identity is the token fingerprint, and the page shows no usage.
- `GET /api/client-backup/list` answering `404` or `405` makes listing
  unavailable. Garbage collection then becomes a no-op (it is never retried per
  object) and nothing else changes.
- `DELETE` answering `404` means the object was already gone; `405` makes
  collection skip the object instead of failing the run.
- Conditional writes are required. A probe that does not prove
  `conditionalWrites` refuses to enable sync rather than falling back to
  last-write-wins uploads.

Objects live under the vault's own prefix (`vault/<state-id>/…` and
`backup-head`), so a listing or a delete never crosses into another namespace.
A staged upload older than seven days that no retained revision references is
collection's only candidate.

### Model output modalities

`GET /api/models` carries one field a client may read as a capability claim:
`output_modalities` on each item — a string array whose elements are only
`"text"` and `"image"`, deduplicated, with `"text"` first when both are present.
`["image"]` alone is legal: a pure image model.

A current gateway always sends the field, and never sends `null`. A non-empty
array is the operator's explicit per-model declaration — set in the gateway's
model profile, and otherwise derived from the upstream catalog reference. An
empty array is the gateway saying it cannot assert, **not** a declaration that
the model produces nothing: a client still falls back to
`upstream_models[].catalog_reference.model.modalities.output` for it. A gateway
too old to send the field is treated the same way, so the two paths agree.

`protocols` is never a capability claim — it is the channel type's union, so an
OpenAI-compatible channel lists `openai-images` for every model behind it.

Deployment order matters here: the field does not exist until the gateway that
serves it is deployed. After that, a model still appears in a client's image
pickers only once an administrator sets its output type to image in the gateway
console — the client has nothing to infer from an undeclared model.

### Model reasoning levels

`GET /api/models` carries `reasoning_levels` on each item: a string array whose
elements come from the gateway's own vocabulary — `none`, `minimal`, `low`,
`medium`, `high`, `xhigh`, `max`, `ultra`, `persistent` — deduplicated and in that
order. The gateway says `none` where the desktop ladder says `off`, and `ultra`
and `persistent` exist only here. `default_reasoning_level` is an optional
companion naming one of them.

A current gateway always sends `reasoning_levels`, never `null`. An empty array
means the model declares no reasoning capability; a gateway too old to send the
field is read the same way. Both leave the client without a picker and without a
parameter — the absence of a declaration is not a declaration of `none`.
"Unspecified" is deliberately not one of the levels: sending no parameter is
always allowed, which is what a client's "default" row does.

This is the gateway's own per-model capability claim, and the only basis a client
has for sending a reasoning parameter:

- Only listed levels may be requested. `default_reasoning_level` is a claim only
  when it appears in the list (the gateway omits the key when the list is empty);
  a default that is not listed is ignored, because it would put an unreachable
  option first.
- A client never invents a level, never re-maps one onto another vocabulary, and
  never sends one that is not in the list. Values are sent verbatim: mapping
  `none` to `off`, or dropping `ultra`, would ask for something the user did not
  choose. A client may label `none` however it labels "no extra thinking"
  elsewhere; the label never changes the value it sends.
- When a client does send one, Chat Completions carries `reasoning_effort` and
  Responses carries `reasoning: { effort }`. Image generation takes no reasoning
  parameter at all.

### Mobile chat availability

`GET /api/models` may also carry `mobile_chat` on each item, a boolean.

- `true` opens the model to mobile conversations. `false` keeps it off phones,
  and a mobile client must not offer it for chat even when everything else about
  the model would allow it.
- A gateway that does not send the field is older than the switch. Its models
  stay available: the field's absence is not "nothing is enabled", and reading it
  that way would empty every phone's chat list.
- The flag never describes image output. Image generation continues to depend on
  `output_modalities` alone, so a model may be open to image work on phones and
  closed to chat.

When a client sends a conversation to a model the operator closed, the gateway
may refuse it; a client that honours the flag never gets there, because it does
not offer the model in the first place.

### Gateway model profile

A Minih Router row's per-model configuration is maintained once, on the
gateway, and the row follows it field by field. `/api/models` carries the
effective profile on each item; a key the gateway omits is a field it has no
opinion on, never a value to write over the client's own.

| `/api/models` key | `models[]` field | Rule |
|---|---|---|
| `display_name` | `alias` | Trimmed, capped at 60 characters. |
| `context_window` | `contextWindow` | With `contextWindowSource: "gateway"`. |
| `max_output_tokens` | `maxTokens` | With `maxTokensSource: "gateway"`. |
| `reasoning_levels` | `thinkingLevels` | `none` is the desktop's `off`; `ultra` and `persistent` are dropped, and a declaration mapping to nothing leaves the ladder alone. |
| `default_reasoning_level` | `defaultThinkingLevel` | Only when the mapped level is in the resulting ladder. |
| `thinking_protocol` | `thinkingProtocol` | `legacy` or `adaptive`. |
| `api_style` | `apiStyle` | One of the four forwarded wire APIs; any other value is ignored. |
| `input_modalities` | `supportsImages`, `supportsDocuments` | A non-empty list is authoritative per item; an empty or missing list asserts nothing. |
| `output_modalities` | image-model designation | A model that produces images is added to `settings.imageGenerationModels`. |
| `model_kind` | `kind` | `embedding` is stored; `chat` clears the marker. |
| `native_web_search` | `nativeWebSearch` | `false` stores absence, the same off state. |
| `system_prompt` | `systemPrompt` | Trimmed, capped at 8,000 characters. |

Only a top-level key counts as a declaration. `context_window`,
`max_output_tokens` and `input_modalities` also describe the model for display
and for seeding a newly added binding, where a gateway fills in the upstream
catalog reference — that fallback is knowledge about the model, not the
operator's answer for this row, and a client must never write it onto an
existing binding or mark it as the gateway's. The parsed model keeps the two
apart (`declaredProfile` versus the effective `contextWindow` / `maxOutput` /
`inputModalities`), so an older gateway that only copies catalog values leaves
every stored limit and capability alone.

Deliberately absent: `availableForSubagents` is a personal choice about this
machine and stays local.

Ownership is per field. A field the gateway declares is written while it still
follows (`profileSources[field] = "gateway"`); editing that field in the model
dialog writes the value and pins it (`"user"`), and the dialog's "restore
gateway values" action hands the declared fields back and applies the profile
immediately. A row's image-model designation follows the same rule through
`profileSources.imageGeneration`.

The merge runs when the models page opens (as part of the catalog mirror) and
once at application start. Both paths read the same `/api/models` answer the
page already fetches — no extra polling — and write only when the merged result
differs, so a start with nothing to do writes nothing. The startup path merges
the bindings a row already carries and never adds a model: mirroring the
catalog is the page's job, and a restart must not resurrect a model the user
removed.

Degradation: an unreachable gateway, a rejected key, a gateway that predates
these keys, or a gateway that lists a model without a profile all leave every
row exactly as stored, and report nothing to the user. Image-designation
removal is always the user's: a model the gateway stops marking keeps its
designation, because taking it away would break image generation that works.

## 6. Security constraints

1. raw secrets never returned by list/get provider APIs
2. `headers` must not store `Authorization: Bearer <secret>` if secret store can be used
3. export settings excludes secrets by default

## 7. Migration

- schema version via `PRAGMA user_version` (04-data-storage §7)
- provider records additive-evolved; per-provider extension fields land in `config_json`
- unknown future protocol values should not crash older app versions (ignore/disable with warning)
- an unknown or legacy `apiStyle` remains editable: the provider editor uses
  `chat_completions` as its safe UI fallback, and a subsequent save repairs the
  stored style instead of crashing while normalizing the base URL

## 8. SQL (Rust-owned SQLite)

The canonical DDL lives in [04-data-storage](04-data-storage.md) (D086). Summary of the provider-domain tables:

```sql
-- providers: id/name/vendor_key/type/protocol/api_style/auth_kind/base_url/
--            enabled/secret_ref/default_model_id + config_json (headers,
--            compatibility, future knobs), INTEGER ms timestamps
-- models:    PK(provider_id, model_id), display_name, source
--            (bundled|discovered|user), capabilities_json, context_window,
--            max_output_tokens, deprecated — refresh upserts never overwrite
--            source='user' rows
-- secrets_meta: secret_ref PK, owner_kind/owner_id, kind, backend
```

> Raw secret material is **not** stored in these tables.

## 9. Host method contracts (v1)

### `providers.list`
- in: `{ includeDisabled?: boolean }`
- out: `{ providers: ProviderPublic[] }`
- `ProviderPublic` excludes raw secrets; includes `hasSecret: boolean` (true
  for **either** credential), `hasOauth: boolean`, the non-secret
  `oauthAccountLabel?: string`, and optional `headers?: Record<string, string>`

### `providers.reorder`
- in: `{ id: string, targetId: string, placement: "before" | "after" }`
- out: `{ ok: true }`
- Atomically move the source relative to the target in the current host list.
  A missing source/target or invalid placement returns `INVALID_PARAMS` without
  writing. Moving to the current position is a successful no-op.
- Persist ordered provider IDs in `kv` at `providers.order`. `providers.list`
  applies that order before returning rows; absent metadata preserves creation
  order. New providers follow saved rows in creation order, deleted IDs are
  ignored, and disabled rows keep their relative position when filtered out.
- This is a display preference, including for plugin-owned rows. Provider
  configuration, credentials, enabled state, timestamps and the default model
  remain unchanged. Plugin configuration write restrictions still apply.
- Uses the existing `kv` extension boundary; no database migration or protocol
  version bump. Older applications ignore this metadata.

### `providers.create` / `providers.update`
- in: provider fields + optional `secretValue` + optional `oauthAccountLabel`
  (merged into `config_json.oauth`, cleared with an empty string) + optional
  `headers` (merged into `config_json.headers`, cleared with `{}`); leftover
  `config_json.userAgent` migrates into `headers["User-Agent"]` on read; legacy
  clients may still send `supportsReasoning` / `supportedThinkingLevels`; new
  clients send `models: ModelBinding[]`
- behavior: persist config; if secretValue present, write secret store and set
  `secretRef`; legacy thinking fields may remain in
  `config_json.compatibility` but do not affect runtime resolution
- a plugin-owned row is refused with `PROVIDER_OWNED_BY_PLUGIN`; its declaration
  is the only writer of its own fields (§2)
- out: `ProviderPublic`

### `providers.delete`
- in: `{ id, deleteSecret?: boolean }` default `deleteSecret=true`
- behavior: clears both credential refs (`:api_key` and `:oauth`) and their
  metadata rows, so a re-created provider can never inherit a stranger's
  refresh token. The renderer uses this same operation for removing one OAuth
  account, so deleting one row cannot remove another account with the same
  `vendorKey`
- a plugin-owned row is refused with `PROVIDER_OWNED_BY_PLUGIN`; the owning
  plugin's lifecycle removes it
- out: `{ ok: true }`

### `providers.testConnection`
- in: `{ id, modelId?: string }`
- out: `{ ok: boolean, latencyMs?: number, error?: AppError, sampleModelId?: string }`
- an `authKind: "oauth"` row proves itself by resolving vendor auth (refreshing
  the token if it expired) instead of probing the network with a key it does
  not have

### `providers.listModels`
- renderer IPC in: `{ providerId, source?: "cache"|"refresh" }`; `cache`
  returns the durable catalog without provider network access, while `refresh`
  probes the provider for selectable IDs and decorates the answer with the
  local models.dev snapshot; the catalog list is used only when discovery has
  no usable answer
- host RPC in: `{ providerId?: string }`; reads only the Rust-owned `models`
  table
- for an `authKind: "oauth"` row Electron main reads the signed-in account's
  model IDs (see `03-runtime/11-provider-model-system.md`) instead of the
  published catalog. pi-ai `models.getAvailable` may provide fallback IDs only
  when that request fails; it never supplies chat-model limits or capabilities.
  Each returned model carries the apiStyle its wire API implies.
  `openai-codex` calls `GET {base}/codex/models`, so an account id such as
  `gpt-6-luna` appears without a pin update; models.dev does not invent those
  IDs. Copilot still hides models the account did not enable.
- out: `{ models: ModelCatalogItem[] }`; each known model carries the complete
  models.dev metadata including `reasoning`, `supportedThinkingLevels`, limits,
  modalities, output types, and capability tags. Cached/provider claims cannot
  override the local catalog record.

### `providers.lookupModel`
- renderer IPC in: `{ modelId, baseUrl?, providerId?, vendorKey? }`
- out: `{ info: ModelInfo | null }`
- reads only the local models.dev snapshot: `ensureLoaded` then `findModel`,
  with no provider network access and no host RPC. `vendorKey` and `baseUrl`
  only disambiguate which published provider owns a duplicate id; `providerId`
  is echoed back on the returned record for the settings surface.
- exists because `providers.listModels` only describes a saved or reached
  provider's catalogue: a hand-typed custom id has no other channel to its
  published limits before the provider is saved.
- a hit seeds the new binding exactly like a picked model
  (`bindingFromModelInfo`): published context window, max output tokens, and
  thinking levels, with `contextWindowSource: "catalog"`, while the stored id
  stays exactly what the user typed (`bindingForCustomModelInfo`). A miss
  (`null`) keeps today's behavior: the picker seeds the custom binding with the
  generic 128,000 / 8,192 defaults and no thinking levels
  (`bindingForCustomModel`). The row is written first and upgraded in place, so
  a slow, failed, or unpublished lookup still leaves exactly one usable row and
  never overwrites an edit or delete made while it was in flight.

### `providers.cacheModels` (internal host RPC)
- in: `{ providerId, models: DiscoveredModelInput[] }`
- behavior: transactionally upsert successful live discovery into `models` as
  `source='discovered'`; never overwrite `source='user'` rows and never delete
  prior cache rows on a failed or partial refresh
- out: `{ cached: number, models: ModelCatalogItem[] }`
- raw secrets and authorization headers are never part of this call

### `providers.refreshModels`
- in: `{ id }`
- out: `{ added: number, updated: number, removed: number, models: ModelCatalogItem[] }`

### `providers.upsertUserModel` / `providers.deleteUserModel`
- manage free-form / override model entries

## 10. Validation rules

1. API/custom `name` unique (case-insensitive) among editable providers;
   OAuth rows may share a vendor display name because `providerId` is their
   account identity
2. `openai_compatible` / local gateways require absolute `baseUrl` unless preset says optional
3. `apiStyle=opencode_go` requires the fixed OpenCode Go name and endpoint; clients must not accept overrides
4. `authKind=none` forbidden for cloud presets that require keys
5. headers keys are case-insensitive unique, at most 32 entries; names
   alphanumeric plus hyphen; values folded from fullwidth to half-width, then
   trimmed, at most 4096 bytes, no CR/LF, printable Latin-1 only — a character
   above U+00FF or a control character is refused with the character and its
   index named
6. reserved header names (`authorization`, `host`, `content-type`,
   `x-api-key`, `x-opencode-session`, and the rest listed above) are rejected
7. secretValue max length enforced (e.g. 8KB); a fullwidth value folds to
   half-width on write and on read, because the key is signed into an HTTP
   header. A key that is still not Latin-1 is **not** refused: some auth kinds
   do not put the key in a header (a query parameter, a SigV4 signature), so
   the writer cannot know. Such a key keeps failing at request time.
8. modelId must be non-empty trimmed string; allow `/`, `.`, `:`, `-`
9. unknown protocol on older clients => provider shown disabled with warning, not crash
10. Legacy `supportsReasoning`, when present, must still validate as boolean but
   has no runtime effect
11. Legacy `supportedThinkingLevels`, when present, must still validate as an
  array of canonical thinking levels but has no runtime effect

User-created custom endpoints may use `authKind=none`. Updating an editable
provider to this auth kind removes its API-key secret from the secret store and
clears `secret_ref`; OAuth credentials use their separate lifecycle. The
runtime sends no API-key or Authorization credential for a `none` provider.

## 11. Secret ref format

```text
secret:provider:<providerId>:api_key
secret:provider:<providerId>:oauth
```

The two refs are independent, so one row may hold a key, a vendor account, or
both; see [14-secrets-storage](14-secrets-storage.md) §10. Future multi-secret
providers may add further suffixes (`:client_secret`, etc.).

### Endpoint format guidance and native search

A provider keeps one saved service entry. Enabling `ModelBinding.nativeWebSearch`
does not rewrite its URL, API style, name, credential reference, or other models.
The UI and runtime share `nativeWebSearchTransport`: for exact published HTTPS
origins and paths, an opted-in Chat Completions request uses an existing search
adapter. DeepSeek (`api.deepseek.com`, root or `/v1`) uses `/anthropic/v1/messages`;
xAI and OpenAI (`api.x.ai/v1`, `api.openai.com/v1`) use Responses at the same
origin. Turning search off uses the original configured transport again.
Existing Responses, Codex, Anthropic and explicitly selected other protocols
retain their behavior. Vendor/model names never cause routing; proxies, custom
ports, unrelated paths, userinfo, queries and fragments do not match.

No extra DeepSeek preset, search service, interface-switch action, migration or
new IPC field is introduced. Unknown connection formats stay unavailable in
this app; that is not a claim about a vendor website or other API. Some official
search APIs require distinct adapters; see the native search provider audit.

#### Endpoint resolution

A typed Base URL is resolved before anything is probed. Resolution is one pure
shared layer (`@minih-agent/shared/provider-endpoint`) that the settings dialog
and Electron main both call, so the address shown, the address probed and the
address saved cannot disagree:

- A bare host is completed with `https://` inside the origin the user named.
  Credentials, queries and fragments are still refused.
- A pasted operation suffix (`/chat/completions`, `/responses`, `/messages`)
  names the format and is stripped from the base endpoint; `/models` only marks
  a discovery URL. A suffix belonging to another format is kept in place — the
  mismatch is the user's to resolve, not a silent retarget of the row.
- The format comes, in order, from the user's own choice, the pasted operation,
  an exact published endpoint, a known host, and the publisher's `npm` adapter,
  falling back to Chat Completions. A model ID never participates: a gateway
  serving `gpt-*`, `claude-*` and `gemini-*` behind one Chat Completions route
  keeps that route.
- When the endpoint decided the format, the custom form says
  "Auto detected: …" next to the selector. A format picked by hand — or a named
  preset's own — outranks every inference from that point on.

Discovery then probes the resolved candidates: at most four, deduplicated, in
confidence order, all on the origin the user typed. The first candidate that
publishes models wins, and the address it answered on becomes the Base URL the
form shows and saves. The sweep shares one 12-second budget rather than giving
each candidate its own, and it runs candidates serially because every request
carries the user's API key. That key never reaches another origin, including
across a redirect: a cross-origin redirect is refused instead of followed.
Provider-specific paths (`/v1beta`, `/compatible-mode/v1`) come from the
endpoint registry, never from a blanket heuristic, and are offered only when the
host was named without a path: a typed path is that deployment's own answer, so
a `/api/v1` that publishes nothing is reported instead of being swapped for the
registry's `/api/paas/v4` sibling. The only generic extra path is `/v1` for an
unknown OpenAI-compatible endpoint. Every published model-list shape is read —
`data[].id`, Google's `models[].name`, and the `models[].slug` rows Zhipu's
OpenAI Responses endpoint returns — so an endpoint that answers is never treated
as empty. Connection testing reuses the same request builder, so "the model list
loaded" and "the connection test passed" always describe the same URL, auth
header and format — including a deployment whose model list authenticates
differently from its chat route, where the endpoint's declared model-list style
is what both surfaces use. Anthropic-style endpoints that return 404 because
they intentionally publish no model list may instead pass connection testing
through a same-origin `OPTIONS /v1/messages`
route probe; this proves reachability without sending credentials or a billable
model request, while model IDs remain manual.

### Which publisher a row is read against

A row that names no publisher of its own is read against the publisher its
endpoint identifies, in this order: the catalog entry whose published base URL
matches, the endpoint registry for a known host, then the catalog's own host
when exactly one provider publishes from it. That is what keeps a custom row on
a vendor's alternative API path — `https://open.bigmodel.cn/api/v1` for Zhipu's
OpenAI Responses endpoint — from showing generic 128k / 8k / text-only defaults
for models the catalog describes in full.

When nothing identifies a publisher at all — a relay, or a host the catalog does
not know — the publishers this app ships a provider for answer first: they are
the vendors and gateways behind the first-class presets, so their records
describe the model, while a reseller's own flags describe its own deployment of
it. Only when none of them states the ID does the pool widen to every publisher
that does, because an ID a relay alone carries would otherwise be shown as a
generic 128k text-only row. Within that pool the publishers' agreement is
claimed: the lower median of their limits and, for every capability but tool
support, only what all of them state, so the answer can only under-claim. Tool
support follows the majority of the publishers that state it: an ID a relay lists
can be stated by a hundred publishers, and one dissenting reseller must not decide
— or void — the claim for a deployment it does not describe. An even split states
no majority and claims nothing. Two routes that merely share a name leaf
(`provider-a/foo` vs `gateway/foo`) are not one model, so an ID whose identity is
genuinely unknown still resolves to nothing. A record borrowed this way states no
reasoning wire shape — that is a property of the deployment — and an Anthropic
Messages row keeps Anthropic's own shape. A model ID never decides which
publisher is read.

The lookup answers for the IDs a row already lists, so a served ID whose published
record is an audio model — a TTS or ASR sibling — resolves to that record too.
Only the catalog listing is scoped to text/agent models, because it decides which
models a row offers.

Metadata matching may follow a release stamp: `mify/mimo-v2.5-pro-0731` borrows
the published record of `mimo-v2.5-pro`, and a record the catalog publishes
under exactly the requested ID still wins over such an alias. The alias is
metadata only: a configured binding keeps the wire ID the service served.

Invalid or credential-bearing URLs still give no advice, and Cancel still does
not persist draft changes.
