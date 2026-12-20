import type { OpenRouterWeeklyLimitSettings } from "../shared/settings";
import type { AccountUsageSnapshot, UsageWindowSnapshot } from "../shared/types";

const DAY_MS = 24 * 3_600_000;

export interface OpenRouterLiveUsageData {
  totalUsageUsd?: number;
  remainingCreditsUsd?: number;
  usageWeeklyUsd?: number;
  serverWeeklyResetsAt?: string | null;
  serverWeeklyLimitUsd?: number;
  serverWeeklyRemainingUsd?: number;
}

export interface OpenRouterWeeklyQuotaResult {
  active: boolean;
  source: "anchor" | "api_weekly";
  weeklyBudgetUsd: number;
  cycleDays: number;
  cycleIndex: number;
  spentUsd: number;
  allowedThroughCycleEndUsd: number;
  remainingCycleUsd: number;
  remainingPct: number;
  usedPct: number;
  resetsAt: string;
  durationSeconds: number;
  window: UsageWindowSnapshot;
}

export function nextMondayUtcIso(nowMs: number): string {
  const date = new Date(nowMs);
  const utcDay = date.getUTCDay(); // 0=Sun, 1=Mon, ...
  const daysUntilMonday = utcDay === 0 ? 1 : 8 - utcDay;
  const nextMonday = Date.UTC(
    date.getUTCFullYear(),
    date.getUTCMonth(),
    date.getUTCDate() + daysUntilMonday,
    0,
    0,
    0,
    0,
  );
  return new Date(nextMonday).toISOString();
}

function parseAnchorMs(anchorDate: string | null): number | null {
  if (!anchorDate) return null;
  const trimmed = anchorDate.trim();
  if (!trimmed) return null;
  // Support plain YYYY-MM-DD as local midnight or UTC? Standard Date.parse treats YYYY-MM-DD as UTC midnight.
  const parsed = Date.parse(trimmed);
  return Number.isFinite(parsed) ? parsed : null;
}

function toneForRemainingPct(remainingPct: number): "ok" | "warning" | "danger" {
  if (remainingPct <= 10) return "danger";
  if (remainingPct <= 25) return "warning";
  return "ok";
}

/**
 * Computes OpenRouter's self-managed weekly quota window from a single anchor point
 * `(anchorDate, anchorTotalUsageUsd)` and current cumulative usage `totalUsageUsd`,
 * or falls back to OpenRouter's API `usage_weekly` when no anchor is configured.
 *
 * Algebra for anchor reverse-calculation:
 *   cycleIndex = floor(max(0, now - anchorDate) / cycleMs)
 *   resetsAt = anchorDate + (cycleIndex + 1) * cycleMs
 *   allowedThroughCycleEnd = (cycleIndex + 1) * weeklyBudgetUsd
 *   spentSinceAnchor = max(0, totalUsageUsd - anchorTotalUsageUsd)
 *   remainingCycleUsd = max(0, allowedThroughCycleEnd - spentSinceAnchor)
 *   remainingPct = clamp((remainingCycleUsd / weeklyBudgetUsd) * 100, 0, 100)
 *
 * Notice that `remainingPct >= remainingWeekPct` holds if and only if
 * `spentSinceAnchor <= ((now - anchorDate) / cycleMs) * weeklyBudgetUsd` (on or under pace).
 */
export function computeOpenRouterWeeklyQuota(options: {
  config: OpenRouterWeeklyLimitSettings;
  live: OpenRouterLiveUsageData;
  nowMs?: number;
}): OpenRouterWeeklyQuotaResult | null {
  const { config, live } = options;
  if (!config.enabled) return null;

  const nowMs = options.nowMs ?? Date.now();
  const weeklyBudgetUsd = config.weeklyBudgetUsd;
  const cycleDays = config.cycleDays;
  const cycleMs = cycleDays * DAY_MS;
  const durationSeconds = cycleDays * 24 * 3600;

  if (!Number.isFinite(weeklyBudgetUsd) || weeklyBudgetUsd <= 0) {
    return null;
  }

  const anchorMs = parseAnchorMs(config.anchorDate);
  const hasAnchor =
    anchorMs !== null &&
    typeof config.anchorTotalUsageUsd === "number" &&
    Number.isFinite(config.anchorTotalUsageUsd) &&
    typeof live.totalUsageUsd === "number" &&
    Number.isFinite(live.totalUsageUsd);

  if (hasAnchor) {
    const elapsedMs = Math.max(0, nowMs - anchorMs);
    const cycleIndex = Math.floor(elapsedMs / cycleMs);
    const resetsAtMs = anchorMs + (cycleIndex + 1) * cycleMs;
    const resetsAt = new Date(resetsAtMs).toISOString();

    const allowedThroughCycleEndUsd = (cycleIndex + 1) * weeklyBudgetUsd;
    const spentSinceAnchor = Math.max(0, live.totalUsageUsd! - config.anchorTotalUsageUsd!);
    const remainingCycleUsd = Math.max(0, allowedThroughCycleEndUsd - spentSinceAnchor);
    const remainingPct = Math.min(100, Math.max(0, (remainingCycleUsd / weeklyBudgetUsd) * 100));
    const usedPct = Math.min(100, Math.max(0, 100 - remainingPct));

    // Effective spent in current cycle (capped at budget for display if carry-over makes remaining >= budget)
    const cycleDisplaySpent = Math.max(0, weeklyBudgetUsd - Math.min(remainingCycleUsd, weeklyBudgetUsd));

    const window: UsageWindowSnapshot = {
      id: "openrouter_self_weekly",
      label: `OpenRouter · Weekly ($${cycleDisplaySpent.toFixed(2)} / $${weeklyBudgetUsd.toFixed(2)})`,
      usedPct,
      remainingPct,
      resetsAt,
      durationSeconds,
      tone: toneForRemainingPct(remainingPct),
    };

    return {
      active: true,
      source: "anchor",
      weeklyBudgetUsd,
      cycleDays,
      cycleIndex,
      spentUsd: spentSinceAnchor,
      allowedThroughCycleEndUsd,
      remainingCycleUsd,
      remainingPct,
      usedPct,
      resetsAt,
      durationSeconds,
      window,
    };
  }

  // Fallback when enabled without anchor: use OpenRouter's API `usage_weekly` against `weeklyBudgetUsd`.
  if (typeof live.usageWeeklyUsd === "number" && Number.isFinite(live.usageWeeklyUsd)) {
    const spentUsd = Math.max(0, live.usageWeeklyUsd);
    const remainingCycleUsd = Math.max(0, weeklyBudgetUsd - spentUsd);
    const remainingPct = Math.min(100, Math.max(0, (remainingCycleUsd / weeklyBudgetUsd) * 100));
    const usedPct = Math.min(100, Math.max(0, 100 - remainingPct));
    const resetsAt = live.serverWeeklyResetsAt ?? nextMondayUtcIso(nowMs);
    const apiWeekSeconds = 7 * 24 * 3600;

    const window: UsageWindowSnapshot = {
      id: "openrouter_self_weekly",
      label: `OpenRouter · Weekly ($${spentUsd.toFixed(2)} / $${weeklyBudgetUsd.toFixed(2)})`,
      usedPct,
      remainingPct,
      resetsAt,
      durationSeconds: apiWeekSeconds,
      tone: toneForRemainingPct(remainingPct),
    };

    return {
      active: true,
      source: "api_weekly",
      weeklyBudgetUsd,
      cycleDays: 7,
      cycleIndex: 0,
      spentUsd,
      allowedThroughCycleEndUsd: weeklyBudgetUsd,
      remainingCycleUsd,
      remainingPct,
      usedPct,
      resetsAt,
      durationSeconds: apiWeekSeconds,
      window,
    };
  }

  return null;
}

export function buildOpenRouterAccountUsage(options: {
  quota: OpenRouterWeeklyQuotaResult;
  live: OpenRouterLiveUsageData;
}): AccountUsageSnapshot {
  const { quota, live } = options;
  return {
    sourceId: "openrouter",
    displayName: "OpenRouter",
    status: "available",
    planLabel: `$${quota.weeklyBudgetUsd.toFixed(2)}/${quota.cycleDays}d`,
    windows: [quota.window],
    balances:
      typeof live.remainingCreditsUsd === "number" && Number.isFinite(live.remainingCreditsUsd)
        ? [
            {
              id: "credits",
              label: "Balance",
              remaining: live.remainingCreditsUsd,
              unit: "usd",
            },
          ]
        : [],
  };
}
