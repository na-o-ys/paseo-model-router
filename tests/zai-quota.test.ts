import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { routingSettingsSchema } from "../shared/settings";
import type { ProviderModelCandidate } from "../shared/types";
import { routeForCategory } from "../server/router";
import {
  buildZaiAccountUsage,
  parseZaiQuotaResponse,
  ZaiQuotaChecker,
} from "../server/zai-quota";

describe("parseZaiQuotaResponse", () => {
  it("parses 5h and weekly CREDIT_LIMIT windows with exact remaining percentages and reset timestamps", () => {
    const resetMs = Date.parse("2026-12-25T09:05:04.983Z");
    const snap = parseZaiQuotaResponse({
      code: 200,
      msg: "Operation successful",
      success: true,
      data: {
        level: "pro",
        limits: [
          {
            type: "CREDIT_LIMIT",
            unit: 3,
            number: 5,
            usage: 12000,
            currentValue: 0,
            remaining: 12000,
            percentage: 0,
          },
          {
            type: "CREDIT_LIMIT",
            unit: 6,
            number: 1,
            usage: 60000,
            currentValue: 6485,
            remaining: 53514,
            percentage: 10,
            nextResetTime: resetMs,
          },
        ],
      },
    });

    assert.equal(snap.ok, true);
    assert.equal(snap.planLabel, "pro");
    assert.equal(snap.windows.length, 2);

    const fiveHour = snap.windows.find((w) => w.id === "five_hour");
    assert.ok(fiveHour);
    assert.equal(fiveHour.remainingPct, 100);
    assert.equal(fiveHour.durationSeconds, 18000);
    assert.equal(fiveHour.resetsAt, null);

    const weekly = snap.windows.find((w) => w.id === "weekly");
    assert.ok(weekly);
    assert.ok(Math.abs((weekly.remainingPct ?? 0) - (53514 / 60000) * 100) < 0.001);
    assert.equal(weekly.durationSeconds, 604800);
    assert.equal(weekly.resetsAt, "2026-12-25T09:05:04.983Z");
  });

  it("falls back to percentage when usage/remaining are omitted and reports API failures", () => {
    const fallbackSnap = parseZaiQuotaResponse({
      code: 200,
      data: {
        level: "lite",
        limits: [
          { type: "TOKENS_LIMIT", unit: 3, number: 5, percentage: 25 },
          { type: "TOKENS_LIMIT", unit: 6, number: 1, percentage: 10 },
        ],
      },
    });
    assert.equal(fallbackSnap.ok, true);
    assert.equal(fallbackSnap.windows.find((w) => w.id === "five_hour")?.remainingPct, 75);
    assert.equal(fallbackSnap.windows.find((w) => w.id === "weekly")?.remainingPct, 90);

    const errSnap = parseZaiQuotaResponse({
      code: 401,
      success: false,
      msg: "Unauthorized",
    });
    assert.equal(errSnap.ok, false);
  });
});

describe("Z.AI quota integration with routeForCategory", () => {
  it("excludes Z.AI model when 5h window is exhausted even if weekly has remaining quota", () => {
    const now = Date.parse("2026-12-20T10:00:00.000Z");
    const snap = parseZaiQuotaResponse({
      code: 200,
      success: true,
      data: {
        level: "pro",
        limits: [
          {
            type: "CREDIT_LIMIT",
            unit: 3,
            number: 5,
            usage: 12000,
            currentValue: 12000,
            remaining: 0,
            percentage: 100,
            nextResetTime: now + 2 * 3_600_000,
          },
          {
            type: "CREDIT_LIMIT",
            unit: 6,
            number: 1,
            usage: 60000,
            currentValue: 12000,
            remaining: 48000,
            percentage: 20,
            nextResetTime: now + 5 * 24 * 3_600_000,
          },
        ],
      },
    });

    const settings = routingSettingsSchema.parse({
      enabled: true,
      categories: [
        { name: "cat", models: ["zai-coding-plan/model-1", "local/model-2"], useFallback: false },
      ],
    });

    const candidates: Record<string, ProviderModelCandidate[]> = {
      "zai-coding-plan/model-1": [
        {
          providerId: "opencode",
          baseProvider: "opencode",
          providerLabel: "OpenCode",
          modelId: "zai-coding-plan/model-1",
          modelName: "ZAI Model",
          available: true,
          usage: buildZaiAccountUsage(snap),
        },
      ],
      "local/model-2": [
        {
          providerId: "opencode",
          baseProvider: "opencode",
          providerLabel: "OpenCode",
          modelId: "local/model-2",
          modelName: "Local Model",
          available: true,
        },
      ],
    };

    const decision = routeForCategory({
      settings,
      categoryName: "cat",
      categorySource: "adhoc",
      resolveCandidates: (spec) => candidates[spec] ?? [],
      nowMs: now,
    });

    assert.equal(decision.status, "routed");
    assert.equal(decision.selected?.modelId, "local/model-2");
  });

  it("fetches and caches quota via ZaiQuotaChecker using env key fallback", async () => {
    let calls = 0;
    const checker = new ZaiQuotaChecker({
      opencodeDbPath: "/nonexistent/opencode.db",
      opencodeAuthPath: "/nonexistent/auth.json",
      env: { ZAI_API_KEY: "test-zai-key" },
      fetchFn: (async () => {
        calls += 1;
        return new Response(
          JSON.stringify({
            code: 200,
            success: true,
            data: {
              level: "pro",
              limits: [
                { type: "CREDIT_LIMIT", unit: 3, number: 5, usage: 1000, remaining: 900, percentage: 10 },
                { type: "CREDIT_LIMIT", unit: 6, number: 1, usage: 5000, remaining: 4000, percentage: 20 },
              ],
            },
          }),
          { status: 200 },
        );
      }) as unknown as typeof fetch,
    });

    const first = await checker.getQuota();
    const second = await checker.getQuota();
    assert.equal(calls, 1);
    assert.equal(first?.ok, true);
    assert.equal(second?.windows.length, 2);
  });
});
