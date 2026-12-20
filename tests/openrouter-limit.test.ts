import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { openRouterWeeklyLimitSchema, routingSettingsSchema } from "../shared/settings";
import type { ProviderModelCandidate } from "../shared/types";
import { ExternalHealthChecker } from "../server/health";
import {
  buildOpenRouterAccountUsage,
  computeOpenRouterWeeklyQuota,
} from "../server/openrouter-limit";
import { routeForCategory } from "../server/router";

const DAY_MS = 24 * 3_600_000;

describe("computeOpenRouterWeeklyQuota (anchor reverse-calculation)", () => {
  it("computes remaining budget, percentage, and reset date in week 0", () => {
    const anchorIso = "2026-12-20T00:00:00.000Z";
    const anchorMs = Date.parse(anchorIso);
    const config = openRouterWeeklyLimitSchema.parse({
      enabled: true,
      weeklyBudgetUsd: 20,
      cycleDays: 7,
      anchorDate: anchorIso,
      anchorTotalUsageUsd: 54,
    });

    // Day 3.5 (50% through week 0): spent $8 ($62 - $54) -> $12 remaining (60% >= 50% -> headroom)
    const midWeek = computeOpenRouterWeeklyQuota({
      config,
      live: { totalUsageUsd: 62, remainingCreditsUsd: 38 },
      nowMs: anchorMs + 3.5 * DAY_MS,
    });
    assert.ok(midWeek);
    assert.equal(midWeek.source, "anchor");
    assert.equal(midWeek.cycleIndex, 0);
    assert.equal(midWeek.spentUsd, 8);
    assert.equal(midWeek.remainingCycleUsd, 12);
    assert.equal(midWeek.remainingPct, 60);
    assert.equal(midWeek.resetsAt, "2026-12-27T00:00:00.000Z");

    // Exhausted in week 0: spent $21 ($75 - $54) -> $0 remaining (0%)
    const exhausted = computeOpenRouterWeeklyQuota({
      config,
      live: { totalUsageUsd: 75, remainingCreditsUsd: 25 },
      nowMs: anchorMs + 4 * DAY_MS,
    });
    assert.ok(exhausted);
    assert.equal(exhausted.remainingCycleUsd, 0);
    assert.equal(exhausted.remainingPct, 0);
  });

  it("reverse-calculates accurately across multiple weeks from a single anchor without state resets", () => {
    const anchorIso = "2026-12-01T00:00:00.000Z";
    const anchorMs = Date.parse(anchorIso);
    const config = openRouterWeeklyLimitSchema.parse({
      enabled: true,
      weeklyBudgetUsd: 20,
      cycleDays: 7,
      anchorDate: anchorIso,
      anchorTotalUsageUsd: 100,
    });

    // Week 2 (cycleIndex = 2, days 14..21): cumulative allowance through week 2 end = 3 * $20 = $60.
    // Suppose cumulative spend since anchor = $50 ($150 - $100) -> $10 left (50% of weekly budget).
    const week2 = computeOpenRouterWeeklyQuota({
      config,
      live: { totalUsageUsd: 150 },
      nowMs: anchorMs + 17.5 * DAY_MS, // exactly halfway through week 2
    });
    assert.ok(week2);
    assert.equal(week2.cycleIndex, 2);
    assert.equal(week2.allowedThroughCycleEndUsd, 60);
    assert.equal(week2.remainingCycleUsd, 10);
    assert.equal(week2.remainingPct, 50);
    assert.equal(week2.resetsAt, "2026-12-22T00:00:00.000Z");

    // If user saved budget in earlier weeks (only spent $10 total by week 2):
    // remainingCycleUsd = $50, remainingPct capped at 100%
    const saved = computeOpenRouterWeeklyQuota({
      config,
      live: { totalUsageUsd: 110 },
      nowMs: anchorMs + 16 * DAY_MS,
    });
    assert.ok(saved);
    assert.equal(saved.remainingCycleUsd, 50);
    assert.equal(saved.remainingPct, 100);
  });

  it("falls back to OpenRouter API usage_weekly when anchor is unset", () => {
    const config = openRouterWeeklyLimitSchema.parse({
      enabled: true,
      weeklyBudgetUsd: 20,
      cycleDays: 7,
      anchorDate: null,
      anchorTotalUsageUsd: null,
    });

    const res = computeOpenRouterWeeklyQuota({
      config,
      live: {
        usageWeeklyUsd: 5,
        serverWeeklyResetsAt: "2026-12-21T00:00:00.000Z",
      },
      nowMs: Date.parse("2026-12-20T10:00:00.000Z"),
    });
    assert.ok(res);
    assert.equal(res.source, "api_weekly");
    assert.equal(res.remainingCycleUsd, 15);
    assert.equal(res.remainingPct, 75);
    assert.equal(res.resetsAt, "2026-12-21T00:00:00.000Z");
  });

  it("integrates with routeForCategory to pace-route and exclude OpenRouter when self-managed weekly limit is exhausted", () => {
    const anchorIso = "2026-12-20T00:00:00.000Z";
    const anchorMs = Date.parse(anchorIso);
    const settings = routingSettingsSchema.parse({
      enabled: true,
      categories: [
        { name: "work", models: ["openrouter/model-a", "local/model-b"], useFallback: false },
      ],
      openRouterWeeklyLimit: {
        enabled: true,
        weeklyBudgetUsd: 20,
        cycleDays: 7,
        anchorDate: anchorIso,
        anchorTotalUsageUsd: 50,
      },
    });

    const exhaustedQuota = computeOpenRouterWeeklyQuota({
      config: settings.openRouterWeeklyLimit,
      live: { totalUsageUsd: 70.5, remainingCreditsUsd: 29.5 },
      nowMs: anchorMs + 2 * DAY_MS,
    })!;

    const candidates: Record<string, ProviderModelCandidate[]> = {
      "openrouter/model-a": [
        {
          providerId: "opencode",
          baseProvider: "opencode",
          providerLabel: "OpenCode",
          modelId: "openrouter/model-a",
          modelName: "Model A",
          available: true,
          usage: buildOpenRouterAccountUsage({
            quota: exhaustedQuota,
            live: { totalUsageUsd: 70.5, remainingCreditsUsd: 29.5 },
          }),
        },
      ],
      "local/model-b": [
        {
          providerId: "opencode",
          baseProvider: "opencode",
          providerLabel: "OpenCode",
          modelId: "local/model-b",
          modelName: "Model B",
          available: true,
        },
      ],
    };

    const decision = routeForCategory({
      settings,
      categoryName: "work",
      categorySource: "adhoc",
      resolveCandidates: (spec) => candidates[spec] ?? [],
      nowMs: anchorMs + 2 * DAY_MS,
    });

    // Even though OpenRouter account balance still has $29.50, self-managed weekly budget ($20) is exhausted -> skipped to local/model-b!
    assert.equal(decision.status, "routed");
    assert.equal(decision.selected?.modelId, "local/model-b");
  });
});

describe("ExternalHealthChecker OpenRouter /api/v1/key parsing", () => {
  it("reads cumulative usage, remaining balance, and weekly budget from /api/v1/key", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "paseo-mr-or-key-"));
    try {
      const cfgPath = path.join(dir, "opencode.json");
      await writeFile(
        cfgPath,
        JSON.stringify({
          provider: {
            openrouter: { options: { apiKey: "or-key-test" } },
          },
        }),
        "utf8",
      );

      const checker = new ExternalHealthChecker({
        opencodeConfigPath: cfgPath,
        fetchFn: (async (url: string | URL) => {
          if (String(url).includes("/api/v1/key")) {
            return new Response(
              JSON.stringify({
                data: {
                  usage: 54.08,
                  usage_weekly: 4.28,
                  limit: 100,
                  limit_remaining: 45.92,
                  budgets: [
                    {
                      reset_interval: "weekly",
                      limit_usd: 20,
                      remaining_usd: 15.72,
                      resets_at: "2026-12-21T00:00:00.000Z",
                    },
                  ],
                },
              }),
              { status: 200 },
            );
          }
          return new Response("not found", { status: 404 });
        }) as unknown as typeof fetch,
      });

      const res = await checker.getOpenRouterHealth(true);
      assert.equal(res.ok, true);
      assert.equal(res.openRouter?.totalUsageUsd, 54.08);
      assert.equal(res.openRouter?.remainingCreditsUsd, 45.92);
      assert.equal(res.openRouter?.usageWeeklyUsd, 4.28);
      assert.equal(res.openRouter?.serverWeeklyResetsAt, "2026-12-21T00:00:00.000Z");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
