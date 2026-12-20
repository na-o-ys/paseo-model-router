import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";

const candidateEvaluationSchema = z.object({
  requestedModel: z.string(),
  tier: z.enum(["main", "fallback"]),
  providerId: z.string().optional(),
  modelId: z.string().optional(),
  accountLabel: z.string().optional(),
  eligible: z.boolean(),
  hasWeeklyWindow: z.boolean(),
  remainingPct: z.number().optional(),
  remainingWeekPct: z.number().optional(),
  hoursUntilReset: z.number().optional(),
  hasPaceHeadroom: z.boolean().optional(),
  burnUrgency: z.number().optional(),
  paceMargin: z.number().optional(),
  reason: z.string(),
});

export const routePreviewOutputSchema = z.object({
  status: z.enum(["routed", "bypass", "blocked"]),
  category: z.string().optional(),
  categorySource: z.enum(["adhoc", "workspace", "default"]).optional(),
  selected: z
    .object({
      providerId: z.string(),
      baseProvider: z.string(),
      providerLabel: z.string(),
      modelId: z.string(),
      modelName: z.string(),
      accountLabel: z.string().optional(),
      defaultModeId: z.string().nullable().optional(),
    })
    .optional(),
  reason: z.string(),
  evaluations: z.array(candidateEvaluationSchema),
});

export const previewRouteRpc = defineRpc({
  name: "router.preview",
  input: z.object({
    category: z.string().optional(),
    agentId: z.string().nullable().optional(),
    workspaceId: z.string().nullable().optional(),
    cwd: z.string().nullable().optional(),
    projectName: z.string().nullable().optional(),
    refreshHealth: z.boolean().optional(),
  }),
  output: routePreviewOutputSchema,
});

export const listModelsRpc = defineRpc({
  name: "router.list_models",
  input: z.object({}),
  output: z.object({
    providers: z.array(
      z.object({
        providerId: z.string(),
        baseProvider: z.string(),
        label: z.string(),
        status: z.string(),
        modelCount: z.number(),
        shownCount: z.number(),
      }),
    ),
    models: z.array(
      z.object({
        providerId: z.string(),
        baseProvider: z.string(),
        providerLabel: z.string(),
        id: z.string(),
        name: z.string(),
        isShown: z.boolean(),
      }),
    ),
  }),
});

export const liveStateRpc = defineRpc({
  name: "router.live_state",
  input: z.object({
    refreshHealth: z.boolean().optional(),
  }),
  output: z.object({
    fetchedAt: z.string(),
    providers: z.array(
      z.object({
        providerId: z.string(),
        baseProvider: z.string(),
        label: z.string(),
        status: z.string(),
        enabled: z.boolean(),
        accountLabel: z.string().optional(),
        usageStatus: z.string().optional(),
        planLabel: z.string().nullable().optional(),
        windows: z.array(
          z.object({
            id: z.string(),
            label: z.string(),
            remainingPct: z.number().nullable().optional(),
            resetsAt: z.string().nullable().optional(),
            durationSeconds: z.number().optional(),
          }),
        ),
        modelCount: z.number(),
        sampleModels: z.array(
          z.object({
            id: z.string(),
            name: z.string(),
          }),
        ),
      }),
    ),
    externalHealth: z.array(
      z.object({
        key: z.string(),
        kind: z.enum(["openrouter", "local_llm", "none"]),
        ok: z.boolean(),
        detail: z.string(),
      }),
    ),
    openRouterLive: z
      .object({
        ok: z.boolean(),
        detail: z.string(),
        totalUsageUsd: z.number().optional(),
        remainingCreditsUsd: z.number().optional(),
        usageWeeklyUsd: z.number().optional(),
        selfLimitActive: z.boolean(),
        source: z.enum(["anchor", "api_weekly"]).optional(),
        weeklyBudgetUsd: z.number().optional(),
        cycleDays: z.number().optional(),
        spentSinceAnchorUsd: z.number().optional(),
        remainingCycleUsd: z.number().optional(),
        remainingPct: z.number().optional(),
        resetsAt: z.string().optional(),
      })
      .nullable()
      .optional(),
    categoryPreviews: z.array(
      z.object({
        category: z.string(),
        status: z.enum(["routed", "bypass", "blocked"]),
        providerId: z.string().optional(),
        providerLabel: z.string().optional(),
        modelId: z.string().optional(),
        modelName: z.string().optional(),
        accountLabel: z.string().optional(),
        reason: z.string(),
      }),
    ),
  }),
});
