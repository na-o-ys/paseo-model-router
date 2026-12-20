import {
  type PluginComposerPillItemProps,
  type PluginComposerPillPopoverProps,
  type PluginIconProps,
  useAgent,
  useComposer,
  useComposers,
  useRpc,
  useSettings,
} from "@getpaseo/plugin/client";
import {
  ComposerPill,
  copyText,
  Icon,
  ScrollView,
  Select,
  useToast,
} from "@getpaseo/plugin/client/ui";
import { useQuery } from "@tanstack/react-query";
import { useEffect, useMemo, useRef, useState } from "react";
import { Pressable, Text, View } from "react-native";
import { liveStateRpc, previewRouteRpc } from "../shared/contracts";
import { routingSettings } from "../shared/settings";
import {
  ROUTER_METADATA_KEY,
  ROUTER_RESULT_METADATA_KEY,
  ROUTER_SUGGESTION_METADATA_KEY,
  type RouterDecisionMetadata,
  type RouterIntentMetadata,
  type RouterSwitchSuggestion,
} from "../shared/types";

function parseIntent(raw: unknown): RouterIntentMetadata | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  if (obj.mode !== "auto" && obj.mode !== "category" && obj.mode !== "manual") {
    return null;
  }
  const category = typeof obj.category === "string" ? obj.category : undefined;
  return { mode: obj.mode, ...(category ? { category } : {}) };
}

function parseDecision(raw: unknown): RouterDecisionMetadata | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  if (
    typeof obj.category !== "string" ||
    typeof obj.selectedProvider !== "string" ||
    typeof obj.selectedModel !== "string" ||
    typeof obj.reason !== "string"
  ) {
    return null;
  }
  return {
    category: obj.category,
    source:
      obj.source === "adhoc" || obj.source === "workspace" || obj.source === "default"
        ? obj.source
        : "default",
    selectedProvider: obj.selectedProvider,
    selectedModel: obj.selectedModel,
    ...(typeof obj.accountLabel === "string" ? { accountLabel: obj.accountLabel } : {}),
    ...(typeof obj.workspaceId === "string" ? { workspaceId: obj.workspaceId } : {}),
    reason: obj.reason,
    decidedAt: typeof obj.decidedAt === "string" ? obj.decidedAt : "",
  };
}

function parseSuggestion(raw: unknown): RouterSwitchSuggestion | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  if (
    (obj.kind !== "switch" && obj.kind !== "blocked") ||
    typeof obj.category !== "string" ||
    typeof obj.currentProvider !== "string" ||
    typeof obj.reason !== "string"
  ) {
    return null;
  }
  return {
    kind: obj.kind,
    category: obj.category,
    currentProvider: obj.currentProvider,
    currentModel: typeof obj.currentModel === "string" ? obj.currentModel : null,
    ...(typeof obj.suggestedProvider === "string"
      ? { suggestedProvider: obj.suggestedProvider }
      : {}),
    ...(typeof obj.suggestedModel === "string" ? { suggestedModel: obj.suggestedModel } : {}),
    ...(typeof obj.suggestedModelName === "string"
      ? { suggestedModelName: obj.suggestedModelName }
      : {}),
    ...(typeof obj.suggestedAccountLabel === "string"
      ? { suggestedAccountLabel: obj.suggestedAccountLabel }
      : {}),
    sameProvider: obj.sameProvider === true,
    urgent: obj.urgent === true,
    reason: obj.reason,
    suggestedAt: typeof obj.suggestedAt === "string" ? obj.suggestedAt : "",
  };
}

export function ComposerRouteControl() {
  const composer = useComposer();
  const settings = useSettings(routingSettings);
  const previewRoute = useRpc(previewRouteRpc);
  const fetchLiveState = useRpc(liveStateRpc);
  const toast = useToast();

  const baselineRef = useRef<{ provider: string | null; model: string | null } | null>(null);
  const intent = parseIntent(composer.agent.metadata[ROUTER_METADATA_KEY]);
  const decisionMeta = parseDecision(composer.agent.metadata[ROUTER_RESULT_METADATA_KEY]);

  const isDraftContext = composer.context === "draft" || composer.context === "new-workspace";
  const isAgentContext = composer.context === "agent";
  const readyValues = settings.status === "ready" ? settings.values : null;
  const isRouterEnabled = Boolean(
    readyValues && readyValues.enabled && readyValues.categories.length > 0,
  );

  const livePreviewsQuery = useQuery({
    queryKey: ["model-router", "composer-previews"],
    queryFn: () => fetchLiveState({ refreshHealth: false }),
    enabled: isRouterEnabled && (isDraftContext || isAgentContext),
    staleTime: 30_000,
    refetchInterval: 60_000,
  });

  const previewByCategory = useMemo(() => {
    const map = new Map<
      string,
      {
        status: "routed" | "bypass" | "blocked";
        shortTarget: string;
        fullTarget: string;
      }
    >();
    for (const entry of livePreviewsQuery.data?.categoryPreviews ?? []) {
      if (entry.status === "routed" && entry.modelId) {
        const providerText = entry.providerLabel || entry.providerId || "";
        const modelText = entry.modelName || entry.modelId;
        const acct = entry.accountLabel ? ` · ${entry.accountLabel}` : "";
        const meta = providerText ? ` (${providerText}${acct})` : acct ? ` (${acct.slice(3)})` : "";
        map.set(entry.category.toLowerCase(), {
          status: entry.status,
          shortTarget: modelText,
          fullTarget: `${modelText}${meta}`,
        });
      } else if (entry.status === "blocked") {
        map.set(entry.category.toLowerCase(), {
          status: "blocked",
          shortTarget: "利用不可",
          fullTarget: "利用不可（全候補停止）",
        });
      }
    }
    return map;
  }, [livePreviewsQuery.data]);

  // Draft / new-workspace: initialize auto mode and detect manual picker edits.
  // Running agent: do not mutate metadata on mount, only clear stale suggestion if user already switched to it.
  useEffect(() => {
    if (!isRouterEnabled) return;

    const currentProvider = composer.agent.provider;
    const currentModel = composer.agent.model;

    if (isDraftContext) {
      if (!baselineRef.current) {
        baselineRef.current = { provider: currentProvider, model: currentModel };
        if (!intent) {
          void composer
            .setMetadata({ [ROUTER_METADATA_KEY]: { mode: "auto" } })
            .catch(() => undefined);
        }
        return;
      }

      const changed =
        baselineRef.current.provider !== currentProvider ||
        baselineRef.current.model !== currentModel;
      if (changed) {
        baselineRef.current = { provider: currentProvider, model: currentModel };
        if (intent?.mode !== "manual") {
          void composer
            .setMetadata({ [ROUTER_METADATA_KEY]: { mode: "manual" } })
            .catch(() => undefined);
        }
      }
      return;
    }

    if (isAgentContext) {
      const suggestion = parseSuggestion(composer.agent.metadata[ROUTER_SUGGESTION_METADATA_KEY]);
      if (
        suggestion?.kind === "switch" &&
        suggestion.suggestedProvider &&
        suggestion.suggestedModel &&
        currentProvider?.toLowerCase() === suggestion.suggestedProvider.toLowerCase() &&
        currentModel?.toLowerCase() === suggestion.suggestedModel.toLowerCase()
      ) {
        void composer
          .setMetadata({ [ROUTER_SUGGESTION_METADATA_KEY]: null })
          .catch(() => undefined);
      }
    }
  }, [
    composer,
    composer.agent.metadata,
    composer.agent.model,
    composer.agent.provider,
    intent,
    isAgentContext,
    isDraftContext,
    isRouterEnabled,
  ]);

  const options = useMemo(() => {
    if (!readyValues) return [];
    const defaultCat = readyValues.defaultCategory;
    const defaultPreview = defaultCat ? previewByCategory.get(defaultCat.toLowerCase()) : undefined;
    const defaultLabel = defaultCat
      ? defaultPreview
        ? `${defaultPreview.fullTarget} · 既定 ${defaultCat}`
        : `WSルール / 既定 ${defaultCat}`
      : "WSルールのみ（既定なし）";
    return [
      {
        value: "auto",
        label: "Auto",
        description: defaultLabel,
      },
      ...readyValues.categories.map((cat) => {
        const preview = previewByCategory.get(cat.name.toLowerCase());
        const baseDesc =
          cat.description ||
          (cat.useFallback
            ? `${cat.models.join(" / ")} / fallback`
            : `${cat.models.join(" / ")} (fallbackなし)`);
        return {
          value: `category:${cat.name}`,
          label: cat.name,
          description: preview ? `${preview.fullTarget} · ${baseDesc}` : baseDesc,
        };
      }),
      {
        value: "manual",
        label: "Manual",
        description: isAgentContext
          ? "自動切替提案をオフにする"
          : "振り分けに介入せず直接指定モデルを使う",
      },
    ];
  }, [isAgentContext, previewByCategory, readyValues]);

  if ((!isDraftContext && !isAgentContext) || !isRouterEnabled) {
    return null;
  }

  const currentValue =
    intent?.mode === "manual"
      ? "manual"
      : intent?.mode === "category" && intent.category
        ? `category:${intent.category}`
        : decisionMeta?.category && isAgentContext && !intent
          ? `category:${decisionMeta.category}`
          : "auto";

  const activeCategoryForTitle =
    intent?.mode === "category" && intent.category
      ? intent.category
      : intent?.mode === "manual"
        ? null
        : isAgentContext && decisionMeta?.category
          ? decisionMeta.category
          : readyValues?.defaultCategory ?? null;

  const activePreview = activeCategoryForTitle
    ? previewByCategory.get(activeCategoryForTitle.toLowerCase())
    : undefined;

  const title =
    intent?.mode === "manual"
      ? "Manual"
      : intent?.mode === "category" && intent.category
        ? isDraftContext && activePreview
          ? `${intent.category} · ${activePreview.shortTarget}`
          : intent.category
        : decisionMeta?.category && isAgentContext
          ? decisionMeta.category
          : isDraftContext && activePreview
            ? `Auto · ${activePreview.shortTarget}`
            : "Auto";

  return (
    <Select
      title={title}
      icon="Shuffle"
      value={currentValue}
      options={options}
      onValueChange={async ({ value }) => {
        baselineRef.current = {
          provider: composer.agent.provider,
          model: composer.agent.model,
        };

        if (value === "manual") {
          await composer.setMetadata({
            [ROUTER_METADATA_KEY]: { mode: "manual" },
            ...(isAgentContext ? { [ROUTER_SUGGESTION_METADATA_KEY]: null } : {}),
          });
          return;
        }

        const nextIntent: RouterIntentMetadata = value.startsWith("category:")
          ? { mode: "category", category: value.slice("category:".length) }
          : { mode: "auto" };

        if (isDraftContext) {
          await composer.setMetadata({
            [ROUTER_METADATA_KEY]:
              nextIntent.mode === "category" && nextIntent.category
                ? { mode: "category", category: nextIntent.category }
                : { mode: "auto" },
          });
          return;
        }

        // Running agent: evaluate route right now and apply immediately if same provider,
        // or set a quiet red-dot switch suggestion if a different provider is optimal.
        const decision = await previewRoute({
          ...(nextIntent.mode === "category" && nextIntent.category
            ? { category: nextIntent.category }
            : {}),
          ...(decisionMeta?.workspaceId ? { workspaceId: decisionMeta.workspaceId } : {}),
          refreshHealth: true,
        });

        const intentPayload: Record<string, string> =
          nextIntent.mode === "category" && nextIntent.category
            ? { mode: "category", category: nextIntent.category }
            : { mode: "auto" };

        if (decision.status === "blocked") {
          await composer.setMetadata({
            [ROUTER_METADATA_KEY]: intentPayload,
            [ROUTER_SUGGESTION_METADATA_KEY]: {
              kind: "blocked",
              category: decision.category ?? nextIntent.category ?? "unknown",
              currentProvider: composer.agent.provider ?? "unknown",
              currentModel: composer.agent.model ?? null,
              sameProvider: false,
              urgent: true,
              reason: decision.reason,
              suggestedAt: new Date().toISOString(),
            },
          });
          toast.error(decision.reason);
          return;
        }

        if (decision.status !== "routed" || !decision.selected) {
          await composer.setMetadata({
            [ROUTER_METADATA_KEY]: intentPayload,
            [ROUTER_SUGGESTION_METADATA_KEY]: null,
          });
          toast.show(decision.reason, { variant: "info" });
          return;
        }

        const target = decision.selected;
        const currentProvider = composer.agent.provider ?? "";
        const currentModel = composer.agent.model ?? "";
        const sameProvider =
          currentProvider.toLowerCase() === target.providerId.toLowerCase();

        if (sameProvider) {
          if (currentModel.toLowerCase() !== target.modelId.toLowerCase()) {
            await composer.setModel(target.modelId);
          }
          await composer.setMetadata({
            [ROUTER_METADATA_KEY]: intentPayload,
            [ROUTER_RESULT_METADATA_KEY]: {
              category: decision.category ?? nextIntent.category ?? "auto",
              source: decision.categorySource ?? "adhoc",
              selectedProvider: target.providerId,
              selectedModel: target.modelId,
              ...(target.accountLabel ? { accountLabel: target.accountLabel } : {}),
              ...(decisionMeta?.workspaceId ? { workspaceId: decisionMeta.workspaceId } : {}),
              reason: decision.reason,
              decidedAt: new Date().toISOString(),
            },
            [ROUTER_SUGGESTION_METADATA_KEY]: null,
          });
          toast.show(
            currentModel.toLowerCase() === target.modelId.toLowerCase()
              ? `Already using ${target.modelName}`
              : `Switched to ${target.modelName}`,
            { variant: "success" },
          );
          return;
        }

        // Different provider: cannot call setProvider on a running agent; surface suggestion via red dot.
        await composer.setMetadata({
          [ROUTER_METADATA_KEY]: intentPayload,
          [ROUTER_SUGGESTION_METADATA_KEY]: {
            kind: "switch",
            category: decision.category ?? nextIntent.category ?? "auto",
            currentProvider,
            currentModel: currentModel || null,
            suggestedProvider: target.providerId,
            suggestedModel: target.modelId,
            suggestedModelName: target.modelName,
            ...(target.accountLabel ? { suggestedAccountLabel: target.accountLabel } : {}),
            sameProvider: false,
            urgent: false,
            reason: decision.reason,
            suggestedAt: new Date().toISOString(),
          },
        });
        toast.show(
          `Recommended: ${target.providerId}/${target.modelId} (switch provider in model picker)`,
          { variant: "info" },
        );
      }}
    />
  );
}

function PillActionButton({
  label,
  onPress,
  disabled,
  theme,
  variant = "neutral",
}: {
  label: string;
  onPress: () => void;
  disabled?: boolean;
  theme: PluginComposerPillPopoverProps["theme"];
  variant?: "neutral" | "primary";
}) {
  return (
    <Pressable
      accessibilityRole="button"
      disabled={disabled}
      onPress={onPress}
      style={{
        paddingHorizontal: 10,
        paddingVertical: 6,
        borderRadius: 6,
        backgroundColor:
          variant === "primary" ? theme.colors.accent : theme.colors.surface2,
        opacity: disabled ? 0.5 : 1,
      }}
    >
      <Text
        style={{
          color:
            variant === "primary"
              ? theme.colors.accentForeground
              : theme.colors.foreground,
          fontSize: theme.fontSize?.sm ?? 12,
          fontWeight: "600",
        }}
      >
        {label}
      </Text>
    </Pressable>
  );
}

function RoutedInfoPopover({ theme, agentId }: PluginComposerPillPopoverProps) {
  const metadata = useAgent(agentId, (agent) => agent.metadata);
  const currentProvider = useAgent(agentId, (agent) => agent.provider);
  const [composer] = useComposers({ agentId });
  const previewRoute = useRpc(previewRouteRpc);
  const toast = useToast();
  const [busy, setBusy] = useState(false);

  const decision = parseDecision(metadata?.[ROUTER_RESULT_METADATA_KEY]);
  const suggestion = parseSuggestion(metadata?.[ROUTER_SUGGESTION_METADATA_KEY]);
  const intent = parseIntent(metadata?.[ROUTER_METADATA_KEY]);

  const labelStyle = {
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize?.sm ?? 12,
    marginTop: 8,
  };
  const valueStyle = {
    color: theme.colors.foreground,
    fontSize: theme.fontSize?.base ?? 14,
    marginTop: 2,
  };

  async function applySameProviderSwitch() {
    if (!composer || !suggestion?.suggestedModel || !suggestion.sameProvider) return;
    setBusy(true);
    try {
      await composer.setModel(suggestion.suggestedModel);
      await composer.setMetadata({
        [ROUTER_RESULT_METADATA_KEY]: {
          category: suggestion.category,
          source: "adhoc",
          selectedProvider: suggestion.suggestedProvider ?? suggestion.currentProvider,
          selectedModel: suggestion.suggestedModel,
          ...(suggestion.suggestedAccountLabel
            ? { accountLabel: suggestion.suggestedAccountLabel }
            : {}),
          ...(decision?.workspaceId ? { workspaceId: decision.workspaceId } : {}),
          reason: suggestion.reason,
          decidedAt: new Date().toISOString(),
        },
        [ROUTER_SUGGESTION_METADATA_KEY]: null,
      });
      toast.show(`Switched to ${suggestion.suggestedModelName ?? suggestion.suggestedModel}`, {
        variant: "success",
      });
    } catch (error) {
      toast.error(error instanceof Error ? error.message : String(error));
    } finally {
      setBusy(false);
    }
  }

  async function dismissSuggestion() {
    if (!composer) return;
    setBusy(true);
    try {
      await composer.setMetadata({ [ROUTER_SUGGESTION_METADATA_KEY]: null });
    } finally {
      setBusy(false);
    }
  }

  async function recheckNow() {
    if (!composer) return;
    setBusy(true);
    try {
      const category =
        intent?.mode === "category" && intent.category
          ? intent.category
          : decision?.category;
      const res = await previewRoute({
        agentId,
        ...(category ? { category } : {}),
        refreshHealth: true,
      });
      if (res.status === "blocked") {
        await composer.setMetadata({
          [ROUTER_SUGGESTION_METADATA_KEY]: {
            kind: "blocked",
            category: res.category ?? category ?? "unknown",
            currentProvider: currentProvider ?? composer.agent.provider ?? "unknown",
            currentModel: composer.agent.model ?? null,
            sameProvider: false,
            urgent: true,
            reason: res.reason,
            suggestedAt: new Date().toISOString(),
          },
        });
        return;
      }
      if (res.status !== "routed" || !res.selected) {
        await composer.setMetadata({ [ROUTER_SUGGESTION_METADATA_KEY]: null });
        toast.show(res.reason, { variant: "info" });
        return;
      }
      const curProv = currentProvider ?? composer.agent.provider ?? "";
      const rawCurMod =
        composer.agent.model ??
        (decision?.selectedProvider?.toLowerCase() === curProv.toLowerCase()
          ? decision?.selectedModel
          : undefined) ??
        "";
      const curPrefix = curProv ? `${curProv.toLowerCase()}/` : "";
      const curMod =
        curPrefix && rawCurMod.toLowerCase().startsWith(curPrefix)
          ? rawCurMod.slice(curPrefix.length)
          : rawCurMod;
      const sameProvider = curProv.toLowerCase() === res.selected.providerId.toLowerCase();
      const sameModel =
        Boolean(curMod) && curMod.toLowerCase() === res.selected.modelId.toLowerCase();
      if (sameProvider && (sameModel || !curMod)) {
        await composer.setMetadata({ [ROUTER_SUGGESTION_METADATA_KEY]: null });
        toast.show("Current model is already optimal", { variant: "success" });
        return;
      }
      await composer.setMetadata({
        [ROUTER_SUGGESTION_METADATA_KEY]: {
          kind: "switch",
          category: res.category ?? category ?? "auto",
          currentProvider: curProv,
          currentModel: curMod || null,
          suggestedProvider: res.selected.providerId,
          suggestedModel: res.selected.modelId,
          suggestedModelName: res.selected.modelName,
          ...(res.selected.accountLabel
            ? { suggestedAccountLabel: res.selected.accountLabel }
            : {}),
          sameProvider,
          urgent: false,
          reason: res.reason,
          suggestedAt: new Date().toISOString(),
        },
      });
    } catch (error) {
      toast.error(error instanceof Error ? error.message : String(error));
    } finally {
      setBusy(false);
    }
  }

  return (
    <ScrollView style={{ padding: 14 }}>
      <Text
        style={{
          color: theme.colors.foreground,
          fontSize: theme.fontSize?.lg ?? 16,
          fontWeight: "600",
        }}
      >
        Model Router{decision?.category ? `: ${decision.category}` : ""}
      </Text>

      {suggestion ? (
        <View
          style={{
            marginTop: 10,
            padding: 10,
            borderRadius: 8,
            borderWidth: 1,
            borderColor:
              suggestion.kind === "blocked" || suggestion.urgent
                ? theme.colors.statusDanger
                : theme.colors.statusWarning,
            backgroundColor: theme.colors.surface1,
            gap: 6,
          }}
        >
          <Text
            style={{
              color:
                suggestion.kind === "blocked" || suggestion.urgent
                  ? theme.colors.statusDanger
                  : theme.colors.statusWarning,
              fontSize: theme.fontSize?.sm ?? 12,
              fontWeight: "600",
            }}
          >
            {suggestion.kind === "blocked"
              ? `All candidates unavailable (${suggestion.category})`
              : `Suggested switch: ${suggestion.suggestedProvider}/${suggestion.suggestedModel}${suggestion.suggestedAccountLabel ? ` (${suggestion.suggestedAccountLabel})` : ""}`}
          </Text>
          <Text style={{ color: theme.colors.foreground, fontSize: theme.fontSize?.sm ?? 12 }}>
            {suggestion.reason}
          </Text>
          {suggestion.kind === "switch" && !suggestion.sameProvider ? (
            <Text style={{ color: theme.colors.foregroundMuted, fontSize: theme.fontSize?.sm ?? 12 }}>
              Different provider — switch via Paseo's model picker.
            </Text>
          ) : null}
          <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6, marginTop: 2 }}>
            {suggestion.kind === "switch" && suggestion.sameProvider && suggestion.suggestedModel ? (
              <PillActionButton
                label={`Switch to ${suggestion.suggestedModelName ?? suggestion.suggestedModel}`}
                onPress={() => void applySameProviderSwitch()}
                disabled={busy || !composer}
                theme={theme}
                variant="primary"
              />
            ) : null}
            {suggestion.kind === "switch" && !suggestion.sameProvider && suggestion.suggestedProvider && suggestion.suggestedModel ? (
              <PillActionButton
                label="Copy target"
                onPress={() => {
                  void copyText(`${suggestion.suggestedProvider}/${suggestion.suggestedModel}`).then(
                    () => toast.show("Copied provider/model", { variant: "success" }),
                  );
                }}
                theme={theme}
              />
            ) : null}
            <PillActionButton
              label="Dismiss"
              onPress={() => void dismissSuggestion()}
              disabled={busy || !composer}
              theme={theme}
            />
          </View>
        </View>
      ) : null}

      {decision ? (
        <>
          <Text style={labelStyle}>Source</Text>
          <Text style={valueStyle}>{decision.source}</Text>

          <Text style={labelStyle}>Selected Target</Text>
          <Text style={valueStyle}>
            {decision.selectedProvider}/{decision.selectedModel}
            {decision.accountLabel ? ` (${decision.accountLabel})` : ""}
          </Text>

          <Text style={labelStyle}>Reason</Text>
          <Text style={valueStyle}>{decision.reason}</Text>

          {decision.decidedAt ? (
            <>
              <Text style={labelStyle}>Decided At</Text>
              <Text style={valueStyle}>{decision.decidedAt}</Text>
            </>
          ) : null}
        </>
      ) : !suggestion ? (
        <Text style={[valueStyle, { marginTop: 8 }]}>
          No routing decision recorded for this agent.
        </Text>
      ) : null}

      <View style={{ flexDirection: "row", marginTop: 12 }}>
        <PillActionButton
          label={busy ? "Checking..." : "Re-check now"}
          onPress={() => void recheckNow()}
          disabled={busy || !composer}
          theme={theme}
        />
      </View>
    </ScrollView>
  );
}

export function RoutedAgentPill({ agentId, openPopover, theme }: PluginComposerPillItemProps) {
  const decisionRaw = useAgent(agentId, (agent) => agent.metadata[ROUTER_RESULT_METADATA_KEY]);
  const suggestionRaw = useAgent(agentId, (agent) => agent.metadata[ROUTER_SUGGESTION_METADATA_KEY]);
  const decision = parseDecision(decisionRaw);
  const suggestion = parseSuggestion(suggestionRaw);

  const iconWithDot = useMemo(() => {
    if (!suggestion) return "Shuffle" as const;
    const dotColor = theme.colors.statusDanger;
    return function ShuffleWithRedDot({ color, size }: PluginIconProps) {
      return (
        <View style={{ position: "relative", width: size, height: size }}>
          <Icon name="Shuffle" color={color} size={size} />
          <View
            style={{
              position: "absolute",
              top: -2,
              right: -2,
              width: 6,
              height: 6,
              borderRadius: 3,
              backgroundColor: dotColor,
            }}
          />
        </View>
      );
    };
  }, [suggestion, theme.colors.statusDanger]);

  if (!decision && !suggestion) return null;

  const label = decision ? `Routed: ${decision.category}` : `Route: ${suggestion!.category}`;
  const title = suggestion
    ? suggestion.kind === "blocked"
      ? `All candidates unavailable (${suggestion.category})`
      : `Switch suggested: ${suggestion.suggestedProvider}/${suggestion.suggestedModel}`
    : label;

  return (
    <ComposerPill
      icon={iconWithDot}
      label={label}
      title={title}
      onPress={() => openPopover(RoutedInfoPopover)}
    />
  );
}
