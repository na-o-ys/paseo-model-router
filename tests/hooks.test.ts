import assert from "node:assert/strict";
import { mkdtemp, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import type { PluginHandlerContext } from "@getpaseo/plugin/server";

type PaseoApi = PluginHandlerContext["paseo"];
import type { PluginNotifications, PluginSettings } from "@getpaseo/plugin/server";
import { routingSettingsSchema, type RoutingSettings } from "../shared/settings";
import {
  ROUTER_METADATA_KEY,
  ROUTER_RESULT_METADATA_KEY,
  ROUTER_SUGGESTION_METADATA_KEY,
} from "../shared/types";
import { ExternalHealthChecker } from "../server/health";
import {
  evaluateSwitchSuggestion,
  handleAgentCreateBefore,
  handleAgentTurnAfter,
} from "../server/hooks";

function makeFakeSettings(values: RoutingSettings): PluginSettings<typeof routingSettingsSchema> {
  return {
    async read() {
      return { status: "ready", values, revision: "rev-1" };
    },
    subscribe() {
      return () => {};
    },
  };
}

function makeFakePaseo(options: {
  snapshotEntries: unknown[];
  usageProviders?: unknown[];
  workspace?: { workspaceDirectory: string; projectDisplayName: string };
}): PaseoApi {
  return {
    providers: {
      snapshot: async () => ({ entries: options.snapshotEntries }),
      listUsage: async () => ({
        fetchedAt: "2026-12-20T12:00:00.000Z",
        providers: options.usageProviders ?? [],
      }),
    },
    config: {
      get: async () => ({ requestId: "req-1", config: { agents: { providers: {} } } }),
    },
    workspaces: {
      ref: () => ({
        refresh: async () => options.workspace ?? null,
      }),
    },
  } as unknown as PaseoApi;
}

describe("handleAgentCreateBefore", () => {
  const settings = routingSettingsSchema.parse({
    enabled: true,
    defaultCategory: "General",
    probeExternalHealth: false,
    categories: [
      { name: "UI", models: ["claude-fable-5-2"], useFallback: true },
      { name: "General", models: ["gpt-6.3-astra"], useFallback: true },
      { name: "Redteam", models: ["zai-coding-plan/glm-5.4"], useFallback: false },
    ],
    fallback: ["claude-sonnet-5-5"],
    workspaceRules: [
      { id: "r-ui", matchType: "project", pattern: "web-app", category: "UI", note: "" },
    ],
  });

  const snapshotEntries = [
    {
      provider: "claude",
      label: "Claude",
      enabled: true,
      status: "ready",
      modes: [{ id: "auto" }, { id: "plan" }],
      defaultModeId: "auto",
      models: [
        { id: "claude-fable-5-2", label: "Fable 5.2", thinkingOptions: [{ id: "medium" }, { id: "high" }] },
        { id: "claude-sonnet-5-5", label: "Sonnet 5.5", thinkingOptions: [{ id: "medium" }] },
      ],
    },
    {
      provider: "codex",
      label: "Codex",
      enabled: true,
      status: "ready",
      modes: [{ id: "auto-review" }, { id: "full-access" }],
      defaultModeId: "auto-review",
      models: [
        { id: "gpt-6.3-astra", label: "GPT-6.3-Astra", thinkingOptions: [{ id: "high" }] },
      ],
    },
  ];

  it("does NOT intervene when model is directly specified without router metadata", async () => {
    const result = await handleAgentCreateBefore({
      request: {
        config: { provider: "claude", model: "claude-sonnet-5-5", cwd: "/tmp" },
        metadata: {},
        workspaceId: "wks_1",
      },
      paseo: makeFakePaseo({ snapshotEntries }),
      settingsHandle: makeFakeSettings(settings),
      healthChecker: new ExternalHealthChecker(),
    });
    assert.equal(result, undefined);
  });

  it("does NOT intervene when composer metadata is mode: manual", async () => {
    const result = await handleAgentCreateBefore({
      request: {
        config: { provider: "claude", model: "claude-sonnet-5-5", cwd: "/tmp" },
        metadata: { [ROUTER_METADATA_KEY]: { mode: "manual" } },
        workspaceId: "wks_1",
      },
      paseo: makeFakePaseo({ snapshotEntries }),
      settingsHandle: makeFakeSettings(settings),
      healthChecker: new ExternalHealthChecker(),
    });
    assert.equal(result, undefined);
  });

  it("routes UI auto-mode draft and sanitizes incompatible provider options when switching base provider", async () => {
    const result = await handleAgentCreateBefore({
      request: {
        config: {
          provider: "claude",
          model: "claude-sonnet-5-5",
          modeId: "auto",
          thinkingOptionId: "medium",
          providerOptions: { effort: "low" },
          cwd: "/tmp/other",
        },
        metadata: { [ROUTER_METADATA_KEY]: { mode: "auto" } },
        workspaceId: "wks_default",
      },
      paseo: makeFakePaseo({
        snapshotEntries,
        workspace: { workspaceDirectory: "/tmp/other", projectDisplayName: "other" },
      }),
      settingsHandle: makeFakeSettings(settings),
      healthChecker: new ExternalHealthChecker(),
    });

    assert.ok(result);
    assert.equal(result.config.provider, "codex");
    assert.equal(result.config.model, "gpt-6.3-astra");
    // Incompatible Claude modeId, thinkingOptionId ("medium" not in ["high"]), and providerOptions are cleared
    assert.equal(result.config.modeId, undefined);
    assert.equal(result.config.thinkingOptionId, undefined);
    assert.equal(result.config.providerOptions, undefined);
    assert.ok(result.metadata[ROUTER_RESULT_METADATA_KEY]);
  });

  it("routes based on workspace rule when project matches", async () => {
    const result = await handleAgentCreateBefore({
      request: {
        config: { provider: "codex", cwd: "/tmp/web-app" },
        metadata: {},
        workspaceId: "wks_web",
      },
      paseo: makeFakePaseo({
        snapshotEntries,
        workspace: { workspaceDirectory: "/tmp/web-app", projectDisplayName: "web-app" },
      }),
      settingsHandle: makeFakeSettings(settings),
      healthChecker: new ExternalHealthChecker(),
    });

    assert.ok(result);
    assert.equal(result.config.provider, "claude");
    assert.equal(result.config.model, "claude-fable-5-2");
  });

  it("throws and notifies user when Redteam (no fallback) has zero available models", async () => {
    const sent: Array<{ title: string; body?: string }> = [];
    const notifications = {
      async send(input: { title: string; body?: string }) {
        sent.push(input);
        return { status: "sent" as const };
      },
    } as unknown as PluginNotifications;

    await assert.rejects(
      () =>
        handleAgentCreateBefore({
          request: {
            config: { provider: "opencode", cwd: "/tmp" },
            metadata: { [ROUTER_METADATA_KEY]: { mode: "category", category: "Redteam" } },
            workspaceId: null,
          },
          paseo: makeFakePaseo({ snapshotEntries }),
          settingsHandle: makeFakeSettings(settings),
          healthChecker: new ExternalHealthChecker(),
          notifications,
        }),
      /no fallback configured/i,
    );
    assert.equal(sent.length, 1);
    assert.match(sent[0].title, /Redteam/);
  });
});

describe("ExternalHealthChecker", () => {
  it("detects OpenRouter positive vs exhausted balance and oMLX reachability/model presence", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "paseo-mr-health-"));
    try {
      const cfgPath = path.join(dir, "opencode.json");
      await writeFile(
        cfgPath,
        JSON.stringify({
          provider: {
            openrouter: { options: { apiKey: "or-test-key" } },
            omlx: { options: { baseURL: "https://llm.example.test/v1" } },
          },
        }),
        "utf8",
      );

      let creditsRemaining = 10;
      let omlxUp = true;

      const checker = new ExternalHealthChecker({
        opencodeConfigPath: cfgPath,
        fetchFn: (async (url: string | URL) => {
          const s = String(url);
          if (s.includes("openrouter.ai")) {
            return new Response(
              JSON.stringify({ data: { total_credits: 100, total_usage: 100 - creditsRemaining } }),
              { status: 200 },
            );
          }
          if (!omlxUp) {
            throw new Error("ECONNREFUSED");
          }
          return new Response(
            JSON.stringify({ data: [{ id: "splash/Qwen4-35B-A3B-Uncensored-Q6_K" }] }),
            { status: 200 },
          );
        }) as unknown as typeof fetch,
      });

      const orOk = await checker.checkOpenCodeModel("openrouter/deepseek/deepseek-v4.1-flash-1214", true);
      assert.equal(orOk?.ok, true);
      assert.equal(orOk?.remainingUsd, 10);

      creditsRemaining = 0;
      const orZero = await checker.checkOpenCodeModel("openrouter/deepseek/deepseek-v4.1-flash-1214", true);
      assert.equal(orZero?.ok, false);

      const qwenOk = await checker.checkOpenCodeModel("omlx/splash/Qwen4-35B-A3B-Uncensored-Q6_K", true);
      assert.equal(qwenOk?.ok, true);

      const missingModel = await checker.checkOpenCodeModel("omlx/muse/glimmer-1.5", true);
      assert.equal(missingModel?.ok, false);

      omlxUp = false;
      const qwenDown = await checker.checkOpenCodeModel("omlx/splash/Qwen4-35B-A3B-Uncensored-Q6_K", true);
      assert.equal(qwenDown?.ok, false);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe("evaluateSwitchSuggestion and handleAgentTurnAfter", () => {
  it("suggests same-provider switch when current model is exhausted and clears when already optimal", () => {
    const switchSuggestion = evaluateSwitchSuggestion({
      decision: {
        status: "routed",
        category: "work",
        categorySource: "adhoc",
        selected: {
          providerId: "claude",
          baseProvider: "claude",
          providerLabel: "Claude",
          modelId: "claude-opus-5-5",
          modelName: "Opus 5.5",
        },
        reason: "[work] pace-headroom match",
        evaluations: [
          {
            requestedModel: "claude-fable-5-2",
            tier: "main",
            providerId: "claude",
            modelId: "claude-fable-5-2",
            eligible: false,
            hasWeeklyWindow: true,
            remainingPct: 0,
            reason: "Weekly · Fable exhausted",
          },
          {
            requestedModel: "claude-opus-5-5",
            tier: "main",
            providerId: "claude",
            modelId: "claude-opus-5-5",
            eligible: true,
            hasWeeklyWindow: true,
            remainingPct: 70,
            hasPaceHeadroom: true,
            reason: "headroom",
          },
        ],
      },
      currentProvider: "claude",
      currentModel: "claude-fable-5-2",
    });

    assert.ok(switchSuggestion);
    assert.equal(switchSuggestion.kind, "switch");
    assert.equal(switchSuggestion.sameProvider, true);
    assert.equal(switchSuggestion.urgent, true);
    assert.equal(switchSuggestion.suggestedModel, "claude-opus-5-5");

    // Already on optimal model -> null
    const none = evaluateSwitchSuggestion({
      decision: {
        status: "routed",
        category: "work",
        categorySource: "adhoc",
        selected: {
          providerId: "claude",
          baseProvider: "claude",
          providerLabel: "Claude",
          modelId: "claude-opus-5-5",
          modelName: "Opus 5.5",
        },
        reason: "[work] pace-headroom match",
        evaluations: [],
      },
      currentProvider: "claude",
      currentModel: "claude-opus-5-5",
    });
    assert.equal(none, null);
  });

  it("writes suggestion metadata on turn failure and clears suggestion when agent is in manual mode", async () => {
    const settings = routingSettingsSchema.parse({
      enabled: true,
      defaultCategory: "work",
      probeExternalHealth: false,
      categories: [
        { name: "work", models: ["model-a", "model-b"], useFallback: false },
      ],
    });

    const writtenPatches: Array<Record<string, unknown>> = [];
    const fakePaseo = {
      providers: {
        snapshot: async () => ({
          entries: [
            {
              provider: "prov-a",
              label: "Provider A",
              enabled: true,
              status: "ready",
              models: [{ id: "model-a", label: "Model A" }],
            },
            {
              provider: "prov-b",
              label: "Provider B",
              enabled: true,
              status: "ready",
              models: [{ id: "model-b", label: "Model B" }],
            },
          ],
        }),
        listUsage: async () => ({
          fetchedAt: "2026-12-20T12:00:00.000Z",
          providers: [
            {
              providerId: "prov-a",
              displayName: "Provider A",
              status: "available",
              windows: [{ id: "weekly", label: "Weekly", remainingPct: 0 }],
              balances: [],
            },
            {
              providerId: "prov-b",
              displayName: "Provider B",
              status: "available",
              windows: [{ id: "weekly", label: "Weekly", remainingPct: 90 }],
              balances: [],
            },
          ],
        }),
      },
      config: {
        get: async () => ({ requestId: "r1", config: { providers: {} } }),
      },
      workspaces: {
        ref: () => ({ refresh: async () => null }),
      },
      agents: {
        ref: () => ({
          refresh: async () => ({ model: "model-a" }),
          setMetadata: async (patch: Record<string, unknown>) => {
            writtenPatches.push(patch);
          },
        }),
      },
    } as unknown as PaseoApi;

    const suggestion = await handleAgentTurnAfter({
      agent: {
        id: "ag-1",
        workspaceId: null,
        provider: "prov-a",
        cwd: "/tmp",
        background: false,
        metadata: { [ROUTER_METADATA_KEY]: { mode: "category", category: "work" } },
      },
      outcome: { kind: "failed", error: { message: "429 rate limit exceeded" } },
      paseo: fakePaseo,
      settingsHandle: makeFakeSettings(settings),
      healthChecker: new ExternalHealthChecker(),
    });

    assert.ok(suggestion);
    assert.equal(suggestion.suggestedProvider, "prov-b");
    assert.equal(suggestion.sameProvider, false);
    assert.equal(suggestion.urgent, true);
    assert.ok(writtenPatches[0]?.[ROUTER_SUGGESTION_METADATA_KEY]);

    // Manual mode clears existing suggestion
    writtenPatches.length = 0;
    const cleared = await handleAgentTurnAfter({
      agent: {
        id: "ag-1",
        workspaceId: null,
        provider: "prov-a",
        cwd: "/tmp",
        background: false,
        metadata: {
          [ROUTER_METADATA_KEY]: { mode: "manual" },
          [ROUTER_SUGGESTION_METADATA_KEY]: suggestion,
        },
      },
      outcome: { kind: "completed" },
      paseo: fakePaseo,
      settingsHandle: makeFakeSettings(settings),
      healthChecker: new ExternalHealthChecker(),
    });
    assert.equal(cleared, null);
    assert.equal(writtenPatches[0]?.[ROUTER_SUGGESTION_METADATA_KEY], null);
  });

  it("does NOT suggest switching to itself when refresh() returns { agent: { model } } and model is over-pace", async () => {
    const settings = routingSettingsSchema.parse({
      enabled: true,
      defaultCategory: "work",
      overtakeMode: "main",
      probeExternalHealth: false,
      categories: [{ name: "work", models: ["model-a"], useFallback: false }],
      fallback: [],
      workspaceRules: [],
    });

    const fakePaseo = {
      providers: {
        snapshot: async () => ({
          entries: [
            {
              provider: "prov-a",
              label: "Provider A",
              enabled: true,
              status: "ready",
              models: [{ id: "model-a", label: "Model A" }],
            },
          ],
        }),
        listUsage: async () => ({
          fetchedAt: new Date().toISOString(),
          providers: [
            {
              providerId: "prov-a",
              displayName: "Provider A",
              status: "available",
              windows: [
                {
                  id: "weekly",
                  label: "Weekly",
                  remainingPct: 50,
                  resetsAt: new Date(Date.now() + 6 * 24 * 3600 * 1000).toISOString(),
                  durationSeconds: 7 * 24 * 3600,
                },
              ],
              balances: [],
            },
          ],
        }),
      },
      config: {
        get: async () => ({ requestId: "r1", config: { providers: {} } }),
      },
      workspaces: {
        ref: () => ({ refresh: async () => null }),
      },
      agents: {
        ref: () => ({
          // Real PaseoAgentRefetchResult shape: { agent: { model }, project }
          refresh: async () => ({ agent: { id: "ag-2", model: "model-a" }, project: null }),
          setMetadata: async () => {},
        }),
      },
    } as unknown as PaseoApi;

    const suggestion = await handleAgentTurnAfter({
      agent: {
        id: "ag-2",
        workspaceId: null,
        provider: "prov-a",
        cwd: "/tmp",
        background: false,
        metadata: { [ROUTER_METADATA_KEY]: { mode: "category", category: "work" } },
      },
      outcome: { kind: "completed" },
      paseo: fakePaseo,
      settingsHandle: makeFakeSettings(settings),
      healthChecker: new ExternalHealthChecker(),
    });

    assert.equal(suggestion, null);

    // Guard when currentModel is null or provider-prefixed on the same provider
    const overPaceDecision = {
      status: "routed" as const,
      category: "work",
      categorySource: "adhoc" as const,
      selected: {
        providerId: "prov-a",
        baseProvider: "prov-a",
        providerLabel: "Provider A",
        modelId: "model-a",
        modelName: "Model A",
        modeIds: [],
        thinkingOptionIds: [],
      },
      reason: "over-pace",
      evaluations: [
        {
          requestedModel: "model-a",
          tier: "main" as const,
          providerId: "prov-a",
          modelId: "model-a",
          eligible: true,
          hasWeeklyWindow: true,
          hasPaceHeadroom: false,
          reason: "Weekly 50% left < 85% week left (over-pace)",
        },
      ],
    };
    assert.equal(
      evaluateSwitchSuggestion({
        decision: overPaceDecision,
        currentProvider: "prov-a",
        currentModel: null,
      }),
      null,
    );
    assert.equal(
      evaluateSwitchSuggestion({
        decision: overPaceDecision,
        currentProvider: "prov-a",
        currentModel: "prov-a/model-a",
      }),
      null,
    );
  });
});
