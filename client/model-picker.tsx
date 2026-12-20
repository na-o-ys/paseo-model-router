import type { PluginSurfaceProps } from "@getpaseo/plugin/client";
import { ScrollView, TextInput } from "@getpaseo/plugin/client/ui";
import { useMemo, useState } from "react";
import { Pressable, Text, View } from "react-native";

export interface CatalogProviderItem {
  providerId: string;
  baseProvider: string;
  label: string;
  status: string;
  modelCount: number;
  shownCount: number;
}

export interface CatalogModelItem {
  providerId: string;
  baseProvider: string;
  providerLabel: string;
  id: string;
  name: string;
  isShown: boolean;
}

export interface ModelCatalogData {
  providers: CatalogProviderItem[];
  models: CatalogModelItem[];
}

const ALL_PROVIDER = "__all__";
const SUB_ALL = "__all__";
const SUB_SHOWN = "__shown__";
const MAX_VISIBLE_ROWS = 60;

interface DisplayModelRow {
  key: string;
  modelId: string;
  name: string;
  isShown: boolean;
  providers: Array<{
    providerId: string;
    baseProvider: string;
    label: string;
  }>;
  subPrefix?: string;
}

function getSubPrefix(modelId: string): string | undefined {
  const idx = modelId.indexOf("/");
  return idx > 0 ? modelId.slice(0, idx) : undefined;
}

function FilterPill({
  label,
  active,
  onPress,
  theme,
}: {
  label: string;
  active: boolean;
  onPress: () => void;
  theme: PluginSurfaceProps["theme"];
}) {
  return (
    <Pressable
      accessibilityRole="button"
      onPress={onPress}
      style={{
        paddingHorizontal: 10,
        paddingVertical: 5,
        borderRadius: 999,
        borderWidth: 1,
        borderColor: active ? theme.colors.accent : theme.colors.border,
        backgroundColor: active ? theme.colors.accent : theme.colors.surface1,
      }}
    >
      <Text
        style={{
          color: active ? theme.colors.accentForeground : theme.colors.foreground,
          fontSize: theme.fontSize?.sm ?? 12,
          fontWeight: active ? "600" : "400",
        }}
      >
        {label}
      </Text>
    </Pressable>
  );
}

function SmallButton({
  label,
  onPress,
  disabled,
  theme,
  variant = "neutral",
  accessibilityLabel,
}: {
  label: string;
  onPress: () => void;
  disabled?: boolean;
  theme: PluginSurfaceProps["theme"];
  variant?: "neutral" | "primary" | "danger";
  accessibilityLabel?: string;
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
      accessibilityLabel={accessibilityLabel ?? label}
      disabled={disabled}
      onPress={onPress}
      style={{
        paddingHorizontal: 8,
        paddingVertical: 4,
        borderRadius: 6,
        backgroundColor: bg,
        opacity: disabled ? 0.35 : 1,
      }}
    >
      <Text style={{ color: fg, fontSize: theme.fontSize?.sm ?? 12, fontWeight: "600" }}>
        {label}
      </Text>
    </Pressable>
  );
}

export function ModelPriorityEditor({
  selectedModels,
  onChange,
  catalog,
  isLoading,
  theme,
  layout,
}: {
  selectedModels: string[];
  onChange: (next: string[]) => void;
  catalog: ModelCatalogData | undefined;
  isLoading: boolean;
  theme: PluginSurfaceProps["theme"];
  layout: PluginSurfaceProps["layout"];
}) {
  const [providerFilter, setProviderFilter] = useState<string>(ALL_PROVIDER);
  const [subFilter, setSubFilter] = useState<string>(SUB_ALL);
  const [searchQuery, setSearchQuery] = useState("");
  const [manualInput, setManualInput] = useState("");
  const [showAllRows, setShowAllRows] = useState(false);

  const providers = useMemo(
    () => (catalog?.providers ?? []).filter((p) => p.modelCount > 0),
    [catalog],
  );

  // Build quick lookup from modelId -> matching providers & display name
  const modelMetaIndex = useMemo(() => {
    const byId = new Map<
      string,
      { name: string; providers: Array<{ providerId: string; baseProvider: string; label: string }> }
    >();
    for (const m of catalog?.models ?? []) {
      const key = m.id.toLowerCase();
      const existing = byId.get(key);
      if (existing) {
        if (!existing.providers.some((p) => p.providerId === m.providerId)) {
          existing.providers.push({
            providerId: m.providerId,
            baseProvider: m.baseProvider,
            label: m.providerLabel,
          });
        }
      } else {
        byId.set(key, {
          name: m.name,
          providers: [
            { providerId: m.providerId, baseProvider: m.baseProvider, label: m.providerLabel },
          ],
        });
      }
    }
    return byId;
  }, [catalog]);

  // Count distinct base providers per modelId (to detect models offered by >1 provider family)
  const baseProviderCountByModelId = useMemo(() => {
    const map = new Map<string, Set<string>>();
    for (const m of catalog?.models ?? []) {
      const key = m.id.toLowerCase();
      const set = map.get(key) ?? new Set<string>();
      set.add(m.baseProvider.toLowerCase());
      map.set(key, set);
    }
    return map;
  }, [catalog]);

  const activeProvider = useMemo(
    () => providers.find((p) => p.providerId === providerFilter) ?? null,
    [providers, providerFilter],
  );

  // Dynamic sub-provider prefixes for the active provider (only when models use prefix/model syntax)
  const subFilterOptions = useMemo(() => {
    if (!activeProvider || !catalog) return [];
    const providerModels = catalog.models.filter((m) => m.providerId === activeProvider.providerId);
    const prefixCounts = new Map<string, number>();
    let shownCount = 0;
    for (const m of providerModels) {
      if (m.isShown) shownCount += 1;
      const prefix = getSubPrefix(m.id);
      if (prefix) {
        prefixCounts.set(prefix, (prefixCounts.get(prefix) ?? 0) + 1);
      }
    }
    if (prefixCounts.size < 2 && shownCount === 0) return [];

    const options: Array<{ value: string; label: string }> = [
      { value: SUB_ALL, label: `All (${providerModels.length})` },
    ];
    if (shownCount > 0) {
      options.push({ value: SUB_SHOWN, label: `★ Shown (${shownCount})` });
    }
    // Sort smaller/local sub-providers before very large aggregators so custom endpoints are easy to spot
    const sortedPrefixes = [...prefixCounts.entries()].sort((a, b) => {
      const aSmall = a[1] <= 30 ? 0 : 1;
      const bSmall = b[1] <= 30 ? 0 : 1;
      if (aSmall !== bSmall) return aSmall - bSmall;
      return a[0].localeCompare(b[0]);
    });
    for (const [prefix, count] of sortedPrefixes) {
      options.push({ value: prefix, label: `${prefix} (${count})` });
    }
    return options;
  }, [activeProvider, catalog]);

  const filteredRows = useMemo<DisplayModelRow[]>(() => {
    if (!catalog) return [];

    const tokens = searchQuery
      .trim()
      .toLowerCase()
      .split(/\s+/)
      .filter((t) => t.length > 0);
    const hasSearch = tokens.length > 0;

    // Filter raw catalog entries by provider & sub-filter
    let items = catalog.models;
    if (providerFilter !== ALL_PROVIDER) {
      items = items.filter((m) => m.providerId === providerFilter);
      if (!hasSearch && subFilter !== SUB_ALL) {
        if (subFilter === SUB_SHOWN) {
          items = items.filter((m) => m.isShown);
        } else {
          items = items.filter((m) => getSubPrefix(m.id) === subFilter);
        }
      }
    } else if (!hasSearch) {
      // In "All" view without search, show all models from compact providers (<= 30 models)
      // plus shown models and compact sub-provider models (<= 30 models per prefix) from large providers.
      const providerCounts = new Map(providers.map((p) => [p.providerId, p.modelCount]));
      const subCounts = new Map<string, number>();
      for (const m of items) {
        const prefix = getSubPrefix(m.id);
        if (prefix) {
          const k = `${m.providerId}:${prefix}`;
          subCounts.set(k, (subCounts.get(k) ?? 0) + 1);
        }
      }
      items = items.filter((m) => {
        const pCount = providerCounts.get(m.providerId) ?? 0;
        if (pCount <= 30 || m.isShown) return true;
        const prefix = getSubPrefix(m.id);
        if (!prefix) return false;
        return (subCounts.get(`${m.providerId}:${prefix}`) ?? 0) <= 30;
      });
    }

    // Group/dedupe rows when providerFilter === ALL_PROVIDER; keep per-provider when filtered
    const grouped = new Map<string, DisplayModelRow>();
    for (const m of items) {
      const rowKey = providerFilter === ALL_PROVIDER ? m.id.toLowerCase() : `${m.providerId}:${m.id.toLowerCase()}`;
      const existing = grouped.get(rowKey);
      if (existing) {
        if (m.isShown) existing.isShown = true;
        if (!existing.providers.some((p) => p.providerId === m.providerId)) {
          existing.providers.push({
            providerId: m.providerId,
            baseProvider: m.baseProvider,
            label: m.providerLabel,
          });
        }
      } else {
        grouped.set(rowKey, {
          key: rowKey,
          modelId: m.id,
          name: m.name,
          isShown: m.isShown,
          providers: [
            { providerId: m.providerId, baseProvider: m.baseProvider, label: m.providerLabel },
          ],
          subPrefix: getSubPrefix(m.id),
        });
      }
    }

    let rows = [...grouped.values()];

    if (hasSearch) {
      rows = rows.filter((row) => {
        const haystack = [
          row.modelId,
          row.name,
          ...row.providers.flatMap((p) => [p.providerId, p.baseProvider, p.label]),
        ]
          .join(" ")
          .toLowerCase();
        return tokens.every((token) => haystack.includes(token));
      });
    }

    // Sort: shown first, then exact/startsWith search relevance, then provider order / name
    const fullQuery = searchQuery.trim().toLowerCase();
    rows.sort((a, b) => {
      if (a.isShown !== b.isShown) return a.isShown ? -1 : 1;
      if (fullQuery) {
        const aExact =
          a.modelId.toLowerCase() === fullQuery || a.name.toLowerCase() === fullQuery ? 0 : 1;
        const bExact =
          b.modelId.toLowerCase() === fullQuery || b.name.toLowerCase() === fullQuery ? 0 : 1;
        if (aExact !== bExact) return aExact - bExact;
        const aPrefix =
          a.modelId.toLowerCase().startsWith(fullQuery) || a.name.toLowerCase().startsWith(fullQuery)
            ? 0
            : 1;
        const bPrefix =
          b.modelId.toLowerCase().startsWith(fullQuery) || b.name.toLowerCase().startsWith(fullQuery)
            ? 0
            : 1;
        if (aPrefix !== bPrefix) return aPrefix - bPrefix;
      }
      return a.name.localeCompare(b.name);
    });

    return rows;
  }, [catalog, providerFilter, providers, searchQuery, subFilter]);

  const selectedSet = useMemo(
    () => new Set(selectedModels.map((m) => m.toLowerCase())),
    [selectedModels],
  );

  function addModel(spec: string) {
    const trimmed = spec.trim();
    if (!trimmed) return;
    if (selectedSet.has(trimmed.toLowerCase())) return;
    onChange([...selectedModels, trimmed]);
  }

  function removeAt(index: number) {
    onChange(selectedModels.filter((_, i) => i !== index));
  }

  function move(index: number, delta: -1 | 1) {
    const nextIndex = index + delta;
    if (nextIndex < 0 || nextIndex >= selectedModels.length) return;
    const copy = [...selectedModels];
    const [item] = copy.splice(index, 1);
    copy.splice(nextIndex, 0, item);
    onChange(copy);
  }

  function describeSpec(spec: string): { title: string; subtitle: string; matched: boolean } {
    const direct = modelMetaIndex.get(spec.toLowerCase());
    if (direct) {
      const providerNames = direct.providers.map((p) => p.label).join(", ");
      return {
        title: direct.name !== spec ? direct.name : spec,
        subtitle: direct.name !== spec ? `${spec} · ${providerNames}` : providerNames,
        matched: true,
      };
    }

    // Check providerFamily/modelId form
    const slashIdx = spec.indexOf("/");
    if (slashIdx > 0) {
      const prefix = spec.slice(0, slashIdx).toLowerCase();
      const rest = spec.slice(slashIdx + 1);
      const restMeta = modelMetaIndex.get(rest.toLowerCase());
      if (restMeta) {
        const scopedProviders = restMeta.providers.filter(
          (p) => p.providerId.toLowerCase() === prefix || p.baseProvider.toLowerCase() === prefix,
        );
        if (scopedProviders.length > 0) {
          return {
            title: `${restMeta.name} (${scopedProviders.map((p) => p.label).join(", ")} only)`,
            subtitle: spec,
            matched: true,
          };
        }
      }
    }

    return {
      title: spec,
      subtitle: catalog ? "Not matched in currently enabled providers" : "Checking catalog...",
      matched: !catalog,
    };
  }

  const visibleRows = showAllRows ? filteredRows : filteredRows.slice(0, MAX_VISIBLE_ROWS);
  const hasMoreRows = filteredRows.length > visibleRows.length;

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

  return (
    <View style={{ gap: 12 }}>
      {/* 1. Ordered Priority List */}
      <View style={{ gap: 6 }}>
        <Text style={mutedStyle}>Priority order ({selectedModels.length})</Text>
        {selectedModels.length === 0 ? (
          <View
            style={{
              padding: 12,
              borderRadius: 8,
              borderWidth: 1,
              borderColor: theme.colors.border,
              backgroundColor: theme.colors.surface1,
            }}
          >
            <Text style={mutedStyle}>
              No models selected yet. Pick models from the catalog below or enter a model ID.
            </Text>
          </View>
        ) : (
          <View
            style={{
              borderRadius: 8,
              borderWidth: 1,
              borderColor: theme.colors.border,
              backgroundColor: theme.colors.surface1,
              overflow: "hidden",
            }}
          >
            {selectedModels.map((spec, index) => {
              const info = describeSpec(spec);
              return (
                <View
                  key={`${spec}-${index}`}
                  style={{
                    flexDirection: "row",
                    alignItems: "center",
                    gap: 8,
                    paddingHorizontal: 10,
                    paddingVertical: 8,
                    borderTopWidth: index === 0 ? 0 : 1,
                    borderTopColor: theme.colors.border,
                  }}
                >
                  <Text
                    style={{
                      color: theme.colors.foregroundMuted,
                      fontSize: theme.fontSize?.sm ?? 12,
                      fontWeight: "600",
                      width: 20,
                    }}
                  >
                    {index + 1}.
                  </Text>
                  <View style={{ flex: 1, minWidth: 0 }}>
                    <Text
                      numberOfLines={1}
                      style={[textStyle, { fontWeight: "500" }]}
                    >
                      {info.title}
                    </Text>
                    <Text
                      numberOfLines={1}
                      style={{
                        color: info.matched
                          ? theme.colors.foregroundMuted
                          : theme.colors.statusWarning,
                        fontSize: theme.fontSize?.sm ?? 12,
                      }}
                    >
                      {info.subtitle}
                    </Text>
                  </View>
                  <View style={{ flexDirection: "row", gap: 4 }}>
                    <SmallButton
                      label="↑"
                      accessibilityLabel={`Move ${spec} up`}
                      disabled={index === 0}
                      onPress={() => move(index, -1)}
                      theme={theme}
                    />
                    <SmallButton
                      label="↓"
                      accessibilityLabel={`Move ${spec} down`}
                      disabled={index === selectedModels.length - 1}
                      onPress={() => move(index, 1)}
                      theme={theme}
                    />
                    <SmallButton
                      label="×"
                      accessibilityLabel={`Remove ${spec}`}
                      onPress={() => removeAt(index)}
                      theme={theme}
                      variant="danger"
                    />
                  </View>
                </View>
              );
            })}
          </View>
        )}
      </View>

      {/* 2. Searchable Provider & Model Browser */}
      <View style={{ gap: 8 }}>
        <Text style={mutedStyle}>Add from Paseo providers</Text>

        {/* Search input */}
        <View style={{ flexDirection: "row", gap: 6, alignItems: "center" }}>
          <TextInput
            value={searchQuery}
            onChangeText={(text) => {
              setSearchQuery(text);
              setShowAllRows(false);
            }}
            placeholder="Search by model name, ID, or provider..."
            placeholderTextColor={theme.colors.foregroundMuted}
            style={[inputStyle, { flex: 1 }]}
          />
          {searchQuery.length > 0 ? (
            <SmallButton
              label="Clear"
              onPress={() => {
                setSearchQuery("");
                setShowAllRows(false);
              }}
              theme={theme}
            />
          ) : null}
        </View>

        {/* Provider filter pills */}
        <ScrollView horizontal showsHorizontalScrollIndicator={false}>
          <View style={{ flexDirection: "row", gap: 6, paddingVertical: 2 }}>
            <FilterPill
              label={`All (${catalog?.models.length ?? 0})`}
              active={providerFilter === ALL_PROVIDER}
              onPress={() => {
                setProviderFilter(ALL_PROVIDER);
                setSubFilter(SUB_ALL);
                setShowAllRows(false);
              }}
              theme={theme}
            />
            {providers.map((p) => (
              <FilterPill
                key={p.providerId}
                label={`${p.label} (${p.modelCount})`}
                active={providerFilter === p.providerId}
                onPress={() => {
                  setProviderFilter(p.providerId);
                  setSubFilter(p.modelCount > 30 && p.shownCount > 0 ? SUB_SHOWN : SUB_ALL);
                  setShowAllRows(false);
                }}
                theme={theme}
              />
            ))}
          </View>
        </ScrollView>

        {/* Sub-provider filter pills (e.g. OpenCode sub-providers & Shown) */}
        {subFilterOptions.length > 0 && searchQuery.trim().length === 0 ? (
          <ScrollView horizontal showsHorizontalScrollIndicator={false}>
            <View style={{ flexDirection: "row", gap: 6, paddingVertical: 2 }}>
              {subFilterOptions.map((opt) => (
                <FilterPill
                  key={opt.value}
                  label={opt.label}
                  active={subFilter === opt.value}
                  onPress={() => {
                    setSubFilter(opt.value);
                    setShowAllRows(false);
                  }}
                  theme={theme}
                />
              ))}
            </View>
          </ScrollView>
        ) : null}

        {/* Model list */}
        <View
          style={{
            borderRadius: 8,
            borderWidth: 1,
            borderColor: theme.colors.border,
            backgroundColor: theme.colors.surface0,
            maxHeight: layout.compact ? 220 : 260,
            overflow: "hidden",
          }}
        >
          {isLoading ? (
            <View style={{ padding: 12 }}>
              <Text style={mutedStyle}>Loading models from Paseo...</Text>
            </View>
          ) : visibleRows.length === 0 ? (
            <View style={{ padding: 12 }}>
              <Text style={mutedStyle}>
                {searchQuery.trim()
                  ? `No models matched "${searchQuery.trim()}".`
                  : "No models available in this filter."}
              </Text>
            </View>
          ) : (
            <ScrollView nestedScrollEnabled style={{ maxHeight: layout.compact ? 220 : 260 }}>
              {visibleRows.map((row, index) => {
                const alreadyAdded = selectedSet.has(row.modelId.toLowerCase());
                const providerNames = row.providers.map((p) => p.label).join(", ");
                const baseCount = baseProviderCountByModelId.get(row.modelId.toLowerCase())?.size ?? 1;
                const scopedSpec =
                  activeProvider && baseCount > 1
                    ? `${activeProvider.baseProvider}/${row.modelId}`
                    : null;
                const scopedAdded = scopedSpec ? selectedSet.has(scopedSpec.toLowerCase()) : false;

                return (
                  <View
                    key={row.key}
                    style={{
                      flexDirection: "row",
                      alignItems: "center",
                      gap: 8,
                      paddingHorizontal: 10,
                      paddingVertical: 8,
                      borderTopWidth: index === 0 ? 0 : 1,
                      borderTopColor: theme.colors.border,
                    }}
                  >
                    <View style={{ flex: 1, minWidth: 0 }}>
                      <Text numberOfLines={1} style={[textStyle, { fontWeight: "500" }]}>
                        {row.isShown ? "★ " : ""}
                        {row.name}
                      </Text>
                      <Text numberOfLines={1} style={mutedStyle}>
                        {row.modelId} · {providerNames}
                      </Text>
                    </View>
                    <View style={{ flexDirection: "row", gap: 4 }}>
                      {scopedSpec ? (
                        <SmallButton
                          label={scopedAdded ? "Added" : `${activeProvider!.label} only`}
                          disabled={scopedAdded}
                          onPress={() => addModel(scopedSpec)}
                          theme={theme}
                        />
                      ) : null}
                      <SmallButton
                        label={alreadyAdded ? "Added" : "+ Add"}
                        disabled={alreadyAdded}
                        onPress={() => addModel(row.modelId)}
                        theme={theme}
                        variant={alreadyAdded ? "neutral" : "primary"}
                      />
                    </View>
                  </View>
                );
              })}

              {hasMoreRows ? (
                <Pressable
                  accessibilityRole="button"
                  onPress={() => setShowAllRows(true)}
                  style={{
                    padding: 10,
                    alignItems: "center",
                    borderTopWidth: 1,
                    borderTopColor: theme.colors.border,
                  }}
                >
                  <Text
                    style={{
                      color: theme.colors.accent,
                      fontSize: theme.fontSize?.sm ?? 12,
                      fontWeight: "600",
                    }}
                  >
                    Show all {filteredRows.length} matching models (currently showing {visibleRows.length})
                  </Text>
                </Pressable>
              ) : null}
            </ScrollView>
          )}
        </View>

        {providerFilter === ALL_PROVIDER && searchQuery.trim().length === 0 ? (
          <Text style={mutedStyle}>
            Tip: Select a provider tab (or type in search) to browse all {catalog?.models.length ?? 0} models.
          </Text>
        ) : null}
      </View>

      {/* 3. Custom / Manual Model Spec Entry */}
      <View style={{ gap: 4 }}>
        <Text style={mutedStyle}>Or add custom model ID / provider/model</Text>
        <View style={{ flexDirection: "row", gap: 6, alignItems: "center" }}>
          <TextInput
            value={manualInput}
            onChangeText={setManualInput}
            placeholder="model-id or provider/model-id"
            placeholderTextColor={theme.colors.foregroundMuted}
            style={[inputStyle, { flex: 1 }]}
          />
          <SmallButton
            label="+ Add"
            disabled={manualInput.trim().length === 0}
            onPress={() => {
              addModel(manualInput);
              setManualInput("");
            }}
            theme={theme}
            variant="primary"
          />
        </View>
      </View>
    </View>
  );
}
