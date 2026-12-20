import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { AccountUsageSnapshot } from "../shared/types";
import {
  correlateUsageToProviders,
  extractAccountLabelFromDisplayName,
  matchModelCandidates,
  type RegisteredProviderInfo,
} from "../server/catalog";

describe("catalog correlation and model matching", () => {
  it("extracts account labels from Paseo usage display names", () => {
    assert.equal(
      extractAccountLabelFromDisplayName("Claude (user@example.com)"),
      "user@example.com",
    );
    assert.equal(extractAccountLabelFromDisplayName("Antigravity"), undefined);
  });

  it("correlates multiple accounts of the same provider by detected email without mixing quotas", () => {
    const providers: RegisteredProviderInfo[] = [
      {
        providerId: "claude",
        baseProvider: "claude",
        label: "Claude",
        enabled: true,
        status: "available",
        models: [{ id: "claude-opus-5-5", name: "Opus 5.5" }],
        modeIds: ["auto"],
      },
      {
        providerId: "claude-work",
        baseProvider: "claude",
        label: "Claude (Work)",
        enabled: true,
        status: "available",
        env: { CLAUDE_CONFIG_DIR: "/tmp/claude-work" },
        models: [{ id: "claude-opus-5-5", name: "Opus 5.5" }],
        modeIds: ["auto"],
      },
      {
        providerId: "claude-zai",
        baseProvider: "claude",
        label: "ZAI via Claude",
        enabled: true,
        status: "available",
        env: { ANTHROPIC_BASE_URL: "https://api.z.ai/api/anthropic" },
        models: [{ id: "glm-5.4", name: "GLM-5.4" }],
        modeIds: ["auto"],
      },
    ];

    const usageEntries: AccountUsageSnapshot[] = [
      {
        sourceId: "claude",
        displayName: "Claude (personal@example.com)",
        accountLabel: "personal@example.com",
        status: "available",
        windows: [{ id: "weekly", label: "Weekly", remainingPct: 40 }],
        balances: [],
      },
      {
        sourceId: "claude",
        displayName: "Claude (work@example.com)",
        accountLabel: "work@example.com",
        status: "available",
        windows: [{ id: "weekly", label: "Weekly", remainingPct: 85 }],
        balances: [],
      },
    ];

    const emails = new Map<string, string>([
      ["claude", "personal@example.com"],
      ["claude-work", "work@example.com"],
    ]);

    const correlated = correlateUsageToProviders(providers, usageEntries, emails);
    const personal = correlated.find((p) => p.providerId === "claude");
    const work = correlated.find((p) => p.providerId === "claude-work");
    const foreign = correlated.find((p) => p.providerId === "claude-zai");

    assert.equal(personal?.accountLabel, "personal@example.com");
    assert.equal(personal?.usage?.windows[0]?.remainingPct, 40);
    assert.equal(work?.accountLabel, "work@example.com");
    assert.equal(work?.usage?.windows[0]?.remainingPct, 85);
    assert.equal(foreign?.usage, undefined);
  });

  it("dynamically matches models by ID, display name, and provider family across all registered accounts", () => {
    const providers: RegisteredProviderInfo[] = [
      {
        providerId: "claude",
        baseProvider: "claude",
        label: "Claude",
        enabled: true,
        status: "available",
        models: [
          { id: "claude-fable-5-2", name: "Fable 5.2" },
          { id: "claude-opus-5-5", name: "Opus 5.5" },
        ],
        modeIds: [],
      },
      {
        providerId: "claude-work",
        baseProvider: "claude",
        label: "Claude Work",
        enabled: true,
        status: "available",
        models: [
          { id: "claude-fable-5-2", name: "Fable 5.2" },
          { id: "claude-opus-5-5", name: "Opus 5.5" },
        ],
        modeIds: [],
      },
      {
        providerId: "antigravity",
        baseProvider: "antigravity",
        label: "Antigravity",
        enabled: true,
        status: "available",
        models: [
          { id: "gemini-4-neon", name: "Gemini Neon" },
          { id: "claude-opus-5-5", name: "Claude Opus 5.5" },
        ],
        modeIds: [],
      },
      {
        providerId: "opencode",
        baseProvider: "opencode",
        label: "OpenCode",
        enabled: true,
        status: "available",
        models: [
          { id: "zai-coding-plan/glm-5.4", name: "GLM-5.4" },
          { id: "omlx/splash/Qwen4-35B-A3B-Uncensored-Q6_K", name: "splash/Qwen4-35B-A3B-Uncensored-Q6_K" },
        ],
        modeIds: [],
      },
    ];

    // Bare model ID matches all providers offering it (claude, claude-work, antigravity)
    const allOpus = matchModelCandidates("claude-opus-5-5", providers);
    assert.deepEqual(
      allOpus.map((c) => c.providerId),
      ["claude", "claude-work", "antigravity"],
    );

    // Provider-family qualifier matches claude + claude-work, excluding antigravity
    const claudeFamilyOpus = matchModelCandidates("claude/claude-opus-5-5", providers);
    assert.deepEqual(
      claudeFamilyOpus.map((c) => c.providerId),
      ["claude", "claude-work"],
    );

    // Display name match works
    const fableByName = matchModelCandidates("Fable 5.2", providers);
    assert.deepEqual(
      fableByName.map((c) => c.providerId),
      ["claude", "claude-work"],
    );

    // OpenCode sub-provider slash model ID works without colliding with Paseo provider IDs
    const glm = matchModelCandidates("zai-coding-plan/glm-5.4", providers);
    assert.equal(glm.length, 1);
    assert.equal(glm[0].providerId, "opencode");
    assert.equal(glm[0].modelId, "zai-coding-plan/glm-5.4");

    // Short substring fallback works ("qwen4")
    const qwen = matchModelCandidates("qwen4", providers);
    assert.equal(qwen.length, 1);
    assert.equal(qwen[0].modelId, "omlx/splash/Qwen4-35B-A3B-Uncensored-Q6_K");
  });
});
