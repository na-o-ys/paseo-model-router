import type { PluginSettings, UsageReport, UsageSourceRegistration } from "@getpaseo/plugin/server";
import { z } from "zod";
import type { routingSettingsSchema } from "../shared/settings";
import type { ExternalHealthChecker } from "./health";
import { computeOpenRouterWeeklyQuota } from "./openrouter-limit";

const openRouterUsageInputSchema = z.object({
  source: z.literal("opencode"),
});

export function createOpenRouterUsageSource(
  settingsHandle: PluginSettings<typeof routingSettingsSchema>,
  healthChecker: ExternalHealthChecker,
): UsageSourceRegistration {
  return {
    id: "openrouter",
    label: "OpenRouter",
    providers: ["opencode"],
    input: openRouterUsageInputSchema,
    async discover(scope) {
      if (scope.kind === "session") {
        if (scope.provider !== "opencode" || !scope.model?.startsWith("openrouter/")) {
          return [];
        }
      }

      const hasKey = await healthChecker.hasOpenRouterKey();
      if (!hasKey) return [];

      return [
        {
          key: "openrouter-default",
          label: "OpenRouter",
          harness: "OpenCode",
          provider: "opencode",
          input: { source: "opencode" },
        },
      ];
    },
    async fetch(): Promise<UsageReport> {
      const health = await healthChecker.getOpenRouterHealth(true);
      if (health.kind === "none") {
        return {
          status: "unavailable",
          problem: { kind: "no_quota", detail: health.detail },
        };
      }
      if (!health.openRouter) {
        return {
          status: "error",
          error: health.detail,
        };
      }

      const settingsState = await settingsHandle.read();
      const weeklyConfig =
        settingsState.status === "ready" ? settingsState.values.openRouterWeeklyLimit : undefined;

      const windows = [];
      const details = [];

      if (weeklyConfig?.enabled) {
        const quota = computeOpenRouterWeeklyQuota({
          config: weeklyConfig,
          live: health.openRouter,
        });
        if (quota) {
          windows.push({
            id: "weekly",
            label:
              quota.source === "anchor"
                ? `Weekly ($${quota.weeklyBudgetUsd.toFixed(0)}/${quota.cycleDays}d)`
                : `Weekly ($${quota.weeklyBudgetUsd.toFixed(0)}/wk)`,
            shortLabel: "wk",
            summary: true,
            usedPct: quota.usedPct,
            remainingPct: quota.remainingPct,
            resetsAt: quota.resetsAt,
            durationSeconds: quota.durationSeconds,
            tone: quota.window.tone,
          });
          details.push({
            id: "cycle_remaining",
            label: "Weekly remaining",
            value: `$${quota.remainingCycleUsd.toFixed(2)} / $${quota.weeklyBudgetUsd.toFixed(2)}`,
          });
        }
      } else if (
        typeof health.openRouter.serverWeeklyLimitUsd === "number" &&
        health.openRouter.serverWeeklyLimitUsd > 0 &&
        typeof health.openRouter.serverWeeklyRemainingUsd === "number"
      ) {
        const limit = health.openRouter.serverWeeklyLimitUsd;
        const remaining = Math.max(0, health.openRouter.serverWeeklyRemainingUsd);
        const remainingPct = Math.min(100, Math.max(0, (remaining / limit) * 100));
        windows.push({
          id: "weekly",
          label: "Weekly",
          shortLabel: "wk",
          summary: true,
          usedPct: 100 - remainingPct,
          remainingPct,
          resetsAt: health.openRouter.serverWeeklyResetsAt ?? null,
          durationSeconds: 7 * 24 * 3600,
          tone: remainingPct <= 10 ? ("danger" as const) : remainingPct <= 25 ? ("warning" as const) : ("ok" as const),
        });
      }

      if (typeof health.openRouter.totalUsageUsd === "number") {
        details.push({
          id: "total_usage",
          label: "Cumulative spend",
          value: `$${health.openRouter.totalUsageUsd.toFixed(2)}`,
        });
      }

      const balances =
        typeof health.openRouter.remainingCreditsUsd === "number"
          ? [
              {
                id: "balance",
                label: "Balance",
                shortLabel: "bal",
                remaining: Math.max(0, health.openRouter.remainingCreditsUsd),
                unit: "usd" as const,
                tone:
                  health.openRouter.remainingCreditsUsd <= 0
                    ? ("danger" as const)
                    : ("ok" as const),
              },
            ]
          : [];

      return {
        status: "available",
        planLabel: weeklyConfig?.enabled
          ? `Self $${weeklyConfig.weeklyBudgetUsd}/${weeklyConfig.cycleDays}d`
          : undefined,
        windows,
        balances,
        details,
      };
    },
  };
}
