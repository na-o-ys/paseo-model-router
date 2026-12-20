import type {
  PluginHandlerContext,
  PluginNotifications,
  PluginSettings,
} from "@getpaseo/plugin/server";
import { defineAgentTool } from "@getpaseo/plugin/server";

type PaseoApi = PluginHandlerContext["paseo"];
import { z } from "zod";
import type { RoutingSettings, routingSettingsSchema } from "../shared/settings";
import {
  ROUTER_METADATA_KEY,
  ROUTER_RESULT_METADATA_KEY,
  ROUTER_SUGGESTION_METADATA_KEY,
  type RouteDecision,
  type RouterDecisionMetadata,
  type RouterIntentMetadata,
  type RouterSwitchSuggestion,
} from "../shared/types";
import { fetchLiveCatalog } from "./catalog";
import type { ExternalHealthChecker } from "./health";
import { routeForCategory } from "./router";
import { resolveEffectiveCategory, type WorkspaceContextInfo } from "./workspace-rules";
import type { ZaiQuotaChecker } from "./zai-quota";

export async function resolveWorkspaceContext(
  paseo: PaseoApi,
  workspaceId: string | null | undefined,
  cwd?: string | null,
): Promise<WorkspaceContextInfo> {
  const info: WorkspaceContextInfo = {
    workspaceId: workspaceId ?? null,
    cwd: cwd ?? null,
  };

  if (!workspaceId) return info;

  try {
    const workspace = await paseo.workspaces.ref(workspaceId).refresh();
    if (workspace) {
      if (!info.cwd && workspace.workspaceDirectory) {
        info.cwd = workspace.workspaceDirectory;
      }
      if (!info.projectName && workspace.projectDisplayName) {
        info.projectName = workspace.projectDisplayName;
      }
    }
  } catch {
    // Workspace lookup is best-effort; cwd matching still works.
  }

  return info;
}

export async function computeRouteDecision(options: {
  paseo: PaseoApi;
  settings: RoutingSettings;
  healthChecker: ExternalHealthChecker;
  zaiQuotaChecker?: ZaiQuotaChecker;
  adhocCategory?: string | null;
  workspace?: WorkspaceContextInfo;
  refreshHealth?: boolean;
}): Promise<{ decision: RouteDecision; baseProviderById?: Map<string, string> }> {
  const {
    paseo,
    settings,
    healthChecker,
    zaiQuotaChecker,
    adhocCategory,
    workspace,
    refreshHealth,
  } = options;

  if (!settings.enabled || settings.categories.length === 0) {
    return {
      decision: {
        status: "bypass",
        reason: !settings.enabled
          ? "Model Router is disabled in settings."
          : "No routing categories configured in settings.",
        evaluations: [],
      },
    };
  }

  const resolved = resolveEffectiveCategory({
    settings,
    adhocCategory,
    workspace,
  });

  if (resolved.manualOverride) {
    return {
      decision: {
        status: "bypass",
        reason: `Routing bypassed by ${resolved.source ?? "manual"} manual override.`,
        evaluations: [],
      },
    };
  }

  if (!resolved.category || !resolved.source) {
    return {
      decision: {
        status: "bypass",
        reason: "No category specified and no workspace rule or default category configured.",
        evaluations: [],
      },
    };
  }

  const { snapshot, resolveCandidates } = await fetchLiveCatalog({
    paseo,
    cwd: workspace?.cwd ?? undefined,
    healthChecker,
    zaiQuotaChecker,
    probeExternalHealth: settings.probeExternalHealth,
    refreshHealth,
    openRouterWeeklyLimit: settings.openRouterWeeklyLimit,
  });

  const baseProviderById = new Map<string, string>();
  for (const p of snapshot.providers) {
    baseProviderById.set(p.providerId, p.baseProvider);
  }

  const decision = routeForCategory({
    settings,
    categoryName: resolved.category,
    categorySource: resolved.source,
    resolveCandidates,
  });

  return { decision, baseProviderById };
}

export function parseRouterIntent(
  metadata: Readonly<Record<string, unknown>> | undefined,
): RouterIntentMetadata | null {
  const raw = metadata?.[ROUTER_METADATA_KEY];
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const record = raw as Record<string, unknown>;
  const mode = record.mode;
  if (mode !== "auto" && mode !== "category" && mode !== "manual") {
    return null;
  }
  const category = typeof record.category === "string" ? record.category.trim() : undefined;
  return { mode, ...(category ? { category } : {}) };
}

export interface AgentCreateBeforeInput {
  config: {
    provider: string;
    model?: string;
    modeId?: string;
    thinkingOptionId?: string;
    providerOptions?: Record<string, unknown>;
    cwd?: string;
    [key: string]: unknown;
  };
  env?: Record<string, string>;
  metadata: Record<string, unknown>;
  workspaceId: string | null;
}

export async function handleAgentCreateBefore(options: {
  request: AgentCreateBeforeInput;
  paseo: PaseoApi;
  settingsHandle: PluginSettings<typeof routingSettingsSchema>;
  healthChecker: ExternalHealthChecker;
  zaiQuotaChecker?: ZaiQuotaChecker;
  notifications?: PluginNotifications;
}): Promise<AgentCreateBeforeInput | undefined> {
  const { request, paseo, settingsHandle, healthChecker, zaiQuotaChecker, notifications } = options;

  const settingsState = await settingsHandle.read();
  if (settingsState.status !== "ready") return undefined;
  const settings = settingsState.values;

  if (!settings.enabled || settings.categories.length === 0) {
    return undefined;
  }

  const intent = parseRouterIntent(request.metadata);

  // Explicit manual selection from composer or caller -> never intervene.
  if (intent?.mode === "manual") {
    return undefined;
  }

  // If no explicit routing intent metadata is present AND a model was directly specified,
  // respect direct model selection and do not intervene.
  const hasExplicitModel =
    typeof request.config.model === "string" && request.config.model.trim().length > 0;
  if (!intent && hasExplicitModel) {
    return undefined;
  }

  const workspace = await resolveWorkspaceContext(
    paseo,
    request.workspaceId,
    typeof request.config.cwd === "string" ? request.config.cwd : null,
  );

  const adhocCategory = intent?.mode === "category" ? intent.category : undefined;
  const { decision, baseProviderById } = await computeRouteDecision({
    paseo,
    settings,
    healthChecker,
    zaiQuotaChecker,
    adhocCategory,
    workspace,
  });

  if (decision.status === "bypass") {
    return undefined;
  }

  if (decision.status === "blocked") {
    if (notifications) {
      void notifications
        .send({
          title: `Model Router: ${decision.category ?? "blocked"}`,
          body: decision.reason,
          key: `model-router:blocked:${decision.category ?? "unknown"}`,
        })
        .catch(() => undefined);
    }
    throw new Error(`[Model Router] ${decision.reason}`);
  }

  const selected = decision.selected;
  if (!selected) return undefined;

  const currentProvider = request.config.provider;
  const currentBase = baseProviderById?.get(currentProvider) ?? currentProvider;
  const switchingBaseProvider = currentBase !== selected.baseProvider;

  const nextConfig: AgentCreateBeforeInput["config"] = {
    ...request.config,
    provider: selected.providerId,
    model: selected.modelId,
  };

  if (switchingBaseProvider) {
    // Clear provider-specific modeId/thinkingOptionId/providerOptions when incompatible across providers.
    if (
      nextConfig.modeId &&
      selected.modeIds &&
      selected.modeIds.length > 0 &&
      !selected.modeIds.includes(nextConfig.modeId)
    ) {
      delete nextConfig.modeId;
    }
    if (
      nextConfig.thinkingOptionId &&
      (!selected.thinkingOptionIds ||
        !selected.thinkingOptionIds.includes(nextConfig.thinkingOptionId))
    ) {
      delete nextConfig.thinkingOptionId;
    }
    if (nextConfig.providerOptions) {
      delete nextConfig.providerOptions;
    }
  } else if (
    nextConfig.thinkingOptionId &&
    selected.thinkingOptionIds &&
    selected.thinkingOptionIds.length > 0 &&
    !selected.thinkingOptionIds.includes(nextConfig.thinkingOptionId)
  ) {
    delete nextConfig.thinkingOptionId;
  }

  const decisionMetadata: RouterDecisionMetadata = {
    category: decision.category ?? "unknown",
    source: decision.categorySource ?? "default",
    selectedProvider: selected.providerId,
    selectedModel: selected.modelId,
    ...(selected.accountLabel ? { accountLabel: selected.accountLabel } : {}),
    ...(request.workspaceId ? { workspaceId: request.workspaceId } : {}),
    reason: decision.reason,
    decidedAt: new Date().toISOString(),
  };

  return {
    ...request,
    config: nextConfig,
    metadata: {
      ...request.metadata,
      [ROUTER_RESULT_METADATA_KEY]: decisionMetadata,
    },
  };
}

export function evaluateSwitchSuggestion(options: {
  decision: RouteDecision;
  currentProvider: string;
  currentModel: string | null | undefined;
  turnFailed?: boolean;
  failureMessage?: string;
  nowIso?: string;
}): RouterSwitchSuggestion | null {
  const { decision, currentProvider, currentModel, turnFailed = false, failureMessage } = options;
  const suggestedAt = options.nowIso ?? new Date().toISOString();

  if (decision.status === "bypass") {
    return null;
  }

  if (decision.status === "blocked") {
    return {
      kind: "blocked",
      category: decision.category ?? "unknown",
      currentProvider,
      currentModel: currentModel ?? null,
      sameProvider: false,
      urgent: true,
      reason: decision.reason,
      suggestedAt,
    };
  }

  const selected = decision.selected;
  if (!selected) return null;

  const sameProvider = selected.providerId.toLowerCase() === currentProvider.toLowerCase();
  const normalizedCurrentModel = (() => {
    const raw = currentModel?.trim();
    if (!raw) return null;
    const prefix = `${currentProvider.toLowerCase()}/`;
    return raw.toLowerCase().startsWith(prefix) ? raw.slice(prefix.length) : raw;
  })();
  const sameModel =
    Boolean(normalizedCurrentModel) &&
    selected.modelId.toLowerCase() === normalizedCurrentModel!.toLowerCase();

  // Already running on the optimal target (or same provider with unknown current model) -> no suggestion needed.
  if (sameProvider && (sameModel || !normalizedCurrentModel)) {
    return null;
  }

  // Find evaluation of the current (provider, model) in the candidate breakdown.
  const currentEval = decision.evaluations.find(
    (e) =>
      e.providerId?.toLowerCase() === currentProvider.toLowerCase() &&
      (!normalizedCurrentModel ||
        e.modelId?.toLowerCase() === normalizedCurrentModel.toLowerCase()),
  );

  const currentExhausted = Boolean(currentEval && !currentEval.eligible);
  const currentOverPace = Boolean(
    currentEval?.eligible && currentEval.hasWeeklyWindow && currentEval.hasPaceHeadroom === false,
  );
  const rateLimitFailure =
    turnFailed &&
    Boolean(
      failureMessage &&
        /(rate.?limit|quota|429|402|insufficient|exhausted|credit|limit.?exceeded|overloaded)/i.test(
          failureMessage,
        ),
    );

  // Suggest a switch when:
  // 1) Turn failed (especially rate-limit/quota failure) and another target is available
  // 2) Current model is now exhausted/ineligible
  // 3) Current model is over-pace and the router selected a better target
  if (!turnFailed && !currentExhausted && !currentOverPace) {
    return null;
  }

  const urgent = rateLimitFailure || turnFailed || currentExhausted;
  const reasonPrefix = rateLimitFailure
    ? "Rate limit/quota error on last turn"
    : turnFailed
      ? "Last turn failed"
      : currentExhausted
        ? `Current model unavailable (${currentEval?.reason ?? "exhausted"})`
        : `Current model over weekly pace (${currentEval?.reason ?? "over-pace"})`;

  return {
    kind: "switch",
    category: decision.category ?? "unknown",
    currentProvider,
    currentModel: currentModel ?? null,
    suggestedProvider: selected.providerId,
    suggestedModel: selected.modelId,
    suggestedModelName: selected.modelName,
    ...(selected.accountLabel ? { suggestedAccountLabel: selected.accountLabel } : {}),
    sameProvider,
    urgent,
    reason: `${reasonPrefix} → ${decision.reason}`,
    suggestedAt,
  };
}

export async function handleAgentTurnAfter(options: {
  agent: {
    id: string;
    workspaceId: string | null;
    provider: string;
    cwd: string;
    background: boolean;
    metadata: Readonly<Record<string, unknown>>;
  };
  outcome: { kind: "completed" } | { kind: "failed"; error: { message: string; code?: string } } | { kind: "canceled"; reason: string };
  paseo: PaseoApi;
  settingsHandle: PluginSettings<typeof routingSettingsSchema>;
  healthChecker: ExternalHealthChecker;
  zaiQuotaChecker?: ZaiQuotaChecker;
}): Promise<RouterSwitchSuggestion | null> {
  const { agent, outcome, paseo, settingsHandle, healthChecker, zaiQuotaChecker } = options;

  if (agent.background) return null;

  const settingsState = await settingsHandle.read();
  if (settingsState.status !== "ready") return null;
  const settings = settingsState.values;
  if (!settings.enabled || settings.categories.length === 0) return null;

  const intent = parseRouterIntent(agent.metadata);
  const existingSuggestion = agent.metadata[ROUTER_SUGGESTION_METADATA_KEY];

  if (intent?.mode === "manual") {
    if (existingSuggestion) {
      await paseo.agents
        .ref(agent.id)
        .setMetadata({ [ROUTER_SUGGESTION_METADATA_KEY]: null })
        .catch(() => undefined);
    }
    return null;
  }

  const existingDecisionRaw = agent.metadata[ROUTER_RESULT_METADATA_KEY];
  const existingDecisionCategory =
    existingDecisionRaw &&
    typeof existingDecisionRaw === "object" &&
    !Array.isArray(existingDecisionRaw) &&
    typeof (existingDecisionRaw as Record<string, unknown>).category === "string"
      ? ((existingDecisionRaw as Record<string, unknown>).category as string)
      : undefined;

  const adhocCategory =
    intent?.mode === "category" && intent.category
      ? intent.category
      : existingDecisionCategory;

  const workspace = await resolveWorkspaceContext(paseo, agent.workspaceId, agent.cwd);
  const { decision } = await computeRouteDecision({
    paseo,
    settings,
    healthChecker,
    zaiQuotaChecker,
    adhocCategory,
    workspace,
  });

  // Read current live model from Paseo agent snapshot.
  // PaseoAgentHandle.refresh() resolves to { agent: PaseoAgent, project } (PaseoAgentRefetchResult).
  let currentModel: string | null = null;
  try {
    const refreshed = await paseo.agents.ref(agent.id).refresh();
    const raw = refreshed as unknown as {
      agent?: { model?: string | null; config?: { model?: string | null } } | null;
      model?: string | null;
      config?: { model?: string | null };
    } | null;
    currentModel =
      raw?.agent?.model ?? raw?.agent?.config?.model ?? raw?.model ?? raw?.config?.model ?? null;
  } catch {
    // Fallback to recorded routed model below.
  }

  if (
    !currentModel &&
    existingDecisionRaw &&
    typeof existingDecisionRaw === "object" &&
    !Array.isArray(existingDecisionRaw)
  ) {
    const rec = existingDecisionRaw as Record<string, unknown>;
    const recProvider = typeof rec.selectedProvider === "string" ? rec.selectedProvider : null;
    const recModel = typeof rec.selectedModel === "string" ? rec.selectedModel : null;
    if (recModel && (!recProvider || recProvider.toLowerCase() === agent.provider.toLowerCase())) {
      currentModel = recModel;
    }
  }

  const suggestion = evaluateSwitchSuggestion({
    decision,
    currentProvider: agent.provider,
    currentModel,
    turnFailed: outcome.kind === "failed",
    failureMessage: outcome.kind === "failed" ? outcome.error.message : undefined,
  });

  if (suggestion) {
    await paseo.agents
      .ref(agent.id)
      .setMetadata({
        [ROUTER_SUGGESTION_METADATA_KEY]: suggestion as unknown as Record<string, string | number | boolean | null>,
      })
      .catch(() => undefined);
    return suggestion;
  }

  if (existingSuggestion) {
    await paseo.agents
      .ref(agent.id)
      .setMetadata({ [ROUTER_SUGGESTION_METADATA_KEY]: null })
      .catch(() => undefined);
  }
  return null;
}

export function buildAgentRoutingSystemPrompt(settings: RoutingSettings): string | null {
  if (!settings.enabled || settings.categories.length === 0) {
    return null;
  }

  const categoryList = settings.categories
    .map((c) => (c.description ? `${c.name} (${c.description})` : c.name))
    .join(", ");

  return [
    "Model Router plugin is active on this host.",
    `Configured task categories: ${categoryList}.`,
    "When delegating work with create_agent (unless the user explicitly named a specific model), call select_routed_model first with the fitting category (or omit category to apply workspace/default rules) and pass its returned providerModel to create_agent.",
    "If select_routed_model returns an error because a no-fallback category has no available models, stop and report the error to the user instead of choosing a different model.",
  ].join("\n");
}

export function createAgentRoutingTools(
  settingsHandle: PluginSettings<typeof routingSettingsSchema>,
  healthChecker: ExternalHealthChecker,
  zaiQuotaChecker?: ZaiQuotaChecker,
) {
  const selectRoutedModelTool = defineAgentTool({
    name: "select_routed_model",
    title: "Select routed model",
    description:
      "Selects the best provider/model/account for a task category based on priority order, weekly quota pace, multi-account reset times, workspace rules, and provider health. Pass the returned providerModel to create_agent.",
    input: z.object({
      category: z
        .string()
        .optional()
        .describe(
          "Task category name from plugin settings. Omit to resolve via workspace rules or global default.",
        ),
      workspaceId: z
        .string()
        .optional()
        .describe("Optional workspace ID for workspace-specific routing rules. Defaults to the caller agent's workspace."),
    }),
    async execute({ category, workspaceId }, { agent, paseo, notifications }) {
      const settingsState = await settingsHandle.read();
      if (settingsState.status !== "ready") {
        return {
          isError: true,
          text: `Model Router settings are unavailable (${settingsState.status}).`,
        };
      }

      const targetWorkspaceId = workspaceId ?? agent.workspaceId ?? null;
      const workspace = await resolveWorkspaceContext(paseo, targetWorkspaceId, agent.cwd);

      const { decision } = await computeRouteDecision({
        paseo,
        settings: settingsState.values,
        healthChecker,
        zaiQuotaChecker,
        adhocCategory: category,
        workspace,
      });

      if (decision.status === "blocked") {
        void notifications
          .send({
            title: `Model Router: ${decision.category ?? "blocked"}`,
            body: decision.reason,
            key: `model-router:tool-blocked:${decision.category ?? "unknown"}`,
          })
          .catch(() => undefined);
        return {
          isError: true,
          text: decision.reason,
          structuredContent: decision,
        };
      }

      if (decision.status === "bypass" || !decision.selected) {
        return {
          text: decision.reason,
          structuredContent: decision,
        };
      }

      const providerModel = `${decision.selected.providerId}/${decision.selected.modelId}`;
      const accountSuffix = decision.selected.accountLabel
        ? ` [${decision.selected.accountLabel}]`
        : "";
      return {
        text: `Selected ${providerModel}${accountSuffix} for category "${decision.category}" (${decision.categorySource}). ${decision.reason}`,
        structuredContent: {
          provider: decision.selected.providerId,
          model: decision.selected.modelId,
          providerModel,
          modelName: decision.selected.modelName,
          accountLabel: decision.selected.accountLabel ?? null,
          defaultModeId: decision.selected.defaultModeId ?? null,
          category: decision.category,
          categorySource: decision.categorySource,
          reason: decision.reason,
          evaluations: decision.evaluations,
        },
      };
    },
  });

  const listRoutingStatusTool = defineAgentTool({
    name: "list_routing_status",
    title: "List model routing status",
    description:
      "Lists configured task categories, workspace overrides, and current provider/account quota and health status.",
    input: z.object({
      workspaceId: z.string().optional(),
    }),
    async execute({ workspaceId }, { agent, paseo }) {
      const settingsState = await settingsHandle.read();
      if (settingsState.status !== "ready") {
        return {
          isError: true,
          text: `Model Router settings are unavailable (${settingsState.status}).`,
        };
      }
      const settings = settingsState.values;
      const workspace = await resolveWorkspaceContext(
        paseo,
        workspaceId ?? agent.workspaceId ?? null,
        agent.cwd,
      );
      const effective = resolveEffectiveCategory({ settings, workspace });
      const { snapshot, resolveCandidates } = await fetchLiveCatalog({
        paseo,
        cwd: workspace.cwd ?? undefined,
        healthChecker,
        zaiQuotaChecker,
        probeExternalHealth: settings.probeExternalHealth,
        openRouterWeeklyLimit: settings.openRouterWeeklyLimit,
      });

      const previews = settings.categories.map((cat) => {
        const res = routeForCategory({
          settings,
          categoryName: cat.name,
          categorySource: "adhoc",
          resolveCandidates,
        });
        return {
          category: cat.name,
          description: cat.description,
          models: cat.models,
          useFallback: cat.useFallback,
          status: res.status,
          selected: res.selected
            ? `${res.selected.providerId}/${res.selected.modelId}`
            : null,
          accountLabel: res.selected?.accountLabel ?? null,
          reason: res.reason,
        };
      });

      return {
        text: JSON.stringify(
          {
            enabled: settings.enabled,
            effectiveCategory: effective.category,
            effectiveSource: effective.source,
            allowLowerModelOvertake: settings.allowLowerModelOvertake,
            categories: previews,
            externalHealth: snapshot.externalHealth.map((h) => ({
              key: h.key,
              ok: h.ok,
              detail: h.detail,
            })),
          },
          null,
          2,
        ),
        structuredContent: {
          enabled: settings.enabled,
          defaultCategory: settings.defaultCategory,
          effectiveCategory: effective.category,
          effectiveSource: effective.source,
          allowLowerModelOvertake: settings.allowLowerModelOvertake,
          fallback: settings.fallback,
          workspaceRules: settings.workspaceRules,
          categories: previews,
          externalHealth: snapshot.externalHealth,
        },
      };
    },
  });

  return [selectRoutedModelTool, listRoutingStatusTool];
}
