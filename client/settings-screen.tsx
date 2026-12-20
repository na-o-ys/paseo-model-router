import {
  type PluginSurfaceProps,
  useRpc,
  useSettings,
} from "@getpaseo/plugin/client";
import {
  Modal,
  SettingsAction,
  SettingsCard,
  SettingsRow,
  SettingsSection,
  SettingsSelect,
  SettingsSwitch,
  TextInput,
  useToast,
} from "@getpaseo/plugin/client/ui";
import { useQuery } from "@tanstack/react-query";
import { useState } from "react";
import { Pressable, Text, View } from "react-native";
import { listModelsRpc, liveStateRpc } from "../shared/contracts";
import {
  MANUAL_CATEGORY_VALUE,
  resolveOvertakeMode,
  routingSettings,
  type CategoryRule,
  type OvertakeMode,
  type RoutingSettings,
  type WorkspaceRule,
} from "../shared/settings";
import { ModelPriorityEditor } from "./model-picker";

const NO_DEFAULT_VALUE = "__none__";

function ActionChip({
  label,
  onPress,
  theme,
  variant = "neutral",
}: {
  label: string;
  onPress: () => void;
  theme: PluginSurfaceProps["theme"];
  variant?: "neutral" | "primary" | "danger";
}) {
  const bg =
    variant === "primary"
      ? theme.colors.accent
      : variant === "danger"
        ? theme.colors.statusDanger
        : theme.colors.surface2;
  const fg =
    variant === "primary" || variant === "danger"
      ? theme.colors.accentForeground
      : theme.colors.foreground;

  return (
    <Pressable
      accessibilityRole="button"
      onPress={onPress}
      style={{
        paddingHorizontal: 12,
        paddingVertical: 6,
        borderRadius: 6,
        backgroundColor: bg,
      }}
    >
      <Text style={{ color: fg, fontSize: theme.fontSize?.sm ?? 12, fontWeight: "600" }}>
        {label}
      </Text>
    </Pressable>
  );
}

export function RoutingSettingsScreen({ theme, layout }: PluginSurfaceProps) {
  const settings = useSettings(routingSettings);
  const fetchModels = useRpc(listModelsRpc);
  const fetchLiveState = useRpc(liveStateRpc);
  const toast = useToast();

  const modelsQuery = useQuery({
    queryKey: ["model-router", "catalog-models"],
    queryFn: () => fetchModels({}),
    staleTime: 60_000,
  });

  // Category editor modal state
  const [editingCategoryIndex, setEditingCategoryIndex] = useState<number | null>(null);
  const [categoryModalOpen, setCategoryModalOpen] = useState(false);
  const [draftCatName, setDraftCatName] = useState("");
  const [draftCatDesc, setDraftCatDesc] = useState("");
  const [draftCatModels, setDraftCatModels] = useState<string[]>([]);
  const [draftCatFallback, setDraftCatFallback] = useState(true);

  // Fallback editor modal state
  const [fallbackModalOpen, setFallbackModalOpen] = useState(false);
  const [draftFallbackModels, setDraftFallbackModels] = useState<string[]>([]);

  // Workspace rule editor modal state
  const [editingRuleIndex, setEditingRuleIndex] = useState<number | null>(null);
  const [ruleModalOpen, setRuleModalOpen] = useState(false);
  const [draftRuleMatchType, setDraftRuleMatchType] = useState<WorkspaceRule["matchType"]>("project");
  const [draftRulePattern, setDraftRulePattern] = useState("");
  const [draftRuleCategory, setDraftRuleCategory] = useState("");
  const [draftRuleNote, setDraftRuleNote] = useState("");

  // Thresholds editor modal state
  const [thresholdModalOpen, setThresholdModalOpen] = useState(false);
  const [draftPaceBuffer, setDraftPaceBuffer] = useState("0");
  const [draftMinRemaining, setDraftMinRemaining] = useState("0");
  const [draftDrainHours, setDraftDrainHours] = useState("24");
  const [draftAlpha, setDraftAlpha] = useState("1.5");

  // OpenRouter self-managed weekly limit modal state
  const [orLimitModalOpen, setOrLimitModalOpen] = useState(false);
  const [draftOrBudget, setDraftOrBudget] = useState("20");
  const [draftOrCycleDays, setDraftOrCycleDays] = useState("7");
  const [draftOrAnchorDate, setDraftOrAnchorDate] = useState("");
  const [draftOrAnchorUsage, setDraftOrAnchorUsage] = useState("");
  const [loadingOrSnapshot, setLoadingOrSnapshot] = useState(false);
  const [liveOrPreview, setLiveOrPreview] = useState<{
    totalUsageUsd?: number;
    remainingCreditsUsd?: number;
    usageWeeklyUsd?: number;
  } | null>(null);

  const textStyle = {
    color: theme.colors.foreground,
    fontSize: theme.fontSize?.base ?? 14,
  };
  const mutedStyle = {
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize?.sm ?? 12,
  };
  const inputStyle = {
    color: theme.colors.foreground,
    backgroundColor: theme.colors.surface1,
    borderColor: theme.colors.border,
    borderWidth: 1,
    borderRadius: 8,
    paddingHorizontal: 10,
    paddingVertical: 8,
    fontSize: theme.fontSize?.base ?? 14,
  };

  if (settings.status === "loading") {
    return (
      <View style={{ padding: layout.compact ? 12 : 16 }}>
        <Text style={mutedStyle}>Loading Model Router settings...</Text>
      </View>
    );
  }

  if (settings.status === "invalid" || settings.status === "error") {
    return (
      <SettingsSection title="Model Router Settings Error">
        <SettingsCard>
          <SettingsRow label="Status" hint={settings.error ?? "Failed to read settings"} />
          {settings.status === "invalid" ? (
            <SettingsAction
              label="Reset to empty defaults"
              hint="Clears invalid stored JSON."
              actionLabel="Reset"
              onPress={() => void settings.reset()}
            />
          ) : (
            <SettingsAction
              label="Retry"
              actionLabel="Reload"
              onPress={() => void settings.reload()}
            />
          )}
        </SettingsCard>
      </SettingsSection>
    );
  }

  const values = settings.values;
  const revision = settings.revision;

  async function savePatch(next: RoutingSettings, successMsg?: string) {
    const ok = await settings.save(next, revision);
    if (ok) {
      if (successMsg) toast.show(successMsg, { variant: "success" });
    } else if (settings.saveError) {
      toast.error(settings.saveError);
    }
  }

  const defaultCategoryOptions = [
    { label: "なし（振り分けない）", value: NO_DEFAULT_VALUE },
    ...values.categories.map((c) => ({ label: c.name, value: c.name })),
    { label: "Manual（直接指定）", value: MANUAL_CATEGORY_VALUE },
  ];

  function openNewCategory() {
    setEditingCategoryIndex(null);
    setDraftCatName("");
    setDraftCatDesc("");
    setDraftCatModels([]);
    setDraftCatFallback(true);
    setCategoryModalOpen(true);
  }

  function openEditCategory(index: number) {
    const cat = values.categories[index];
    setEditingCategoryIndex(index);
    setDraftCatName(cat.name);
    setDraftCatDesc(cat.description);
    setDraftCatModels([...cat.models]);
    setDraftCatFallback(cat.useFallback);
    setCategoryModalOpen(true);
  }

  async function commitCategory() {
    const name = draftCatName.trim();
    if (!name) {
      toast.error("Category name is required.");
      return;
    }
    const nextCat: CategoryRule = {
      name,
      description: draftCatDesc.trim(),
      models: draftCatModels,
      useFallback: draftCatFallback,
    };
    const nextCategories = [...values.categories];
    if (editingCategoryIndex === null) {
      if (nextCategories.some((c) => c.name.toLowerCase() === name.toLowerCase())) {
        toast.error(`Category "${name}" already exists.`);
        return;
      }
      nextCategories.push(nextCat);
    } else {
      nextCategories[editingCategoryIndex] = nextCat;
    }
    setCategoryModalOpen(false);
    await savePatch({ ...values, categories: nextCategories }, `Saved category "${name}"`);
  }

  async function deleteCategory(index: number) {
    const removed = values.categories[index];
    const nextCategories = values.categories.filter((_, idx) => idx !== index);
    const nextDefault =
      values.defaultCategory && removed && values.defaultCategory === removed.name
        ? null
        : values.defaultCategory;
    await savePatch(
      { ...values, categories: nextCategories, defaultCategory: nextDefault },
      `Removed category "${removed?.name ?? ""}"`,
    );
  }

  function openNewRule() {
    setEditingRuleIndex(null);
    setDraftRuleMatchType("project");
    setDraftRulePattern("");
    setDraftRuleCategory(values.categories[0]?.name ?? MANUAL_CATEGORY_VALUE);
    setDraftRuleNote("");
    setRuleModalOpen(true);
  }

  function openEditRule(index: number) {
    const rule = values.workspaceRules[index];
    setEditingRuleIndex(index);
    setDraftRuleMatchType(rule.matchType);
    setDraftRulePattern(rule.pattern);
    setDraftRuleCategory(rule.category);
    setDraftRuleNote(rule.note);
    setRuleModalOpen(true);
  }

  async function commitRule() {
    const pattern = draftRulePattern.trim();
    const category = draftRuleCategory.trim();
    if (!pattern || !category) {
      toast.error("Pattern and category are required.");
      return;
    }
    const nextRule: WorkspaceRule = {
      id:
        editingRuleIndex !== null
          ? values.workspaceRules[editingRuleIndex].id
          : `rule_${Date.now()}`,
      matchType: draftRuleMatchType,
      pattern,
      category,
      note: draftRuleNote.trim(),
    };
    const nextRules = [...values.workspaceRules];
    if (editingRuleIndex === null) {
      nextRules.push(nextRule);
    } else {
      nextRules[editingRuleIndex] = nextRule;
    }
    setRuleModalOpen(false);
    await savePatch({ ...values, workspaceRules: nextRules }, "Saved workspace rule");
  }

  async function deleteRule(index: number) {
    const nextRules = values.workspaceRules.filter((_, idx) => idx !== index);
    await savePatch({ ...values, workspaceRules: nextRules }, "Removed workspace rule");
  }

  async function fillOpenRouterAnchorFromLive() {
    setLoadingOrSnapshot(true);
    try {
      const live = await fetchLiveState({ refreshHealth: true });
      const or = live.openRouterLive;
      if (!or || typeof or.totalUsageUsd !== "number") {
        toast.error("Could not read live OpenRouter cumulative usage.");
        return;
      }
      setLiveOrPreview({
        totalUsageUsd: or.totalUsageUsd,
        remainingCreditsUsd: or.remainingCreditsUsd,
        usageWeeklyUsd: or.usageWeeklyUsd,
      });
      setDraftOrAnchorDate(new Date().toISOString());
      setDraftOrAnchorUsage(or.totalUsageUsd.toFixed(4));
      toast.show(`Captured $${or.totalUsageUsd.toFixed(2)} cumulative usage`, {
        variant: "success",
      });
    } catch (error) {
      toast.error(error instanceof Error ? error.message : String(error));
    } finally {
      setLoadingOrSnapshot(false);
    }
  }

  const orLimit = values.openRouterWeeklyLimit;
  const orAnchorSummary =
    orLimit.anchorDate && orLimit.anchorTotalUsageUsd !== null
      ? `Anchor: ${orLimit.anchorDate.slice(0, 10)} ($${orLimit.anchorTotalUsageUsd.toFixed(2)})`
      : "No anchor set (falls back to OpenRouter API weekly spend)";

  return (
    <View style={{ gap: 16 }}>
      <SettingsSection title="General">
        <SettingsCard>
          <SettingsSwitch
            label="Enable Model Router"
            hint="Automatically route new agents according to category, quota pace, and account reset times."
            value={values.enabled}
            onValueChange={(enabled) => void savePatch({ ...values, enabled })}
            disabled={settings.saving}
          />
          <SettingsSelect
            label="Default category"
            hint="Used when no ad-hoc category or workspace rule matches. Code default is None."
            value={values.defaultCategory ?? NO_DEFAULT_VALUE}
            options={defaultCategoryOptions}
            onValueChange={(selected) =>
              void savePatch({
                ...values,
                defaultCategory: selected === NO_DEFAULT_VALUE ? null : selected,
              })
            }
            disabled={settings.saving}
          />
          <SettingsSelect
            label="When all main models are over-pace"
            hint="OFF: keep #1 main model. Main only: balance across main models without dropping to fallback. Include fallback: allow fallback models to overtake."
            value={resolveOvertakeMode(values)}
            options={[
              { label: "OFF (keep highest priority)", value: "off" },
              { label: "Main only (balance within main)", value: "main" },
              { label: "Include fallback (allow fallback overtake)", value: "fallback" },
            ]}
            onValueChange={(mode) => {
              const nextMode = mode as OvertakeMode;
              void savePatch({
                ...values,
                overtakeMode: nextMode,
                allowLowerModelOvertake: nextMode === "fallback",
              });
            }}
            disabled={settings.saving}
          />
          <SettingsSwitch
            label="Probe external health"
            hint="Check OpenRouter credits and OpenCode local LLM /models reachability before selecting them."
            value={values.probeExternalHealth}
            onValueChange={(probeExternalHealth) =>
              void savePatch({ ...values, probeExternalHealth })
            }
            disabled={settings.saving}
          />
          <SettingsAction
            label="Pace, drain & deadline thresholds"
            hint={`Buffer: ${values.paceBufferPct}% · Min: ${values.minRemainingPct}% · Drain: ${values.drainHours}h · α: ${values.deadlineWeightAlpha}`}
            actionLabel="Edit"
            onPress={() => {
              setDraftPaceBuffer(String(values.paceBufferPct));
              setDraftMinRemaining(String(values.minRemainingPct));
              setDraftDrainHours(String(values.drainHours));
              setDraftAlpha(String(values.deadlineWeightAlpha));
              setThresholdModalOpen(true);
            }}
          />
        </SettingsCard>
      </SettingsSection>

      <SettingsSection
        title="Task Categories"
        trailing={<ActionChip label="+ Add" onPress={openNewCategory} theme={theme} variant="primary" />}
      >
        <SettingsCard>
          {values.categories.length === 0 ? (
            <SettingsRow
              label="No categories configured"
              hint="Add a category to enable auto-routing."
            />
          ) : (
            values.categories.map((cat, index) => {
              const chain = [
                ...cat.models,
                ...(cat.useFallback ? ["fallback"] : []),
              ].join(" → ");
              return (
                <SettingsRow
                  key={cat.name}
                  label={cat.name}
                  hint={`${cat.description ? `${cat.description}\n` : ""}${chain || "(empty)"}${cat.useFallback ? "" : " · fallbackなし（全滅時停止）"}`}
                >
                  <View style={{ flexDirection: "row", gap: 8 }}>
                    <ActionChip label="Edit" onPress={() => openEditCategory(index)} theme={theme} />
                    <ActionChip
                      label="Delete"
                      onPress={() => void deleteCategory(index)}
                      theme={theme}
                      variant="danger"
                    />
                  </View>
                </SettingsRow>
              );
            })
          )}
        </SettingsCard>
      </SettingsSection>

      <SettingsSection title="OpenRouter Weekly Limit">
        <SettingsCard>
          <SettingsSwitch
            label="Self-managed weekly usage limit"
            hint="Track OpenRouter as a weekly-quota provider by reverse-calculating weekly spend from a single anchor (date + cumulative USD spend)."
            value={orLimit.enabled}
            onValueChange={(enabled) =>
              void savePatch({
                ...values,
                openRouterWeeklyLimit: { ...orLimit, enabled },
              })
            }
            disabled={settings.saving}
          />
          <SettingsAction
            label={`Budget: $${orLimit.weeklyBudgetUsd.toFixed(2)} / ${orLimit.cycleDays}d`}
            hint={orAnchorSummary}
            actionLabel="Edit"
            onPress={() => {
              setDraftOrBudget(String(orLimit.weeklyBudgetUsd));
              setDraftOrCycleDays(String(orLimit.cycleDays));
              setDraftOrAnchorDate(orLimit.anchorDate ?? "");
              setDraftOrAnchorUsage(
                orLimit.anchorTotalUsageUsd !== null ? String(orLimit.anchorTotalUsageUsd) : "",
              );
              setLiveOrPreview(null);
              setOrLimitModalOpen(true);
            }}
          />
        </SettingsCard>
      </SettingsSection>

      <SettingsSection title="Fallback Chain">
        <SettingsCard>
          <SettingsAction
            label="Fallback models"
            hint={
              values.fallback.length > 0
                ? values.fallback.join(" → ")
                : "Empty (no fallback models configured)"
            }
            actionLabel="Edit"
            onPress={() => {
              setDraftFallbackModels([...values.fallback]);
              setFallbackModalOpen(true);
            }}
          />
        </SettingsCard>
      </SettingsSection>

      <SettingsSection
        title="Workspace Rules"
        trailing={<ActionChip label="+ Add" onPress={openNewRule} theme={theme} variant="primary" />}
      >
        <SettingsCard>
          {values.workspaceRules.length === 0 ? (
            <SettingsRow
              label="No workspace overrides"
              hint="Override the default category for specific projects, directory prefixes, or workspace IDs."
            />
          ) : (
            values.workspaceRules.map((rule, index) => (
              <SettingsRow
                key={rule.id}
                label={`${rule.matchType}: ${rule.pattern} → ${rule.category}`}
                hint={rule.note || undefined}
              >
                <View style={{ flexDirection: "row", gap: 8 }}>
                  <ActionChip label="Edit" onPress={() => openEditRule(index)} theme={theme} />
                  <ActionChip
                    label="Delete"
                    onPress={() => void deleteRule(index)}
                    theme={theme}
                    variant="danger"
                  />
                </View>
              </SettingsRow>
            ))
          )}
        </SettingsCard>
      </SettingsSection>

      {/* Category Modal */}
      <Modal
        title={editingCategoryIndex === null ? "Add category" : `Edit ${draftCatName}`}
        open={categoryModalOpen}
        onOpenChange={setCategoryModalOpen}
      >
        <Modal.Content>
          <View style={{ gap: 12 }}>
            <View style={{ gap: 4 }}>
              <Text style={mutedStyle}>Category name</Text>
              <TextInput
                value={draftCatName}
                onChangeText={setDraftCatName}
                placeholder="e.g. coding, review, research"
                placeholderTextColor={theme.colors.foregroundMuted}
                style={inputStyle}
              />
            </View>
            <View style={{ gap: 4 }}>
              <Text style={mutedStyle}>Description (shown to users & delegating agents)</Text>
              <TextInput
                value={draftCatDesc}
                onChangeText={setDraftCatDesc}
                placeholder="e.g. Frontend & design work"
                placeholderTextColor={theme.colors.foregroundMuted}
                style={inputStyle}
              />
            </View>
            <ModelPriorityEditor
              selectedModels={draftCatModels}
              onChange={setDraftCatModels}
              catalog={modelsQuery.data}
              isLoading={modelsQuery.isLoading}
              theme={theme}
              layout={layout}
            />
            <SettingsCard>
              <SettingsSwitch
                label="Use fallback chain"
                hint="When OFF, agent creation stops if all listed models are unavailable."
                value={draftCatFallback}
                onValueChange={setDraftCatFallback}
              />
            </SettingsCard>
            <View style={{ flexDirection: "row", justifyContent: "flex-end", gap: 8 }}>
              <ActionChip label="Cancel" onPress={() => setCategoryModalOpen(false)} theme={theme} />
              <ActionChip
                label="Save"
                onPress={() => void commitCategory()}
                theme={theme}
                variant="primary"
              />
            </View>
          </View>
        </Modal.Content>
      </Modal>

      {/* Fallback Modal */}
      <Modal
        title="Edit fallback chain"
        open={fallbackModalOpen}
        onOpenChange={setFallbackModalOpen}
      >
        <Modal.Content>
          <View style={{ gap: 12 }}>
            <ModelPriorityEditor
              selectedModels={draftFallbackModels}
              onChange={setDraftFallbackModels}
              catalog={modelsQuery.data}
              isLoading={modelsQuery.isLoading}
              theme={theme}
              layout={layout}
            />
            <View style={{ flexDirection: "row", justifyContent: "flex-end", gap: 8 }}>
              <ActionChip label="Cancel" onPress={() => setFallbackModalOpen(false)} theme={theme} />
              <ActionChip
                label="Save"
                onPress={async () => {
                  setFallbackModalOpen(false);
                  await savePatch(
                    { ...values, fallback: draftFallbackModels },
                    "Saved fallback chain",
                  );
                }}
                theme={theme}
                variant="primary"
              />
            </View>
          </View>
        </Modal.Content>
      </Modal>

      {/* Workspace Rule Modal */}
      <Modal
        title={editingRuleIndex === null ? "Add workspace rule" : "Edit workspace rule"}
        open={ruleModalOpen}
        onOpenChange={setRuleModalOpen}
      >
        <Modal.Content>
          <View style={{ gap: 12 }}>
            <SettingsCard>
              <SettingsSelect
                label="Match type"
                value={draftRuleMatchType}
                options={[
                  { label: "Project name", value: "project" },
                  { label: "Directory prefix (cwd)", value: "cwdPrefix" },
                  { label: "Workspace ID", value: "workspaceId" },
                ]}
                onValueChange={(v) => setDraftRuleMatchType(v as WorkspaceRule["matchType"])}
              />
            </SettingsCard>
            <View style={{ gap: 4 }}>
              <Text style={mutedStyle}>Pattern</Text>
              <TextInput
                value={draftRulePattern}
                onChangeText={setDraftRulePattern}
                placeholder="e.g. my-project or /path/to/repo"
                placeholderTextColor={theme.colors.foregroundMuted}
                style={inputStyle}
              />
            </View>
            <SettingsCard>
              <SettingsSelect
                label="Target category"
                value={draftRuleCategory}
                options={[
                  ...values.categories.map((c) => ({ label: c.name, value: c.name })),
                  { label: "Manual (disable auto-routing)", value: MANUAL_CATEGORY_VALUE },
                ]}
                onValueChange={setDraftRuleCategory}
              />
            </SettingsCard>
            <View style={{ gap: 4 }}>
              <Text style={mutedStyle}>Note (optional)</Text>
              <TextInput
                value={draftRuleNote}
                onChangeText={setDraftRuleNote}
                placeholder="Why this workspace uses this category"
                placeholderTextColor={theme.colors.foregroundMuted}
                style={inputStyle}
              />
            </View>
            <View style={{ flexDirection: "row", justifyContent: "flex-end", gap: 8 }}>
              <ActionChip label="Cancel" onPress={() => setRuleModalOpen(false)} theme={theme} />
              <ActionChip
                label="Save"
                onPress={() => void commitRule()}
                theme={theme}
                variant="primary"
              />
            </View>
          </View>
        </Modal.Content>
      </Modal>

      {/* OpenRouter Weekly Limit Modal */}
      <Modal
        title="OpenRouter Weekly Limit"
        open={orLimitModalOpen}
        onOpenChange={setOrLimitModalOpen}
      >
        <Modal.Content>
          <View style={{ gap: 12 }}>
            <Text style={mutedStyle}>
              Record a single anchor point (date and cumulative USD usage at that date). Weekly
              allowance and pace are reverse-calculated automatically from live OpenRouter usage.
            </Text>
            <View style={{ gap: 4 }}>
              <Text style={mutedStyle}>Weekly budget (USD)</Text>
              <TextInput
                value={draftOrBudget}
                onChangeText={setDraftOrBudget}
                keyboardType="numeric"
                placeholder="20"
                placeholderTextColor={theme.colors.foregroundMuted}
                style={inputStyle}
              />
            </View>
            <View style={{ gap: 4 }}>
              <Text style={mutedStyle}>Cycle length (days, 1-31)</Text>
              <TextInput
                value={draftOrCycleDays}
                onChangeText={setDraftOrCycleDays}
                keyboardType="numeric"
                placeholder="7"
                placeholderTextColor={theme.colors.foregroundMuted}
                style={inputStyle}
              />
            </View>
            <View style={{ gap: 4 }}>
              <Text style={mutedStyle}>Anchor date (YYYY-MM-DD or ISO timestamp)</Text>
              <TextInput
                value={draftOrAnchorDate}
                onChangeText={setDraftOrAnchorDate}
                placeholder="2026-12-20T00:00:00Z"
                placeholderTextColor={theme.colors.foregroundMuted}
                style={inputStyle}
              />
            </View>
            <View style={{ gap: 4 }}>
              <Text style={mutedStyle}>Anchor cumulative spend at that date (USD)</Text>
              <TextInput
                value={draftOrAnchorUsage}
                onChangeText={setDraftOrAnchorUsage}
                keyboardType="numeric"
                placeholder="0.00"
                placeholderTextColor={theme.colors.foregroundMuted}
                style={inputStyle}
              />
            </View>
            <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8, alignItems: "center" }}>
              <ActionChip
                label={loadingOrSnapshot ? "Fetching..." : "Set anchor to current OpenRouter usage"}
                onPress={() => void fillOpenRouterAnchorFromLive()}
                theme={theme}
              />
              {draftOrAnchorDate || draftOrAnchorUsage ? (
                <ActionChip
                  label="Clear anchor"
                  onPress={() => {
                    setDraftOrAnchorDate("");
                    setDraftOrAnchorUsage("");
                  }}
                  theme={theme}
                />
              ) : null}
            </View>
            {liveOrPreview ? (
              <Text style={mutedStyle}>
                Live OpenRouter: total spent ${liveOrPreview.totalUsageUsd?.toFixed(2) ?? "?"}
                {liveOrPreview.remainingCreditsUsd !== undefined
                  ? ` · balance $${liveOrPreview.remainingCreditsUsd.toFixed(2)}`
                  : ""}
                {liveOrPreview.usageWeeklyUsd !== undefined
                  ? ` · API weekly $${liveOrPreview.usageWeeklyUsd.toFixed(2)}`
                  : ""}
              </Text>
            ) : null}
            <View style={{ flexDirection: "row", justifyContent: "flex-end", gap: 8 }}>
              <ActionChip
                label="Cancel"
                onPress={() => setOrLimitModalOpen(false)}
                theme={theme}
              />
              <ActionChip
                label="Save"
                onPress={async () => {
                  const weeklyBudgetUsd = Number(draftOrBudget);
                  if (!Number.isFinite(weeklyBudgetUsd) || weeklyBudgetUsd <= 0) {
                    toast.error("Weekly budget must be a positive number.");
                    return;
                  }
                  const cycleDays = Math.max(
                    1,
                    Math.min(31, Math.round(Number(draftOrCycleDays) || 7)),
                  );
                  const trimmedDate = draftOrAnchorDate.trim();
                  const trimmedUsage = draftOrAnchorUsage.trim();
                  if ((trimmedDate && !trimmedUsage) || (!trimmedDate && trimmedUsage)) {
                    toast.error("Provide both anchor date and anchor cumulative spend, or clear both.");
                    return;
                  }
                  if (trimmedDate && !Number.isFinite(Date.parse(trimmedDate))) {
                    toast.error("Anchor date must be a valid YYYY-MM-DD or ISO date.");
                    return;
                  }
                  const anchorTotalUsageUsd = trimmedUsage ? Number(trimmedUsage) : null;
                  if (
                    anchorTotalUsageUsd !== null &&
                    (!Number.isFinite(anchorTotalUsageUsd) || anchorTotalUsageUsd < 0)
                  ) {
                    toast.error("Anchor cumulative spend must be a non-negative number.");
                    return;
                  }

                  setOrLimitModalOpen(false);
                  await savePatch(
                    {
                      ...values,
                      openRouterWeeklyLimit: {
                        ...orLimit,
                        weeklyBudgetUsd,
                        cycleDays,
                        anchorDate: trimmedDate || null,
                        anchorTotalUsageUsd,
                      },
                    },
                    "Saved OpenRouter weekly limit",
                  );
                }}
                theme={theme}
                variant="primary"
              />
            </View>
          </View>
        </Modal.Content>
      </Modal>

      {/* Thresholds Modal */}
      <Modal
        title="Pace, Drain & Deadline Thresholds"
        open={thresholdModalOpen}
        onOpenChange={setThresholdModalOpen}
      >
        <Modal.Content>
          <View style={{ gap: 12 }}>
            <View style={{ gap: 4 }}>
              <Text style={mutedStyle}>
                Pace buffer % (0-50): require remainingPct ≥ remainingWeekPct + buffer
              </Text>
              <TextInput
                value={draftPaceBuffer}
                onChangeText={setDraftPaceBuffer}
                keyboardType="numeric"
                style={inputStyle}
              />
            </View>
            <View style={{ gap: 4 }}>
              <Text style={mutedStyle}>
                Min remaining % (0-50): treat window at or below this % as exhausted
              </Text>
              <TextInput
                value={draftMinRemaining}
                onChangeText={setDraftMinRemaining}
                keyboardType="numeric"
                style={inputStyle}
              />
            </View>
            <View style={{ gap: 4 }}>
              <Text style={mutedStyle}>
                Pre-reset drain window (hours, 0-168): do not conserve quota resetting within N hours
              </Text>
              <TextInput
                value={draftDrainHours}
                onChangeText={setDraftDrainHours}
                keyboardType="numeric"
                style={inputStyle}
              />
            </View>
            <View style={{ gap: 4 }}>
              <Text style={mutedStyle}>
                Deadline weight α (0-5): same-model multi-account score = remainingPct / hours^α
              </Text>
              <TextInput
                value={draftAlpha}
                onChangeText={setDraftAlpha}
                keyboardType="numeric"
                style={inputStyle}
              />
            </View>
            <Text style={textStyle}>
              Defaults: buffer 0%, min remaining 0%, drain 24h, α 1.5.
            </Text>
            <View style={{ flexDirection: "row", justifyContent: "flex-end", gap: 8 }}>
              <ActionChip
                label="Cancel"
                onPress={() => setThresholdModalOpen(false)}
                theme={theme}
              />
              <ActionChip
                label="Save"
                onPress={async () => {
                  const paceBufferPct = Math.max(0, Math.min(50, Number(draftPaceBuffer) || 0));
                  const minRemainingPct = Math.max(
                    0,
                    Math.min(50, Number(draftMinRemaining) || 0),
                  );
                  const parsedDrain = Number(draftDrainHours);
                  const drainHours = Number.isFinite(parsedDrain)
                    ? Math.max(0, Math.min(168, parsedDrain))
                    : 24;
                  const parsedAlpha = Number(draftAlpha);
                  const deadlineWeightAlpha = Number.isFinite(parsedAlpha)
                    ? Math.max(0, Math.min(5, parsedAlpha))
                    : 1.5;
                  setThresholdModalOpen(false);
                  await savePatch(
                    { ...values, paceBufferPct, minRemainingPct, drainHours, deadlineWeightAlpha },
                    "Saved thresholds",
                  );
                }}
                theme={theme}
                variant="primary"
              />
            </View>
          </View>
        </Modal.Content>
      </Modal>
    </View>
  );
}

export function RoutingStatusScreen({ theme }: PluginSurfaceProps) {
  const fetchLiveState = useRpc(liveStateRpc);
  const [refreshing, setRefreshing] = useState(false);

  const liveQuery = useQuery({
    queryKey: ["model-router", "live-state-status"],
    queryFn: () => fetchLiveState({ refreshHealth: false }),
    staleTime: 15_000,
  });

  async function handleForceRefresh() {
    setRefreshing(true);
    try {
      await fetchLiveState({ refreshHealth: true });
      await liveQuery.refetch();
    } finally {
      setRefreshing(false);
    }
  }

  const data = liveQuery.data;

  return (
    <View style={{ gap: 16 }}>
      <SettingsSection
        title="Category Routing Preview"
        trailing={
          <ActionChip
            label={refreshing ? "Refreshing..." : "Refresh"}
            onPress={() => void handleForceRefresh()}
            theme={theme}
            variant="primary"
          />
        }
      >
        <SettingsCard>
          {liveQuery.isLoading ? (
            <SettingsRow label="Loading live routing status..." />
          ) : liveQuery.isError ? (
            <SettingsRow
              label="Failed to load status"
              hint={
                liveQuery.error instanceof Error
                  ? liveQuery.error.message
                  : String(liveQuery.error)
              }
            />
          ) : (data?.categoryPreviews.length ?? 0) === 0 ? (
            <SettingsRow
              label="No categories configured"
              hint="Add categories in the Routing tab to preview selections."
            />
          ) : (
            data!.categoryPreviews.map((preview) => {
              const target =
                preview.status === "routed" && preview.providerId && preview.modelId
                  ? `${preview.providerId}/${preview.modelId}${preview.accountLabel ? ` (${preview.accountLabel})` : ""}`
                  : preview.status.toUpperCase();
              const color =
                preview.status === "routed"
                  ? theme.colors.statusSuccess
                  : preview.status === "blocked"
                    ? theme.colors.statusDanger
                    : theme.colors.statusWarning;
              return (
                <SettingsRow key={preview.category} label={preview.category} hint={preview.reason}>
                  <Text
                    style={{
                      color,
                      fontSize: theme.fontSize?.sm ?? 12,
                      fontWeight: "600",
                    }}
                  >
                    {target}
                  </Text>
                </SettingsRow>
              );
            })
          )}
        </SettingsCard>
      </SettingsSection>

      <SettingsSection title="Paseo Providers & Usage (Source of Truth)">
        <SettingsCard>
          {(data?.providers ?? [])
            .filter((p) => p.enabled)
            .map((provider) => {
              const windowText =
                provider.windows.length > 0
                  ? provider.windows
                      .map((w) => {
                        const rem =
                          typeof w.remainingPct === "number"
                            ? `${w.remainingPct.toFixed(0)}% left`
                            : "n/a";
                        const reset = w.resetsAt ? ` (resets ${w.resetsAt.slice(0, 16)}Z)` : "";
                        return `${w.label}: ${rem}${reset}`;
                      })
                      .join(" · ")
                  : "No weekly quota report";
              return (
                <SettingsRow
                  key={provider.providerId}
                  label={`${provider.label} (${provider.providerId})${provider.accountLabel ? ` · ${provider.accountLabel}` : ""}`}
                  hint={`${provider.status} · ${provider.modelCount} models${provider.planLabel ? ` · ${provider.planLabel}` : ""}\n${windowText}`}
                />
              );
            })}
        </SettingsCard>
      </SettingsSection>

      {data?.openRouterLive ? (
        <SettingsSection title="OpenRouter Weekly Budget">
          <SettingsCard>
            <SettingsRow
              label={
                data.openRouterLive.selfLimitActive &&
                data.openRouterLive.weeklyBudgetUsd !== undefined
                  ? `Self-managed ($${data.openRouterLive.weeklyBudgetUsd.toFixed(2)} / ${data.openRouterLive.cycleDays ?? 7}d · ${data.openRouterLive.source})`
                  : "Self-managed weekly limit: OFF"
              }
              hint={[
                data.openRouterLive.selfLimitActive &&
                data.openRouterLive.remainingCycleUsd !== undefined
                  ? `Remaining this cycle: $${data.openRouterLive.remainingCycleUsd.toFixed(2)} (${(data.openRouterLive.remainingPct ?? 0).toFixed(1)}%) · Resets: ${data.openRouterLive.resetsAt?.slice(0, 16) ?? "?"}Z`
                  : null,
                data.openRouterLive.totalUsageUsd !== undefined
                  ? `Cumulative spend: $${data.openRouterLive.totalUsageUsd.toFixed(2)}`
                  : null,
                data.openRouterLive.remainingCreditsUsd !== undefined
                  ? `Account balance: $${data.openRouterLive.remainingCreditsUsd.toFixed(2)}`
                  : null,
              ]
                .filter(Boolean)
                .join("\n")}
            >
              <Text
                style={{
                  color: !data.openRouterLive.ok
                    ? theme.colors.statusDanger
                    : data.openRouterLive.selfLimitActive &&
                        (data.openRouterLive.remainingPct ?? 100) <= 0
                      ? theme.colors.statusDanger
                      : theme.colors.statusSuccess,
                  fontSize: theme.fontSize?.sm ?? 12,
                  fontWeight: "600",
                }}
              >
                {!data.openRouterLive.ok
                  ? "EXHAUSTED"
                  : data.openRouterLive.selfLimitActive
                    ? `${(data.openRouterLive.remainingPct ?? 0).toFixed(0)}%`
                    : "ACTIVE"}
              </Text>
            </SettingsRow>
          </SettingsCard>
        </SettingsSection>
      ) : null}

      {(data?.externalHealth.length ?? 0) > 0 ? (
        <SettingsSection title="External Endpoint Health (OpenCode)">
          <SettingsCard>
            {data!.externalHealth.map((item) => (
              <SettingsRow key={item.key} label={item.key} hint={item.detail}>
                <Text
                  style={{
                    color: item.ok ? theme.colors.statusSuccess : theme.colors.statusDanger,
                    fontSize: theme.fontSize?.sm ?? 12,
                    fontWeight: "600",
                  }}
                >
                  {item.ok ? "OK" : "UNAVAILABLE"}
                </Text>
              </SettingsRow>
            ))}
          </SettingsCard>
        </SettingsSection>
      ) : null}
    </View>
  );
}
