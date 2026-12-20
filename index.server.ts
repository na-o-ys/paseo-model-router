import type { PluginServerContext } from "@getpaseo/plugin/server";
import { listModelsRpc, liveStateRpc, previewRouteRpc } from "./shared/contracts";
import { routingSettings } from "./shared/settings";
import { fetchLiveCatalog } from "./server/catalog";
import { ExternalHealthChecker } from "./server/health";
import {
  buildAgentRoutingSystemPrompt,
  computeRouteDecision,
  createAgentRoutingTools,
  handleAgentCreateBefore,
  handleAgentTurnAfter,
  resolveWorkspaceContext,
} from "./server/hooks";
import { routeForCategory } from "./server/router";
import { createOpenRouterUsageSource } from "./server/usage-source";
import { createZaiUsageSource, ZaiQuotaChecker } from "./server/zai-quota";

export default function contribute(server: PluginServerContext) {
  const settingsHandle = server.registerSettings(routingSettings);
  const healthChecker = new ExternalHealthChecker();
  const zaiQuotaChecker = new ZaiQuotaChecker();
  const agentTools = createAgentRoutingTools(settingsHandle, healthChecker, zaiQuotaChecker);
  server.registerUsageSource(createOpenRouterUsageSource(settingsHandle, healthChecker));
  server.registerUsageSource(createZaiUsageSource(zaiQuotaChecker));

  server.handle(previewRouteRpc, async (input, { paseo }) => {
    const settingsState = await settingsHandle.read();
    if (settingsState.status !== "ready") {
      return {
        status: "bypass" as const,
        reason: `Settings state: ${settingsState.status}`,
        evaluations: [],
      };
    }

    let workspaceId = input.workspaceId ?? null;
    let cwd = input.cwd ?? null;
    if (input.agentId && (!workspaceId || !cwd)) {
      try {
        const snap = await paseo.agents.ref(input.agentId).refresh();
        const raw = snap as unknown as { workspaceId?: string | null; cwd?: string | null } | null;
        if (!workspaceId && raw?.workspaceId) workspaceId = raw.workspaceId;
        if (!cwd && raw?.cwd) cwd = raw.cwd;
      } catch {
        // Best effort
      }
    }

    const workspace = await resolveWorkspaceContext(paseo, workspaceId, cwd);
    if (input.projectName && !workspace.projectName) {
      workspace.projectName = input.projectName;
    }

    const { decision } = await computeRouteDecision({
      paseo,
      settings: settingsState.values,
      healthChecker,
      zaiQuotaChecker,
      adhocCategory: input.category,
      workspace,
      refreshHealth: input.refreshHealth === true,
    });

    return {
      status: decision.status,
      ...(decision.category ? { category: decision.category } : {}),
      ...(decision.categorySource ? { categorySource: decision.categorySource } : {}),
      ...(decision.selected
        ? {
            selected: {
              providerId: decision.selected.providerId,
              baseProvider: decision.selected.baseProvider,
              providerLabel: decision.selected.providerLabel,
              modelId: decision.selected.modelId,
              modelName: decision.selected.modelName,
              ...(decision.selected.accountLabel
                ? { accountLabel: decision.selected.accountLabel }
                : {}),
              defaultModeId: decision.selected.defaultModeId ?? null,
            },
          }
        : {}),
      reason: decision.reason,
      evaluations: decision.evaluations,
    };
  });

  server.handle(listModelsRpc, async (_input, { paseo }) => {
    const { snapshot } = await fetchLiveCatalog({
      paseo,
      probeExternalHealth: false,
    });

    const enabledProviders = snapshot.providers.filter((p) => p.enabled);

    return {
      providers: enabledProviders.map((p) => ({
        providerId: p.providerId,
        baseProvider: p.baseProvider,
        label: p.label,
        status: p.status,
        modelCount: p.models.length,
        shownCount: p.models.filter((m) => m.isShown).length,
      })),
      models: enabledProviders.flatMap((p) =>
        p.models.map((m) => ({
          providerId: p.providerId,
          baseProvider: p.baseProvider,
          providerLabel: p.label,
          id: m.id,
          name: m.name,
          isShown: m.isShown === true,
        })),
      ),
    };
  });

  server.handle(liveStateRpc, async (input, { paseo }) => {
    const settingsState = await settingsHandle.read();
    const settings = settingsState.status === "ready" ? settingsState.values : null;

    const { snapshot, resolveCandidates } = await fetchLiveCatalog({
      paseo,
      healthChecker,
      zaiQuotaChecker,
      probeExternalHealth: settings?.probeExternalHealth ?? true,
      refreshHealth: input.refreshHealth === true,
      openRouterWeeklyLimit: settings?.openRouterWeeklyLimit,
    });

    const categoryPreviews = (settings?.categories ?? []).map((cat) => {
      const decision = routeForCategory({
        settings: settings!,
        categoryName: cat.name,
        categorySource: "adhoc",
        resolveCandidates,
      });
      return {
        category: cat.name,
        status: decision.status,
        ...(decision.selected
          ? {
              providerId: decision.selected.providerId,
              providerLabel: decision.selected.providerLabel,
              modelId: decision.selected.modelId,
              modelName: decision.selected.modelName,
              ...(decision.selected.accountLabel
                ? { accountLabel: decision.selected.accountLabel }
                : {}),
            }
          : {}),
        reason: decision.reason,
      };
    });

    return {
      fetchedAt: snapshot.fetchedAt,
      providers: snapshot.providers.map((p) => ({
        providerId: p.providerId,
        baseProvider: p.baseProvider,
        label: p.label,
        status: p.status,
        enabled: p.enabled,
        ...(p.accountLabel ? { accountLabel: p.accountLabel } : {}),
        ...(p.usage?.status ? { usageStatus: p.usage.status } : {}),
        planLabel: p.usage?.planLabel ?? null,
        windows: (p.usage?.windows ?? []).map((w) => ({
          id: w.id,
          label: w.label,
          remainingPct: w.remainingPct ?? null,
          resetsAt: w.resetsAt ?? null,
          ...(w.durationSeconds !== undefined ? { durationSeconds: w.durationSeconds } : {}),
        })),
        modelCount: p.models.length,
        sampleModels: p.models.slice(0, 24).map((m) => ({ id: m.id, name: m.name })),
      })),
      externalHealth: snapshot.externalHealth.map((h) => ({
        key: h.key,
        kind: h.kind,
        ok: h.ok,
        detail: h.detail,
      })),
      openRouterLive: snapshot.openRouterHealth
        ? {
            ok: snapshot.openRouterHealth.ok,
            detail: snapshot.openRouterHealth.detail,
            ...(snapshot.openRouterHealth.openRouter?.totalUsageUsd !== undefined
              ? { totalUsageUsd: snapshot.openRouterHealth.openRouter.totalUsageUsd }
              : {}),
            ...(snapshot.openRouterHealth.openRouter?.remainingCreditsUsd !== undefined
              ? { remainingCreditsUsd: snapshot.openRouterHealth.openRouter.remainingCreditsUsd }
              : {}),
            ...(snapshot.openRouterHealth.openRouter?.usageWeeklyUsd !== undefined
              ? { usageWeeklyUsd: snapshot.openRouterHealth.openRouter.usageWeeklyUsd }
              : {}),
            selfLimitActive: Boolean(snapshot.openRouterQuota?.active),
            ...(snapshot.openRouterQuota
              ? {
                  source: snapshot.openRouterQuota.source,
                  weeklyBudgetUsd: snapshot.openRouterQuota.weeklyBudgetUsd,
                  cycleDays: snapshot.openRouterQuota.cycleDays,
                  spentSinceAnchorUsd: snapshot.openRouterQuota.spentUsd,
                  remainingCycleUsd: snapshot.openRouterQuota.remainingCycleUsd,
                  remainingPct: snapshot.openRouterQuota.remainingPct,
                  resetsAt: snapshot.openRouterQuota.resetsAt,
                }
              : {}),
          }
        : null,
      categoryPreviews,
    };
  });

  server.addHook("agent.create.before", async ({ request }, { paseo }) => {
    const updated = await handleAgentCreateBefore({
      request: request as unknown as Parameters<typeof handleAgentCreateBefore>[0]["request"],
      paseo,
      settingsHandle,
      healthChecker,
      zaiQuotaChecker,
      notifications: server.notifications,
    });
    return updated as typeof request | undefined;
  });

  server.addHook("agent.open.before", async ({ request }) => {
    if (request.purpose !== "interactive" || request.background) {
      return undefined;
    }

    const settingsState = await settingsHandle.read();
    if (settingsState.status !== "ready") return undefined;
    const settings = settingsState.values;
    if (!settings.enabled || settings.categories.length === 0) {
      return undefined;
    }

    const promptNote = buildAgentRoutingSystemPrompt(settings);
    const shouldAttachTools = request.capabilities.tools;
    const shouldAppendPrompt = Boolean(promptNote && request.capabilities.appendSystemPrompt);

    if (!shouldAttachTools && !shouldAppendPrompt) {
      return undefined;
    }

    return {
      ...request,
      ...(shouldAttachTools ? { tools: [...request.tools, ...agentTools] } : {}),
      ...(shouldAppendPrompt && promptNote
        ? { appendSystemPrompt: [...(request.appendSystemPrompt ?? []), promptNote] }
        : {}),
    };
  });

  server.addHook("agent.turn.after", async ({ agent, outcome }, { paseo }) => {
    await handleAgentTurnAfter({
      agent,
      outcome,
      paseo,
      settingsHandle,
      healthChecker,
      zaiQuotaChecker,
    });
  });

  return () => {
    healthChecker.clearCache();
    zaiQuotaChecker.clearCache();
  };
}
