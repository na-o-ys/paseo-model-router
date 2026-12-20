import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import { execCommand, type PluginHandlerContext } from "@getpaseo/plugin/server";

type PaseoApi = PluginHandlerContext["paseo"];
import type { OpenRouterWeeklyLimitSettings } from "../shared/settings";
import type { AccountUsageSnapshot, ProviderModelCandidate } from "../shared/types";
import type { ExternalHealthChecker, ExternalHealthResult } from "./health";
import {
  buildOpenRouterAccountUsage,
  computeOpenRouterWeeklyQuota,
  type OpenRouterWeeklyQuotaResult,
} from "./openrouter-limit";
import { buildZaiAccountUsage, type ZaiQuotaChecker } from "./zai-quota";

export interface RegisteredProviderModel {
  id: string;
  name: string;
  aliases?: string[];
  thinkingOptionIds?: string[];
  isShown?: boolean;
}

export interface RegisteredProviderInfo {
  providerId: string;
  baseProvider: string;
  label: string;
  enabled: boolean;
  status: string;
  env?: Record<string, string>;
  models: RegisteredProviderModel[];
  modeIds: string[];
  defaultModeId?: string | null;
  accountLabel?: string;
  usage?: AccountUsageSnapshot;
}

export interface LiveCatalogSnapshot {
  fetchedAt: string;
  providers: RegisteredProviderInfo[];
  externalHealth: ExternalHealthResult[];
  openRouterHealth?: ExternalHealthResult;
  openRouterQuota?: OpenRouterWeeklyQuotaResult | null;
}

function normalizeToken(value: string): string {
  return value.toLowerCase().replace(/[^a-z0-9]+/g, "");
}

export function extractAccountLabelFromDisplayName(displayName: string): string | undefined {
  const match = displayName.match(/\(([^()]+)\)\s*$/);
  return match?.[1]?.trim() || undefined;
}

function decodeJwtEmail(token: string | undefined): string | undefined {
  if (!token) return undefined;
  const parts = token.split(".");
  if (parts.length < 2) return undefined;
  try {
    const padded = parts[1].replace(/-/g, "+").replace(/_/g, "/");
    const json = Buffer.from(padded, "base64").toString("utf8");
    const payload = JSON.parse(json) as { email?: unknown };
    return typeof payload.email === "string" && payload.email.trim()
      ? payload.email.trim()
      : undefined;
  } catch {
    return undefined;
  }
}

function isForeignSubscriptionOverride(
  baseProvider: string,
  env: Record<string, string> | undefined,
): boolean {
  if (!env) return false;
  if (baseProvider === "claude") {
    const baseUrl = env.ANTHROPIC_BASE_URL?.trim().replace(/\/+$/, "").toLowerCase();
    const foreignUrl = Boolean(baseUrl) && baseUrl !== "https://api.anthropic.com";
    return Boolean(
      env.ANTHROPIC_API_KEY?.trim() ||
        env.ANTHROPIC_AUTH_TOKEN?.trim() ||
        env.CLAUDE_CODE_OAUTH_TOKEN?.trim() ||
        foreignUrl ||
        env.CLAUDE_CODE_USE_BEDROCK === "1" ||
        env.CLAUDE_CODE_USE_VERTEX === "1" ||
        env.CLAUDE_CODE_USE_FOUNDRY === "1",
    );
  }
  if (baseProvider === "codex") {
    return Boolean(
      env.OPENAI_BASE_URL?.trim() || env.CODEX_API_KEY?.trim() || env.CODEX_ACCESS_TOKEN?.trim(),
    );
  }
  return false;
}

export async function readLocalAccountEmail(
  baseProvider: string,
  env: Record<string, string> | undefined,
): Promise<string | undefined> {
  const home = env?.HOME?.trim() || homedir();

  if (baseProvider === "claude") {
    const configDir = env?.CLAUDE_CONFIG_DIR?.trim();
    const candidates = configDir
      ? [path.join(configDir, ".claude.json"), path.join(configDir, "claude.json")]
      : [path.join(home, ".claude.json"), path.join(home, ".claude", ".claude.json")];
    for (const filePath of candidates) {
      try {
        const parsed = JSON.parse(await readFile(filePath, "utf8")) as {
          oauthAccount?: { emailAddress?: unknown };
        };
        const email = parsed?.oauthAccount?.emailAddress;
        if (typeof email === "string" && email.trim()) {
          return email.trim();
        }
      } catch {
        // Ignore missing/unreadable file.
      }
    }
    return undefined;
  }

  if (baseProvider === "codex") {
    const codexHome = env?.CODEX_HOME?.trim() || path.join(home, ".codex");
    try {
      const parsed = JSON.parse(await readFile(path.join(codexHome, "auth.json"), "utf8")) as {
        tokens?: { id_token?: string };
      };
      return decodeJwtEmail(parsed?.tokens?.id_token);
    } catch {
      return undefined;
    }
  }

  return undefined;
}

export function correlateUsageToProviders(
  providers: RegisteredProviderInfo[],
  usageEntries: AccountUsageSnapshot[],
  detectedEmails: Map<string, string>,
): RegisteredProviderInfo[] {
  // Group usage entries by sourceId (e.g. "claude", "codex", "antigravity").
  const usageBySource = new Map<string, AccountUsageSnapshot[]>();
  for (const entry of usageEntries) {
    const key = entry.sourceId.toLowerCase();
    const list = usageBySource.get(key) ?? [];
    list.push(entry);
    usageBySource.set(key, list);
  }

  // Count how many first-party providers exist per baseProvider.
  const firstPartyCountByBase = new Map<string, number>();
  for (const provider of providers) {
    if (isForeignSubscriptionOverride(provider.baseProvider, provider.env)) continue;
    const base = provider.baseProvider.toLowerCase();
    firstPartyCountByBase.set(base, (firstPartyCountByBase.get(base) ?? 0) + 1);
  }

  return providers.map((provider) => {
    const base = provider.baseProvider.toLowerCase();
    if (isForeignSubscriptionOverride(base, provider.env)) {
      return provider;
    }

    const candidates = usageBySource.get(base) ?? [];
    if (candidates.length === 0) {
      return provider;
    }

    const email = detectedEmails.get(provider.providerId);
    if (email) {
      const normalizedEmail = email.toLowerCase();
      const matchedByEmail = candidates.find(
        (u) =>
          u.accountLabel?.toLowerCase() === normalizedEmail ||
          u.displayName.toLowerCase().includes(normalizedEmail),
      );
      if (matchedByEmail) {
        return {
          ...provider,
          accountLabel: matchedByEmail.accountLabel ?? email,
          usage: matchedByEmail,
        };
      }
    }

    // Fallback: match by provider label or ID containing usage account label.
    const labelLower = provider.label.toLowerCase();
    const idLower = provider.providerId.toLowerCase();
    const matchedByLabel = candidates.find((u) => {
      const acct = u.accountLabel?.toLowerCase();
      return Boolean(acct && (labelLower.includes(acct) || idLower.includes(acct)));
    });
    if (matchedByLabel) {
      return {
        ...provider,
        accountLabel: matchedByLabel.accountLabel,
        usage: matchedByLabel,
      };
    }

    // 1:1 automatic association when only a single provider and single usage report exist for this base.
    if (candidates.length === 1 && (firstPartyCountByBase.get(base) ?? 0) === 1) {
      return {
        ...provider,
        accountLabel: candidates[0].accountLabel,
        usage: candidates[0],
      };
    }

    // When multiple usage reports exist and this is the built-in default provider with no email match,
    // leave unmatched rather than attaching the wrong account's quota.
    return provider;
  });
}

export function matchModelCandidates(
  modelSpec: string,
  providers: readonly RegisteredProviderInfo[],
  externalHealthByModel?: ReadonlyMap<string, ExternalHealthResult>,
  usageOverrideByModel?: ReadonlyMap<string, AccountUsageSnapshot>,
): ProviderModelCandidate[] {
  const trimmed = modelSpec.trim();
  if (!trimmed) return [];

  const knownProviderIds = new Set(providers.map((p) => p.providerId.toLowerCase()));
  const knownBaseProviders = new Set(providers.map((p) => p.baseProvider.toLowerCase()));

  let providerFilter: string | null = null;
  let modelQuery = trimmed;

  const slashIdx = trimmed.indexOf("/");
  if (slashIdx > 0) {
    const prefix = trimmed.slice(0, slashIdx).toLowerCase();
    if (knownProviderIds.has(prefix) || knownBaseProviders.has(prefix)) {
      providerFilter = prefix;
      modelQuery = trimmed.slice(slashIdx + 1).trim();
    }
  }

  const eligibleProviders = providers.filter((provider) => {
    if (!provider.enabled) return false;
    if (!providerFilter) return true;
    return (
      provider.providerId.toLowerCase() === providerFilter ||
      provider.baseProvider.toLowerCase() === providerFilter
    );
  });

  const queryLower = modelQuery.toLowerCase();
  const queryNorm = normalizeToken(modelQuery);

  const toCandidate = (
    provider: RegisteredProviderInfo,
    model: RegisteredProviderModel,
  ): ProviderModelCandidate => {
    const modelKey = `${provider.providerId}/${model.id}`;
    const health = externalHealthByModel?.get(modelKey);
    const usageOverride = usageOverrideByModel?.get(modelKey);
    const isAvailable = provider.status === "ready" || provider.status === "available";
    return {
      providerId: provider.providerId,
      baseProvider: provider.baseProvider,
      providerLabel: provider.label,
      modelId: model.id,
      modelName: model.name,
      accountLabel: provider.accountLabel,
      available: isAvailable,
      unavailableReason: isAvailable ? undefined : `provider status: ${provider.status}`,
      usage: usageOverride ?? provider.usage,
      externalHealth: health
        ? {
            ok: health.ok,
            kind: health.kind,
            detail: health.detail,
            remainingUsd: health.remainingUsd,
          }
        : undefined,
      thinkingOptionIds: model.thinkingOptionIds,
      modeIds: provider.modeIds,
      defaultModeId: provider.defaultModeId,
    };
  };

  // 1. Exact model.id or alias match (case-insensitive)
  const exactIdMatches: ProviderModelCandidate[] = [];
  for (const provider of eligibleProviders) {
    for (const model of provider.models) {
      if (
        model.id.toLowerCase() === queryLower ||
        (model.aliases ?? []).some((alias) => alias.toLowerCase() === queryLower)
      ) {
        exactIdMatches.push(toCandidate(provider, model));
      }
    }
  }
  if (exactIdMatches.length > 0) return exactIdMatches;

  // 2. Exact model.name match (case-insensitive)
  const exactNameMatches: ProviderModelCandidate[] = [];
  for (const provider of eligibleProviders) {
    for (const model of provider.models) {
      if (model.name.toLowerCase() === queryLower) {
        exactNameMatches.push(toCandidate(provider, model));
      }
    }
  }
  if (exactNameMatches.length > 0) return exactNameMatches;

  // 3. Normalized exact match (ignoring spaces/hyphens/dots)
  const normExactMatches: ProviderModelCandidate[] = [];
  for (const provider of eligibleProviders) {
    for (const model of provider.models) {
      if (
        normalizeToken(model.id) === queryNorm ||
        normalizeToken(model.name) === queryNorm
      ) {
        normExactMatches.push(toCandidate(provider, model));
      }
    }
  }
  if (normExactMatches.length > 0) return normExactMatches;

  // 4. Fallback substring match on normalized id/name
  if (queryNorm.length >= 3) {
    const substringMatches: ProviderModelCandidate[] = [];
    for (const provider of eligibleProviders) {
      for (const model of provider.models) {
        if (
          normalizeToken(model.id).includes(queryNorm) ||
          normalizeToken(model.name).includes(queryNorm)
        ) {
          substringMatches.push(toCandidate(provider, model));
        }
      }
    }
    if (substringMatches.length > 0) return substringMatches;
  }

  return [];
}

interface RawSnapshotEntry {
  provider: string;
  label?: string;
  enabled?: boolean;
  status?: string;
  defaultModeId?: string | null;
  modes?: Array<{ id: string }>;
  models?: Array<{
    id: string;
    label?: string;
    name?: string;
    model?: string;
    aliases?: string[];
    thinkingOptions?: Array<{ id: string }>;
    thinkingOptionIds?: string[];
  }>;
}

interface RawConfigProvider {
  extends?: string;
  label?: string;
  enabled?: boolean;
  env?: Record<string, string>;
  shownModels?: string[];
}

const MANUAL_USAGE_STALE_MS = 15 * 60 * 1000;
const MANUAL_USAGE_AUTO_COOLDOWN_MS = 5 * 60 * 1000;
const MANUAL_USAGE_FORCE_COOLDOWN_MS = 30 * 1000;
const SELF_MANAGED_USAGE_SOURCES = new Set(["openrouter", "zai-coding-plan"]);

let lastManualUsageCheckAt = 0;
let pendingManualUsageRefresh: Promise<boolean> | null = null;

interface CliUsageReportEntry {
  id?: string;
  sourceId?: string;
  fetchedAt?: string | null;
  refresh?: string;
  report?: {
    status?: string;
  };
}

function buildCliEnv(): NodeJS.ProcessEnv {
  const home = homedir();
  const extraPaths = [
    path.join(home, ".nodenv", "shims"),
    path.join(home, ".nodenv", "bin"),
    "/opt/homebrew/bin",
    "/usr/local/bin",
    path.join(home, ".local", "bin"),
  ];
  const existing = process.env.PATH ?? "";
  const parts = [...extraPaths, ...existing.split(path.delimiter).filter(Boolean)];
  return {
    ...process.env,
    PATH: [...new Set(parts)].join(path.delimiter),
  };
}

function shouldCheckManualUsage(
  baseProviders: readonly RegisteredProviderInfo[],
  usageProviders: ReadonlyArray<{
    providerId: string;
    status: string;
    fetchedAt?: string | null;
    nextRefreshAt?: string | null;
    windows?: readonly unknown[];
    error?: string | null;
  }>,
  refreshHealth: boolean,
  nowMs: number,
): boolean {
  const readyBaseProviders = new Set(
    baseProviders
      .filter((p) => p.enabled && (p.status === "ready" || p.status === "available"))
      .map((p) => p.baseProvider.toLowerCase()),
  );
  if (readyBaseProviders.size === 0) return false;

  const bySource = new Map<string, typeof usageProviders[number][]>();
  for (const item of usageProviders) {
    const key = item.providerId.toLowerCase();
    if (SELF_MANAGED_USAGE_SOURCES.has(key)) continue;
    const list = bySource.get(key) ?? [];
    list.push(item);
    bySource.set(key, list);
  }

  for (const base of readyBaseProviders) {
    if (SELF_MANAGED_USAGE_SOURCES.has(base)) continue;
    const entries = bySource.get(base);
    // Some Paseo versions omit `not_fetched` manual-refresh sources from listUsage().
    if (!entries || entries.length === 0) {
      if (base === "antigravity" || base === "claude" || base === "codex" || base === "copilot") {
        return true;
      }
      continue;
    }

    for (const item of entries) {
      if (item.status === "not_fetched") return true;
      if (
        item.status === "unavailable" &&
        (item.windows?.length ?? 0) === 0 &&
        (!item.fetchedAt || /not fetched/i.test(item.error ?? ""))
      ) {
        return true;
      }
      // Manual-refresh usage sources (e.g. Antigravity) report nextRefreshAt === null and go stale unless refreshed.
      if ("nextRefreshAt" in item && item.nextRefreshAt === null) {
        if (refreshHealth) return true;
        const fetchedMs = item.fetchedAt ? Date.parse(item.fetchedAt) : NaN;
        if (!Number.isFinite(fetchedMs) || nowMs - fetchedMs > MANUAL_USAGE_STALE_MS) {
          return true;
        }
      }
    }
  }

  return false;
}

async function refreshManualUsageViaCli(
  baseProviders: readonly RegisteredProviderInfo[],
  refreshHealth: boolean,
): Promise<boolean> {
  const nowMs = Date.now();
  const cooldownMs = refreshHealth ? MANUAL_USAGE_FORCE_COOLDOWN_MS : MANUAL_USAGE_AUTO_COOLDOWN_MS;
  if (nowMs - lastManualUsageCheckAt < cooldownMs) {
    return false;
  }

  if (pendingManualUsageRefresh) {
    return pendingManualUsageRefresh;
  }

  const readyBaseProviders = new Set(
    baseProviders
      .filter((p) => p.enabled && (p.status === "ready" || p.status === "available"))
      .map((p) => p.baseProvider.toLowerCase()),
  );

  const run = (async (): Promise<boolean> => {
    lastManualUsageCheckAt = Date.now();
    const env = buildCliEnv();
    const homeArgs = process.env.PASEO_HOME ? ["--home", process.env.PASEO_HOME] : [];

    try {
      const { stdout } = await execCommand("paseo", [...homeArgs, "usage", "--json"], {
        timeout: 5_000,
        env,
      });
      const reports = JSON.parse(stdout) as CliUsageReportEntry[];
      if (!Array.isArray(reports)) return false;

      const toRefresh = reports.filter((entry) => {
        if (!entry.id || !entry.sourceId) return false;
        const src = entry.sourceId.toLowerCase();
        if (SELF_MANAGED_USAGE_SOURCES.has(src)) return false;
        if (!readyBaseProviders.has(src)) return false;
        if (entry.refresh !== "manual" && entry.report?.status !== "not_fetched") return false;
        if (entry.report?.status === "not_fetched") return true;
        if (refreshHealth) return true;
        const fetchedMs = entry.fetchedAt ? Date.parse(entry.fetchedAt) : NaN;
        return !Number.isFinite(fetchedMs) || Date.now() - fetchedMs > MANUAL_USAGE_STALE_MS;
      });

      if (toRefresh.length === 0) return false;

      const results = await Promise.allSettled(
        toRefresh.map((entry) =>
          execCommand(
            "paseo",
            [...homeArgs, "usage", "inspect", entry.id!, "--refresh", "--json"],
            { timeout: 10_000, env },
          ),
        ),
      );
      return results.some((r) => r.status === "fulfilled");
    } catch {
      return false;
    } finally {
      pendingManualUsageRefresh = null;
    }
  })();

  pendingManualUsageRefresh = run;
  return run;
}

export async function fetchLiveCatalog(options: {
  paseo: PaseoApi;
  cwd?: string;
  healthChecker?: ExternalHealthChecker;
  zaiQuotaChecker?: ZaiQuotaChecker;
  probeExternalHealth?: boolean;
  refreshHealth?: boolean;
  openRouterWeeklyLimit?: OpenRouterWeeklyLimitSettings;
}): Promise<{
  snapshot: LiveCatalogSnapshot;
  resolveCandidates: (modelSpec: string) => ProviderModelCandidate[];
}> {
  const {
    paseo,
    cwd,
    healthChecker,
    zaiQuotaChecker,
    probeExternalHealth = true,
    refreshHealth = false,
    openRouterWeeklyLimit,
  } = options;

  let [snapshotRes, configRes, usageRes] = await Promise.all([
    paseo.providers.snapshot(cwd ? { cwd } : undefined),
    paseo.config.get().catch(() => null),
    paseo.providers.listUsage().catch(() => null),
  ]);

  const rawConfigObj = configRes?.config as
    | {
        providers?: Record<string, RawConfigProvider>;
        agents?: { providers?: Record<string, RawConfigProvider> };
      }
    | undefined;
  const rawProvidersConfig = (rawConfigObj?.providers ??
    rawConfigObj?.agents?.providers ??
    {}) as Record<string, RawConfigProvider>;

  const rawEntries = (snapshotRes.entries ?? []) as unknown as RawSnapshotEntry[];

  const baseProviders: RegisteredProviderInfo[] = rawEntries.map((entry) => {
    const cfg = rawProvidersConfig[entry.provider];
    const extendsProvider = cfg?.extends && cfg.extends !== "acp" ? cfg.extends : undefined;
    const baseProvider = extendsProvider ?? entry.provider;
    const shownSet = new Set((cfg?.shownModels ?? []).map((id) => id.toLowerCase()));
    const models: RegisteredProviderModel[] = (entry.models ?? [])
      .map((m) => ({
        id: m.id,
        name: m.label ?? m.name ?? m.model ?? m.id,
        aliases: m.aliases,
        thinkingOptionIds: m.thinkingOptions?.map((t) => t.id) ?? m.thinkingOptionIds,
        isShown: shownSet.has(m.id.toLowerCase()),
      }))
      .sort((a, b) => {
        const aShown = a.isShown ? 0 : 1;
        const bShown = b.isShown ? 0 : 1;
        return aShown - bShown;
      });
    const modeIds = (entry.modes ?? []).map((m) => m.id);
    return {
      providerId: entry.provider,
      baseProvider,
      label: entry.label ?? cfg?.label ?? entry.provider,
      enabled: entry.enabled !== false && cfg?.enabled !== false,
      status: entry.status ?? "unavailable",
      env: cfg?.env,
      models,
      modeIds,
      defaultModeId: entry.defaultModeId ?? null,
    };
  });

  // Auto-refresh manual-refresh usage sources (such as Antigravity) when unfetched or stale.
  if (
    probeExternalHealth &&
    shouldCheckManualUsage(baseProviders, usageRes?.providers ?? [], refreshHealth, Date.now())
  ) {
    const refreshed = await refreshManualUsageViaCli(baseProviders, refreshHealth);
    if (refreshed) {
      const nextUsage = await paseo.providers.listUsage().catch(() => null);
      if (nextUsage) {
        usageRes = nextUsage;
      }
    }
  }

  // Read local non-secret account email identifiers for providers that have multiple accounts or locator env.
  const detectedEmails = new Map<string, string>();
  await Promise.all(
    baseProviders.map(async (provider) => {
      if (isForeignSubscriptionOverride(provider.baseProvider, provider.env)) return;
      if (provider.baseProvider === "claude" || provider.baseProvider === "codex") {
        const email = await readLocalAccountEmail(provider.baseProvider, provider.env);
        if (email) detectedEmails.set(provider.providerId, email);
      }
    }),
  );

  const usageEntries: AccountUsageSnapshot[] = (usageRes?.providers ?? []).map((item) => ({
    sourceId: item.providerId,
    displayName: item.displayName,
    accountLabel: extractAccountLabelFromDisplayName(item.displayName),
    status: item.status,
    planLabel: item.planLabel ?? null,
    windows: (item.windows ?? []).map((w) => ({
      id: w.id,
      label: w.label,
      usedPct: w.usedPct ?? null,
      remainingPct: w.remainingPct ?? null,
      resetsAt: w.resetsAt ?? null,
      durationSeconds: w.durationSeconds,
      tone: w.tone,
    })),
    balances: (item.balances ?? []).map((b) => ({
      id: b.id,
      label: b.label,
      used: b.used ?? null,
      remaining: b.remaining ?? null,
      limit: b.limit ?? null,
      unit: b.unit,
    })),
    error: item.error ?? null,
  }));

  const correlatedProviders = correlateUsageToProviders(
    baseProviders,
    usageEntries,
    detectedEmails,
  );

  const externalHealthByModel = new Map<string, ExternalHealthResult>();
  const usageOverrideByModel = new Map<string, AccountUsageSnapshot>();
  let externalHealth: ExternalHealthResult[] = [];
  let openRouterHealth: ExternalHealthResult | undefined;
  let openRouterQuota: OpenRouterWeeklyQuotaResult | null = null;

  if (healthChecker && (probeExternalHealth || openRouterWeeklyLimit?.enabled)) {
    if (probeExternalHealth) {
      externalHealth = await healthChecker.probeConfiguredOpenCodeEndpoints(refreshHealth);
      openRouterHealth = externalHealth.find((h) => h.key === "opencode:openrouter");
    }
    if (!openRouterHealth && openRouterWeeklyLimit?.enabled) {
      openRouterHealth = await healthChecker.getOpenRouterHealth(refreshHealth);
      externalHealth = [...externalHealth, openRouterHealth];
    }

    if (openRouterWeeklyLimit?.enabled && openRouterHealth?.openRouter) {
      openRouterQuota = computeOpenRouterWeeklyQuota({
        config: openRouterWeeklyLimit,
        live: openRouterHealth.openRouter,
      });
    }

    const openRouterUsageSnapshot =
      openRouterQuota && openRouterHealth?.openRouter
        ? buildOpenRouterAccountUsage({
            quota: openRouterQuota,
            live: openRouterHealth.openRouter,
          })
        : undefined;

    const bySubProvider = new Map<string, ExternalHealthResult>();
    for (const item of externalHealth) {
      if (item.key.startsWith("opencode:")) {
        bySubProvider.set(item.key.slice("opencode:".length), item);
      }
    }

    for (const provider of correlatedProviders) {
      if (provider.baseProvider !== "opencode") continue;
      for (const model of provider.models) {
        const slashIdx = model.id.indexOf("/");
        if (slashIdx <= 0) continue;
        const sub = model.id.slice(0, slashIdx);
        const subModel = model.id.slice(slashIdx + 1);
        const modelKey = `${provider.providerId}/${model.id}`;

        if (sub === "openrouter" && openRouterUsageSnapshot) {
          usageOverrideByModel.set(modelKey, openRouterUsageSnapshot);
        }

        const endpointHealth = bySubProvider.get(sub);
        if (!endpointHealth) continue;

        if (
          endpointHealth.ok &&
          endpointHealth.kind === "local_llm" &&
          endpointHealth.servedModelIds &&
          endpointHealth.servedModelIds.length > 0 &&
          !endpointHealth.servedModelIds.some((id) => id.toLowerCase() === subModel.toLowerCase())
        ) {
          externalHealthByModel.set(modelKey, {
            ...endpointHealth,
            ok: false,
            detail: `${sub} reachable, but model "${subModel}" is not currently served`,
          });
        } else {
          externalHealthByModel.set(modelKey, endpointHealth);
        }
      }
    }
  }

  if (probeExternalHealth && zaiQuotaChecker) {
    const zaiSnap = await zaiQuotaChecker.getQuota(refreshHealth);
    if (zaiSnap) {
      const zaiUsage = buildZaiAccountUsage(zaiSnap);
      externalHealth = [
        ...externalHealth,
        {
          key: "opencode:zai-coding-plan",
          ok: zaiSnap.ok,
          kind: "none",
          detail: zaiSnap.detail,
          checkedAt: zaiSnap.checkedAt,
        },
      ];
      for (const provider of correlatedProviders) {
        if (provider.baseProvider !== "opencode") continue;
        for (const model of provider.models) {
          if (model.id.startsWith("zai-coding-plan/")) {
            usageOverrideByModel.set(`${provider.providerId}/${model.id}`, zaiUsage);
          }
        }
      }
    }
  }

  return {
    snapshot: {
      fetchedAt: usageRes?.fetchedAt ?? new Date().toISOString(),
      providers: correlatedProviders,
      externalHealth,
      openRouterHealth,
      openRouterQuota,
    },
    resolveCandidates: (modelSpec: string) =>
      matchModelCandidates(
        modelSpec,
        correlatedProviders,
        externalHealthByModel,
        usageOverrideByModel,
      ),
  };
}
