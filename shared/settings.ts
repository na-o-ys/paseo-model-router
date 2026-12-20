import { defineSettings } from "@getpaseo/plugin";
import { z } from "zod";

export const FALLBACK_TOKEN = "fallback";
export const MANUAL_CATEGORY_VALUE = "manual";

export const categoryRuleSchema = z.object({
  name: z.string().min(1),
  description: z.string().default(""),
  models: z.array(z.string().min(1)).default([]),
  useFallback: z.boolean().default(false),
});

export const workspaceRuleSchema = z.object({
  id: z.string().min(1),
  matchType: z.enum(["workspaceId", "project", "cwdPrefix"]).default("project"),
  pattern: z.string().min(1),
  category: z.string().min(1),
  note: z.string().default(""),
});

export const openRouterWeeklyLimitSchema = z.object({
  enabled: z.boolean().default(false),
  weeklyBudgetUsd: z.number().positive().default(20),
  cycleDays: z.number().int().min(1).max(31).default(7),
  anchorDate: z.string().nullable().default(null),
  anchorTotalUsageUsd: z.number().min(0).nullable().default(null),
});

export const overtakeModeSchema = z.enum(["off", "main", "fallback"]);
export type OvertakeMode = z.infer<typeof overtakeModeSchema>;

export const routingSettingsSchema = z.object({
  enabled: z.boolean().default(true),
  defaultCategory: z.string().nullable().default(null),
  allowLowerModelOvertake: z.boolean().default(false),
  overtakeMode: overtakeModeSchema.optional(),
  paceBufferPct: z.number().min(0).max(50).default(0),
  minRemainingPct: z.number().min(0).max(50).default(0),
  drainHours: z.number().min(0).max(168).default(24),
  deadlineWeightAlpha: z.number().min(0).max(5).default(1.5),
  probeExternalHealth: z.boolean().default(true),
  openRouterWeeklyLimit: openRouterWeeklyLimitSchema.default(() => ({
    enabled: false,
    weeklyBudgetUsd: 20,
    cycleDays: 7,
    anchorDate: null,
    anchorTotalUsageUsd: null,
  })),
  categories: z.array(categoryRuleSchema).default([]),
  fallback: z.array(z.string().min(1)).default([]),
  workspaceRules: z.array(workspaceRuleSchema).default([]),
});

export function resolveOvertakeMode(settings: RoutingSettings): OvertakeMode {
  if (settings.overtakeMode) return settings.overtakeMode;
  return settings.allowLowerModelOvertake ? "fallback" : "off";
}

export type OpenRouterWeeklyLimitSettings = z.infer<typeof openRouterWeeklyLimitSchema>;
export type CategoryRule = z.infer<typeof categoryRuleSchema>;
export type WorkspaceRule = z.infer<typeof workspaceRuleSchema>;
export type RoutingSettings = z.infer<typeof routingSettingsSchema>;

export const routingSettings = defineSettings({
  id: "routing",
  scope: "host",
  version: 1,
  schema: routingSettingsSchema,
});
