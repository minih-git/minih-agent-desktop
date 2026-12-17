/**
 * [INPUT]: Desktop runtime declarations and the real pi-ai Responses adapter.
 * [OUTPUT]: Outbound request contracts for Minih Router's non-strict function tools.
 * [POS]: Provider-binding regressions at the serialized HTTP request boundary.
 * [PROTOCOL]: Update this header when its dependencies or responsibility change.
 */
import { Type, type Api, type Context, type Model, type Tool } from "@earendil-works/pi-ai";
import type { AgentTool } from "@earendil-works/pi-agent-core";
import type { SubagentDefinition } from "@minih-agent/shared";
import { describe, expect, it } from "vitest";
import { genericModelConfig } from "./model-capabilities.js";
import {
  buildProviderModel,
  createProviderModels,
  type RuntimeProviderConfig,
} from "./provider-binding.js";
import { DesktopAgentRuntime } from "./runtime.js";

const provider: RuntimeProviderConfig = {
  id: "router-fixture",
  name: "Fixture router",
  vendorKey: "minih-router",
  baseUrl: "https://router.invalid/v1",
  modelId: "fixture-model",
  apiKey: "fixture-key",
  apiStyle: "responses",
  supportsReasoning: false,
  supportedThinkingLevels: ["off"],
};
const role: SubagentDefinition = {
  name: "reviewer",
  description: "Review the task.",
  prompt: "Review only.",
  tools: ["Read"],
  source: "user",
};

/** Obtain the production schemas through the same deferred activation as a hand-off. */
async function runtimeTools(definitions: SubagentDefinition[] = []): Promise<Tool[]> {
  const runtime = new DesktopAgentRuntime({
    host: { call: async () => { throw new Error("No Host work is expected in this declaration fixture"); } },
    sessionId: "router-contract",
    mode: "agent",
    provider,
    thinkingLevel: "off",
    commandShell: { id: "bash", label: "Bash", dialect: "posix", available: true, isDefault: true },
    subagents: definitions,
    onEvent: () => {},
  });
  try {
    const view = runtime as unknown as { agent: { state: { tools: AgentTool[] } } };
    const search = view.agent.state.tools.find(({ name }) => name === "ToolSearch");
    if (!search) throw new Error("ToolSearch is missing");
    await search.execute("activate-create", { query: "SessionCreate" });
    await search.execute("activate-send", { query: "SessionSend" });
    runtime.setCompactionSettings(undefined);
    return ["SessionCreate", "SessionSend", "Read", "Bash"].map((name) => {
      const tool = view.agent.state.tools.find((candidate) => candidate.name === name);
      if (!tool) throw new Error(`Production tool missing after activation: ${name}`);
      return { name: tool.name, description: tool.description, parameters: tool.parameters };
    });
  } finally {
    await runtime.dispose();
  }
}

async function requestBody(
  config: RuntimeProviderConfig,
  context: Context,
  model: Model<Api> = buildProviderModel(config),
): Promise<Record<string, unknown>> {
  const bodies: Record<string, unknown>[] = [];
  const result = await createProviderModels(config, model).streamSimple(model, context, {
    maxRetries: 0,
    fetch: async (input, init) => {
      bodies.push(await new Request(input, init).json() as Record<string, unknown>);
      const completed = {
        type: "response.completed",
        response: { id: "fixture", status: "completed", output: [] },
      };
      return new Response(`event: response.completed\ndata: ${JSON.stringify(completed)}\n\n`, {
        headers: { "content-type": "text/event-stream" },
      });
    },
  }).result();
  expect(result.stopReason).toBe("stop");
  expect(bodies).toHaveLength(1);
  return bodies[0]!;
}

const user = { role: "user", content: "Create a hand-off after reading the workspace.", timestamp: 1 } as const;

function assertOrdinaryFunctions(body: unknown, tools: Tool[]): void {
  expect(body).toEqual(tools.map((tool) => expect.objectContaining({
    type: "function",
    name: tool.name,
    strict: false,
    parameters: JSON.parse(JSON.stringify(tool.parameters)),
  })));
}

describe("Minih Router Responses function-tool requests", () => {
  it.each([{ definitions: [] }, { definitions: [role] }])(
    "sends ordinary function tools as explicitly non-strict: $definitions",
    async ({ definitions }) => {
      const tools = await runtimeTools(definitions);
      const context: Context = { tools, messages: [user] };
      const current = await requestBody(provider, context);
      assertOrdinaryFunctions(current.tools, tools);
      expect(current.tools).toEqual(expect.arrayContaining([
        expect.objectContaining({ name: "SessionCreate", parameters: expect.objectContaining({ required: ["title"] }) }),
        expect.objectContaining({ name: "SessionSend", parameters: expect.objectContaining({ required: ["content"] }) }),
        expect.objectContaining({ name: "Read", parameters: expect.objectContaining({ required: [] }) }),
        expect.objectContaining({ name: "Bash", parameters: expect.objectContaining({ required: ["command"] }) }),
      ]));

      // The old capability omitted strict, leaving the gateway's default in control.
      const model = buildProviderModel(provider);
      const previous = await requestBody(provider, context, {
        ...model, compat: { ...model.compat, supportsStrictMode: false },
      });
      expect(previous.tools).toEqual(tools.map((tool) => expect.objectContaining({
        name: tool.name, parameters: JSON.parse(JSON.stringify(tool.parameters)),
      })));
      for (const index of tools.keys()) {
        expect(previous).not.toHaveProperty(`tools.${index}.strict`);
      }
    },
  );

  it.each(["flattened", "additional_tools", "tool_search_output"] as const)(
    "preserves non-strict schemas in mid-conversation %s additions",
    async (transport) => {
      const tools = await runtimeTools([role]);
      const config: RuntimeProviderConfig = {
        ...provider,
        modelConfig: {
          ...genericModelConfig(provider.modelId, provider.baseUrl),
          source: "models.dev",
          transcriptBinding: { modelId: provider.modelId, api: "openai-responses", baseUrl: provider.baseUrl! },
          compat: {
            supportsMidConvoSystemMessages: true,
            supportsAdditionalTools: transport === "additional_tools",
            supportsToolSearch: transport === "tool_search_output",
          },
        },
      };
      const body = await requestBody(config, { messages: [
        { role: "system", content: "Read first.", timestamp: 0, toolsAdded: tools.slice(2) },
        user,
        { role: "system", content: "The hand-off tools are now active.", timestamp: 2, toolsAdded: tools.slice(0, 2) },
        { ...user, timestamp: 3 },
      ] });
      if (transport === "flattened") {
        assertOrdinaryFunctions(body.tools, [...tools.slice(2), ...tools.slice(0, 2)]);
      } else {
        assertOrdinaryFunctions(body.tools, tools.slice(2));
        expect(body.input).toEqual(expect.arrayContaining([
          expect.objectContaining({
            type: transport,
            tools: tools.slice(0, 2).map((tool) => expect.objectContaining({
              name: tool.name,
              strict: false,
              parameters: JSON.parse(JSON.stringify(tool.parameters)),
              ...(transport === "tool_search_output" ? { defer_loading: true } : {}),
            })),
          }),
        ]));
      }
    },
  );

  it("preserves strict functions, grammar tools and hosted search without rewriting them", async () => {
    const config: RuntimeProviderConfig = {
      ...provider,
      modelConfig: {
        ...genericModelConfig(provider.modelId, provider.baseUrl),
        webSearch: true,
        compat: { supportsOpenAIGrammarTools: true },
      },
    };
    const tools: Tool[] = [
      { name: "Strict", description: "Strict JSON", parameters: Type.Object({ value: Type.String() }), constrainedSampling: { type: "json_schema", strict: "require" } },
      { name: "Grammar", description: "Grammar", parameters: Type.Object({ input: Type.String() }), constrainedSampling: { type: "grammar", variants: { openai_regex: "[a-z]+" } } },
    ];
    const body = await requestBody(config, { tools, messages: [user] });
    expect(body.tools).toEqual([
      expect.objectContaining({ type: "function", name: "Strict", strict: true }),
      { type: "custom", name: "Grammar", description: "Grammar", format: { type: "grammar", syntax: "regex", definition: "[a-z]+" } },
      { type: "web_search" },
    ]);
    expect(tools[0]!.parameters).not.toHaveProperty("additionalProperties");
  });

  it("leaves other Responses providers unchanged, even on the same URL", async () => {
    const tools = await runtimeTools();
    const config = { ...provider, vendorKey: "custom-gateway" };
    const body = await requestBody(config, { tools, messages: [user] });
    for (const index of tools.keys()) expect(body).not.toHaveProperty(`tools.${index}.strict`);
    expect(buildProviderModel(config).compat).not.toHaveProperty("supportsStrictMode");
  });

  it.each([
    { apiStyle: "chat_completions", api: "openai-completions" },
    { apiStyle: "anthropic_messages", api: "anthropic-messages" },
    { apiStyle: "google_generative_ai", api: "google-generative-ai" },
    { apiStyle: "openai_codex_responses", api: "openai-codex-responses" },
  ])(
    "does not change Minih Router's $apiStyle protocol compatibility",
    ({ apiStyle, api }) => {
      const config = { ...provider, apiStyle };
      const model = buildProviderModel(config);
      expect(model.api).toBe(api);
      expect(model.compat).not.toHaveProperty("supportsStrictMode");
    },
  );
});
