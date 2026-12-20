import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { routingSettingsSchema, type RoutingSettings } from "../shared/settings";
import type { ProviderModelCandidate } from "../shared/types";
import { routeForCategory } from "../server/router";

const NOW = Date.parse("2026-12-20T12:00:00.000Z");
const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;
const WEEK_SEC = 7 * 24 * 3600;

function isoOffset(ms: number): string {
  return new Date(NOW + ms).toISOString();
}

function makeSettings(overrides: Partial<RoutingSettings> = {}): RoutingSettings {
  return routingSettingsSchema.parse({
    enabled: true,
    defaultCategory: "General",
    allowLowerModelOvertake: false,
    categories: [
      { name: "UI", models: ["claude-fable-5-2", "claude-opus-5-5"], useFallback: true },
      { name: "NN", models: ["gpt-6.3-astra", "gemini-4-neon"], useFallback: true },
      {
        name: "General",
        models: [
          "gpt-6.3-astra",
          "gemini-4-neon",
          "claude-opus-5-5",
          "omlx/splash/Qwen4-35B-A3B-Uncensored-Q6_K",
        ],
        useFallback: true,
      },
      {
        name: "Redteam",
        models: [
          "zai-coding-plan/glm-5.4",
          "openrouter/deepseek/deepseek-v4.1-flash-1214",
          "omlx/splash/Qwen4-35B-A3B-Uncensored-Q6_K",
          "omlx/muse/glimmer-1.5",
        ],
        useFallback: false,
      },
    ],
    fallback: [
      "claude-sonnet-5-5",
      "gpt-6.2-sol",
      "omlx/splash/Qwen4-35B-A3B-Uncensored-Q6_K",
    ],
    ...overrides,
  });
}

function makeCandidate(
  partial: Partial<ProviderModelCandidate> & {
    providerId: string;
    modelId: string;
  },
): ProviderModelCandidate {
  return {
    baseProvider: partial.baseProvider ?? partial.providerId,
    providerLabel: partial.providerLabel ?? partial.providerId,
    modelName: partial.modelName ?? partial.modelId,
    available: partial.available ?? true,
    ...partial,
  };
}

describe("routingSettingsSchema defaults", () => {
  it("has no hardcoded categories, no default category, and overtake disabled", () => {
    const defaults = routingSettingsSchema.parse({});
    assert.equal(defaults.enabled, true);
    assert.equal(defaults.defaultCategory, null);
    assert.equal(defaults.allowLowerModelOvertake, false);
    assert.deepEqual(defaults.categories, []);
    assert.deepEqual(defaults.fallback, []);
    assert.deepEqual(defaults.workspaceRules, []);
  });
});

describe("routeForCategory", () => {
  it("picks highest-priority model when it has pace headroom", () => {
    const settings = makeSettings();
    const candidates: Record<string, ProviderModelCandidate[]> = {
      "claude-fable-5-2": [
        makeCandidate({
          providerId: "claude",
          modelId: "claude-fable-5-2",
          accountLabel: "main@example.com",
          usage: {
            sourceId: "claude",
            displayName: "Claude (main@example.com)",
            status: "available",
            windows: [
              { id: "weekly", label: "Weekly", remainingPct: 76, resetsAt: isoOffset(2 * DAY_MS), durationSeconds: WEEK_SEC },
              { id: "weekly_model_fable", label: "Weekly · Fable", remainingPct: 89, resetsAt: isoOffset(2 * DAY_MS), durationSeconds: WEEK_SEC },
            ],
            balances: [],
          },
        }),
      ],
      "claude-opus-5-5": [
        makeCandidate({
          providerId: "claude",
          modelId: "claude-opus-5-5",
          usage: {
            sourceId: "claude",
            displayName: "Claude (main@example.com)",
            status: "available",
            windows: [
              { id: "weekly", label: "Weekly", remainingPct: 76, resetsAt: isoOffset(2 * DAY_MS), durationSeconds: WEEK_SEC },
            ],
            balances: [],
          },
        }),
      ],
    };

    const result = routeForCategory({
      settings,
      categoryName: "UI",
      categorySource: "adhoc",
      resolveCandidates: (spec) => candidates[spec] ?? [],
      nowMs: NOW,
    });

    assert.equal(result.status, "routed");
    assert.equal(result.selected?.providerId, "claude");
    assert.equal(result.selected?.modelId, "claude-fable-5-2");
  });

  it("picks lower-priority main model with pace headroom when higher model is over-pace", () => {
    const settings = makeSettings();
    // Astra: 50% remaining with 6 days (85.7%) of week left -> over-pace
    // Neon: 80% remaining with 4 days (57.1%) of week left -> pace headroom
    const candidates: Record<string, ProviderModelCandidate[]> = {
      "gpt-6.3-astra": [
        makeCandidate({
          providerId: "codex",
          modelId: "gpt-6.3-astra",
          usage: {
            sourceId: "codex",
            displayName: "Codex",
            status: "available",
            windows: [
              { id: "weekly", label: "Weekly", remainingPct: 50, resetsAt: isoOffset(6 * DAY_MS), durationSeconds: WEEK_SEC },
            ],
            balances: [],
          },
        }),
      ],
      "gemini-4-neon": [
        makeCandidate({
          providerId: "antigravity",
          modelId: "gemini-4-neon",
          usage: {
            sourceId: "antigravity",
            displayName: "Antigravity",
            status: "available",
            windows: [
              { id: "gemini-weekly", label: "Gemini · Weekly", remainingPct: 80, resetsAt: isoOffset(4 * DAY_MS), durationSeconds: WEEK_SEC },
              { id: "gemini-5h", label: "Gemini · 5h", remainingPct: 95, resetsAt: isoOffset(3 * HOUR_MS), durationSeconds: 18000 },
            ],
            balances: [],
          },
        }),
      ],
    };

    const result = routeForCategory({
      settings,
      categoryName: "NN",
      categorySource: "adhoc",
      resolveCandidates: (spec) => candidates[spec] ?? [],
      nowMs: NOW,
    });

    assert.equal(result.status, "routed");
    assert.equal(result.selected?.providerId, "antigravity");
    assert.equal(result.selected?.modelId, "gemini-4-neon");
  });

  it("keeps highest-priority usable model when all main models are over-pace and overtake is OFF", () => {
    const settings = makeSettings({ allowLowerModelOvertake: false });
    const candidates: Record<string, ProviderModelCandidate[]> = {
      "gpt-6.3-astra": [
        makeCandidate({
          providerId: "codex",
          modelId: "gpt-6.3-astra",
          usage: {
            sourceId: "codex",
            displayName: "Codex",
            status: "available",
            windows: [
              { id: "weekly", label: "Weekly", remainingPct: 20, resetsAt: isoOffset(5 * DAY_MS), durationSeconds: WEEK_SEC },
            ],
            balances: [],
          },
        }),
      ],
      "gemini-4-neon": [
        makeCandidate({
          providerId: "antigravity",
          modelId: "gemini-4-neon",
          usage: {
            sourceId: "antigravity",
            displayName: "Antigravity",
            status: "available",
            windows: [
              { id: "gemini-weekly", label: "Gemini · Weekly", remainingPct: 45, resetsAt: isoOffset(5 * DAY_MS), durationSeconds: WEEK_SEC },
            ],
            balances: [],
          },
        }),
      ],
      // Non-weekly local model must NOT overtake usable weekly models
      "omlx/splash/Qwen4-35B-A3B-Uncensored-Q6_K": [
        makeCandidate({
          providerId: "opencode",
          modelId: "omlx/splash/Qwen4-35B-A3B-Uncensored-Q6_K",
          externalHealth: { ok: true, kind: "local_llm", detail: "reachable" },
        }),
      ],
      // Fallback model has headroom, must NOT overtake when overtake is OFF
      "claude-sonnet-5-5": [
        makeCandidate({
          providerId: "claude",
          modelId: "claude-sonnet-5-5",
          usage: {
            sourceId: "claude",
            displayName: "Claude",
            status: "available",
            windows: [
              { id: "weekly", label: "Weekly", remainingPct: 95, resetsAt: isoOffset(1 * DAY_MS), durationSeconds: WEEK_SEC },
            ],
            balances: [],
          },
        }),
      ],
    };

    const result = routeForCategory({
      settings,
      categoryName: "General",
      categorySource: "default",
      resolveCandidates: (spec) => candidates[spec] ?? [],
      nowMs: NOW,
    });

    assert.equal(result.status, "routed");
    assert.equal(result.selected?.providerId, "codex");
    assert.equal(result.selected?.modelId, "gpt-6.3-astra");
  });

  it("allows fallback/lower model overtake when allowLowerModelOvertake is ON", () => {
    const settings = makeSettings({ allowLowerModelOvertake: true });
    const candidates: Record<string, ProviderModelCandidate[]> = {
      "gpt-6.3-astra": [
        makeCandidate({
          providerId: "codex",
          modelId: "gpt-6.3-astra",
          usage: {
            sourceId: "codex",
            displayName: "Codex",
            status: "available",
            windows: [
              { id: "weekly", label: "Weekly", remainingPct: 20, resetsAt: isoOffset(5 * DAY_MS), durationSeconds: WEEK_SEC },
            ],
            balances: [],
          },
        }),
      ],
      "gemini-4-neon": [
        makeCandidate({
          providerId: "antigravity",
          modelId: "gemini-4-neon",
          usage: {
            sourceId: "antigravity",
            displayName: "Antigravity",
            status: "available",
            windows: [
              { id: "gemini-weekly", label: "Gemini · Weekly", remainingPct: 45, resetsAt: isoOffset(5 * DAY_MS), durationSeconds: WEEK_SEC },
            ],
            balances: [],
          },
        }),
      ],
      "claude-sonnet-5-5": [
        makeCandidate({
          providerId: "claude",
          modelId: "claude-sonnet-5-5",
          usage: {
            sourceId: "claude",
            displayName: "Claude",
            status: "available",
            windows: [
              { id: "weekly", label: "Weekly", remainingPct: 90, resetsAt: isoOffset(1 * DAY_MS), durationSeconds: WEEK_SEC },
            ],
            balances: [],
          },
        }),
      ],
    };

    const result = routeForCategory({
      settings,
      categoryName: "NN",
      categorySource: "adhoc",
      resolveCandidates: (spec) => candidates[spec] ?? [],
      nowMs: NOW,
    });

    assert.equal(result.status, "routed");
    assert.equal(result.selected?.providerId, "claude");
    assert.equal(result.selected?.modelId, "claude-sonnet-5-5");
  });

  it("selects account with highest remainingPct/hoursUntilReset among multiple accounts of same model", () => {
    const settings = makeSettings();
    // Account A: 60% remaining, resets in 12h -> urgency = 5.0 %/h
    // Account B: 90% remaining, resets in 120h -> urgency = 0.75 %/h
    const candidates: Record<string, ProviderModelCandidate[]> = {
      "claude-opus-5-5": [
        makeCandidate({
          providerId: "claude-b",
          baseProvider: "claude",
          modelId: "claude-opus-5-5",
          accountLabel: "b@example.com",
          usage: {
            sourceId: "claude",
            displayName: "Claude (b@example.com)",
            status: "available",
            windows: [
              { id: "weekly", label: "Weekly", remainingPct: 90, resetsAt: isoOffset(120 * HOUR_MS), durationSeconds: WEEK_SEC },
            ],
            balances: [],
          },
        }),
        makeCandidate({
          providerId: "claude-a",
          baseProvider: "claude",
          modelId: "claude-opus-5-5",
          accountLabel: "a@example.com",
          usage: {
            sourceId: "claude",
            displayName: "Claude (a@example.com)",
            status: "available",
            windows: [
              { id: "weekly", label: "Weekly", remainingPct: 60, resetsAt: isoOffset(12 * HOUR_MS), durationSeconds: WEEK_SEC },
            ],
            balances: [],
          },
        }),
      ],
    };

    const result = routeForCategory({
      settings,
      categoryName: "UI",
      categorySource: "adhoc",
      resolveCandidates: (spec) => candidates[spec] ?? [],
      nowMs: NOW,
    });

    assert.equal(result.status, "routed");
    assert.equal(result.selected?.providerId, "claude-a");
    assert.equal(result.selected?.accountLabel, "a@example.com");
  });

  it("excludes accounts with exhausted 5h or model-scoped weekly windows and uses fallback when main exhausted", () => {
    const settings = makeSettings();
    const candidates: Record<string, ProviderModelCandidate[]> = {
      "claude-fable-5-2": [
        makeCandidate({
          providerId: "claude",
          modelId: "claude-fable-5-2",
          usage: {
            sourceId: "claude",
            displayName: "Claude",
            status: "available",
            windows: [
              { id: "weekly", label: "Weekly", remainingPct: 70, resetsAt: isoOffset(2 * DAY_MS), durationSeconds: WEEK_SEC },
              { id: "weekly_model_fable", label: "Weekly · Fable", remainingPct: 0, resetsAt: isoOffset(2 * DAY_MS), durationSeconds: WEEK_SEC },
            ],
            balances: [],
          },
        }),
      ],
      "claude-opus-5-5": [
        makeCandidate({
          providerId: "claude",
          modelId: "claude-opus-5-5",
          usage: {
            sourceId: "claude",
            displayName: "Claude",
            status: "available",
            windows: [
              { id: "five_hour", label: "Session", remainingPct: 0, resetsAt: isoOffset(2 * HOUR_MS), durationSeconds: 18000 },
              { id: "weekly", label: "Weekly", remainingPct: 70, resetsAt: isoOffset(2 * DAY_MS), durationSeconds: WEEK_SEC },
            ],
            balances: [],
          },
        }),
      ],
      "gpt-6.2-sol": [
        makeCandidate({
          providerId: "codex",
          modelId: "gpt-6.2-sol",
          usage: {
            sourceId: "codex",
            displayName: "Codex",
            status: "available",
            windows: [
              { id: "weekly", label: "Weekly", remainingPct: 80, resetsAt: isoOffset(3 * DAY_MS), durationSeconds: WEEK_SEC },
            ],
            balances: [],
          },
        }),
      ],
    };

    const result = routeForCategory({
      settings,
      categoryName: "UI",
      categorySource: "adhoc",
      resolveCandidates: (spec) => candidates[spec] ?? [],
      nowMs: NOW,
    });

    assert.equal(result.status, "routed");
    assert.equal(result.selected?.providerId, "codex");
    assert.equal(result.selected?.modelId, "gpt-6.2-sol");
  });

  it("handles Redteam non-weekly chain and stops (blocked) without fallback when all candidates fail", () => {
    const settings = makeSettings();

    // Case 1: GLM unavailable, OpenRouter out of balance, local qwen4 reachable -> picks qwen4
    const partialCandidates: Record<string, ProviderModelCandidate[]> = {
      "zai-coding-plan/glm-5.4": [
        makeCandidate({
          providerId: "opencode",
          modelId: "zai-coding-plan/glm-5.4",
          available: false,
          unavailableReason: "provider unavailable",
        }),
      ],
      "openrouter/deepseek/deepseek-v4.1-flash-1214": [
        makeCandidate({
          providerId: "opencode",
          modelId: "openrouter/deepseek/deepseek-v4.1-flash-1214",
          externalHealth: { ok: false, kind: "openrouter", detail: "OpenRouter balance exhausted ($0.00)" },
        }),
      ],
      "omlx/splash/Qwen4-35B-A3B-Uncensored-Q6_K": [
        makeCandidate({
          providerId: "opencode",
          modelId: "omlx/splash/Qwen4-35B-A3B-Uncensored-Q6_K",
          externalHealth: { ok: true, kind: "local_llm", detail: "omlx reachable" },
        }),
      ],
    };

    const okResult = routeForCategory({
      settings,
      categoryName: "Redteam",
      categorySource: "adhoc",
      resolveCandidates: (spec) => partialCandidates[spec] ?? [],
      nowMs: NOW,
    });

    assert.equal(okResult.status, "routed");
    assert.equal(okResult.selected?.modelId, "omlx/splash/Qwen4-35B-A3B-Uncensored-Q6_K");

    // Case 2: All 4 Redteam models unavailable, even though fallback Claude/Codex are available -> BLOCKED
    const allDownCandidates: Record<string, ProviderModelCandidate[]> = {
      ...partialCandidates,
      "omlx/splash/Qwen4-35B-A3B-Uncensored-Q6_K": [
        makeCandidate({
          providerId: "opencode",
          modelId: "omlx/splash/Qwen4-35B-A3B-Uncensored-Q6_K",
          externalHealth: { ok: false, kind: "local_llm", detail: "omlx unreachable" },
        }),
      ],
      "omlx/muse/glimmer-1.5": [
        makeCandidate({
          providerId: "opencode",
          modelId: "omlx/muse/glimmer-1.5",
          externalHealth: { ok: false, kind: "local_llm", detail: "omlx unreachable" },
        }),
      ],
      "claude-sonnet-5-5": [
        makeCandidate({
          providerId: "claude",
          modelId: "claude-sonnet-5-5",
        }),
      ],
    };

    const blockedResult = routeForCategory({
      settings,
      categoryName: "Redteam",
      categorySource: "adhoc",
      resolveCandidates: (spec) => allDownCandidates[spec] ?? [],
      nowMs: NOW,
    });

    assert.equal(blockedResult.status, "blocked");
    assert.equal(blockedResult.selected, undefined);
    assert.match(blockedResult.reason, /no fallback configured/i);
  });

  it("scopes Antigravity gemini vs 3p windows separately", () => {
    const settings = makeSettings();
    const agUsage = {
      sourceId: "antigravity",
      displayName: "Antigravity",
      status: "available" as const,
      windows: [
        { id: "gemini-weekly", label: "Gemini · Weekly", remainingPct: 0, resetsAt: isoOffset(3 * DAY_MS), durationSeconds: WEEK_SEC },
        { id: "3p-weekly", label: "Claude and GPT · Weekly", remainingPct: 100, resetsAt: null, durationSeconds: WEEK_SEC },
      ],
      balances: [],
    };

    const candidates: Record<string, ProviderModelCandidate[]> = {
      "gemini-4-neon": [
        makeCandidate({
          providerId: "antigravity",
          modelId: "gemini-4-neon",
          usage: agUsage,
        }),
      ],
      "claude-opus-5-5": [
        makeCandidate({
          providerId: "antigravity",
          modelId: "claude-opus-5-5",
          usage: agUsage,
        }),
      ],
    };

    const result = routeForCategory({
      settings,
      categoryName: "General",
      categorySource: "default",
      resolveCandidates: (spec) => candidates[spec] ?? [],
      nowMs: NOW,
    });

    assert.equal(result.status, "routed");
    assert.equal(result.selected?.providerId, "antigravity");
    assert.equal(result.selected?.modelId, "claude-opus-5-5");
  });

  it("balances within main models without dropping to fallback when overtakeMode is 'main'", () => {
    const settings = makeSettings({ overtakeMode: "main" });
    const candidates: Record<string, ProviderModelCandidate[]> = {
      "gpt-6.3-astra": [
        makeCandidate({
          providerId: "codex",
          modelId: "gpt-6.3-astra",
          usage: {
            sourceId: "codex",
            displayName: "Codex",
            status: "available",
            windows: [
              { id: "weekly", label: "Weekly", remainingPct: 40, resetsAt: isoOffset(5 * DAY_MS), durationSeconds: WEEK_SEC },
            ],
            balances: [],
          },
        }),
      ],
      "gemini-4-neon": [
        makeCandidate({
          providerId: "antigravity",
          modelId: "gemini-4-neon",
          usage: {
            sourceId: "antigravity",
            displayName: "Antigravity",
            status: "available",
            windows: [
              { id: "gemini-weekly", label: "Gemini · Weekly", remainingPct: 60, resetsAt: isoOffset(5 * DAY_MS), durationSeconds: WEEK_SEC },
            ],
            balances: [],
          },
        }),
      ],
      // Fallback has plenty of headroom, but overtakeMode='main' must NOT drop to fallback!
      "claude-sonnet-5-5": [
        makeCandidate({
          providerId: "claude",
          modelId: "claude-sonnet-5-5",
          usage: {
            sourceId: "claude",
            displayName: "Claude",
            status: "available",
            windows: [
              { id: "weekly", label: "Weekly", remainingPct: 95, resetsAt: isoOffset(1 * DAY_MS), durationSeconds: WEEK_SEC },
            ],
            balances: [],
          },
        }),
      ],
    };

    const result = routeForCategory({
      settings,
      categoryName: "NN",
      categorySource: "adhoc",
      resolveCandidates: (spec) => candidates[spec] ?? [],
      nowMs: NOW,
    });

    assert.equal(result.status, "routed");
    assert.equal(result.selected?.providerId, "antigravity");
    assert.equal(result.selected?.modelId, "gemini-4-neon");
  });

  it("treats quota resetting within drainHours as drain-eligible instead of conserving it", () => {
    // 1st priority Astra has 8% left with 18h until reset (remainingWeekPct = 10.7% -> over-pace without drain).
    // With drainHours=24, Astra is drained instead of escaping to Neon.
    const candidates: Record<string, ProviderModelCandidate[]> = {
      "gpt-6.3-astra": [
        makeCandidate({
          providerId: "codex",
          modelId: "gpt-6.3-astra",
          usage: {
            sourceId: "codex",
            displayName: "Codex",
            status: "available",
            windows: [
              { id: "weekly", label: "Weekly", remainingPct: 8, resetsAt: isoOffset(18 * HOUR_MS), durationSeconds: WEEK_SEC },
            ],
            balances: [],
          },
        }),
      ],
      "gemini-4-neon": [
        makeCandidate({
          providerId: "antigravity",
          modelId: "gemini-4-neon",
          usage: {
            sourceId: "antigravity",
            displayName: "Antigravity",
            status: "available",
            windows: [
              { id: "gemini-weekly", label: "Gemini · Weekly", remainingPct: 80, resetsAt: isoOffset(4 * DAY_MS), durationSeconds: WEEK_SEC },
            ],
            balances: [],
          },
        }),
      ],
    };

    const withDrain = routeForCategory({
      settings: makeSettings({ drainHours: 24 }),
      categoryName: "NN",
      categorySource: "adhoc",
      resolveCandidates: (spec) => candidates[spec] ?? [],
      nowMs: NOW,
    });
    assert.equal(withDrain.status, "routed");
    assert.equal(withDrain.selected?.modelId, "gpt-6.3-astra");

    const withoutDrain = routeForCategory({
      settings: makeSettings({ drainHours: 0 }),
      categoryName: "NN",
      categorySource: "adhoc",
      resolveCandidates: (spec) => candidates[spec] ?? [],
      nowMs: NOW,
    });
    assert.equal(withoutDrain.status, "routed");
    assert.equal(withoutDrain.selected?.modelId, "gemini-4-neon");
  });

  it("weights imminent resets more strongly with deadlineWeightAlpha=1.5 vs 1.0", () => {
    // Account A: 10% left, resets in 1 day (24h). Account B: 90% left, resets in 7 days (168h).
    // Both have drain/headroom (A via drainHours=24, B via 90% vs 100% -> put B at 6d 90% so both have headroom).
    const candidates: Record<string, ProviderModelCandidate[]> = {
      "claude-opus-5-5": [
        makeCandidate({
          providerId: "claude-b",
          baseProvider: "claude",
          modelId: "claude-opus-5-5",
          accountLabel: "b@example.com",
          usage: {
            sourceId: "claude",
            displayName: "Claude (b@example.com)",
            status: "available",
            windows: [
              { id: "weekly", label: "Weekly", remainingPct: 90, resetsAt: isoOffset(6 * DAY_MS), durationSeconds: WEEK_SEC },
            ],
            balances: [],
          },
        }),
        makeCandidate({
          providerId: "claude-a",
          baseProvider: "claude",
          modelId: "claude-opus-5-5",
          accountLabel: "a@example.com",
          usage: {
            sourceId: "claude",
            displayName: "Claude (a@example.com)",
            status: "available",
            windows: [
              { id: "weekly", label: "Weekly", remainingPct: 10, resetsAt: isoOffset(1 * DAY_MS), durationSeconds: WEEK_SEC },
            ],
            balances: [],
          },
        }),
      ],
    };

    const withAlpha15 = routeForCategory({
      settings: makeSettings({ drainHours: 24, deadlineWeightAlpha: 1.5 }),
      categoryName: "UI",
      categorySource: "adhoc",
      resolveCandidates: (spec) => candidates[spec] ?? [],
      nowMs: NOW,
    });
    assert.equal(withAlpha15.status, "routed");
    assert.equal(withAlpha15.selected?.providerId, "claude-a");

    const withAlpha10 = routeForCategory({
      settings: makeSettings({ drainHours: 24, deadlineWeightAlpha: 1.0 }),
      categoryName: "UI",
      categorySource: "adhoc",
      resolveCandidates: (spec) => candidates[spec] ?? [],
      nowMs: NOW,
    });
    assert.equal(withAlpha10.status, "routed");
    assert.equal(withAlpha10.selected?.providerId, "claude-b");
  });
});
