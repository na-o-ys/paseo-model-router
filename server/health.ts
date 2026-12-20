import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import type { OpenRouterLiveUsageData } from "./openrouter-limit";

export interface ExternalHealthResult {
  key: string;
  ok: boolean;
  kind: "openrouter" | "local_llm" | "none";
  detail: string;
  remainingUsd?: number;
  openRouter?: OpenRouterLiveUsageData;
  servedModelIds?: string[];
  checkedAt: number;
}

interface OpenCodeProviderConfig {
  name?: string;
  options?: {
    baseURL?: string;
    apiKey?: string;
    headers?: Record<string, string>;
  };
  models?: Record<string, unknown>;
}

interface OpenCodeConfig {
  provider?: Record<string, OpenCodeProviderConfig>;
}

export interface HealthProbeOptions {
  opencodeConfigPath?: string;
  fetchFn?: typeof fetch;
  timeoutMs?: number;
  nowMs?: () => number;
  localTtlMs?: number;
  openRouterTtlMs?: number;
}

const DEFAULT_TIMEOUT_MS = 2_500;
const DEFAULT_LOCAL_TTL_MS = 30_000;
const DEFAULT_OPENROUTER_TTL_MS = 60_000;

async function resolveConfigValue(raw: string | undefined): Promise<string | undefined> {
  if (typeof raw !== "string") return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;

  const fileMatch = trimmed.match(/^\{file:(.+)\}$/);
  if (fileMatch) {
    const target = fileMatch[1].startsWith("~/")
      ? path.join(homedir(), fileMatch[1].slice(2))
      : fileMatch[1];
    try {
      return (await readFile(target, "utf8")).trim();
    } catch {
      return undefined;
    }
  }

  const envMatch = trimmed.match(/^\{env:([A-Za-z_][A-Za-z0-9_]*)\}$/);
  if (envMatch) {
    return process.env[envMatch[1]]?.trim() || undefined;
  }

  return trimmed;
}

async function fetchWithTimeout(
  fetchFn: typeof fetch,
  url: string,
  init: RequestInit,
  timeoutMs: number,
): Promise<Response> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetchFn(url, { ...init, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

export class ExternalHealthChecker {
  private readonly cache = new Map<string, ExternalHealthResult>();
  private readonly opencodeConfigPath: string;
  private readonly fetchFn: typeof fetch;
  private readonly timeoutMs: number;
  private readonly nowMs: () => number;
  private readonly localTtlMs: number;
  private readonly openRouterTtlMs: number;

  constructor(options: HealthProbeOptions = {}) {
    const configDir =
      process.env.OPENCODE_CONFIG_DIR?.trim() || path.join(homedir(), ".config", "opencode");
    this.opencodeConfigPath = options.opencodeConfigPath ?? path.join(configDir, "opencode.json");
    this.fetchFn = options.fetchFn ?? fetch;
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.nowMs = options.nowMs ?? (() => Date.now());
    this.localTtlMs = options.localTtlMs ?? DEFAULT_LOCAL_TTL_MS;
    this.openRouterTtlMs = options.openRouterTtlMs ?? DEFAULT_OPENROUTER_TTL_MS;
  }

  clearCache(): void {
    this.cache.clear();
  }

  listCached(): ExternalHealthResult[] {
    return [...this.cache.values()];
  }

  private async readOpenCodeConfig(): Promise<OpenCodeConfig | null> {
    try {
      const raw = await readFile(this.opencodeConfigPath, "utf8");
      const parsed = JSON.parse(raw) as OpenCodeConfig;
      return parsed && typeof parsed === "object" ? parsed : null;
    } catch {
      return null;
    }
  }

  async checkOpenCodeModel(
    modelId: string,
    forceRefresh = false,
  ): Promise<ExternalHealthResult | undefined> {
    const slashIdx = modelId.indexOf("/");
    if (slashIdx <= 0) return undefined;

    const subProvider = modelId.slice(0, slashIdx);
    const subModelId = modelId.slice(slashIdx + 1);

    if (subProvider === "openrouter") {
      return this.checkOpenRouter(forceRefresh);
    }

    const config = await this.readOpenCodeConfig();
    const providerCfg = config?.provider?.[subProvider];
    const baseURL = providerCfg?.options?.baseURL?.trim();
    if (!baseURL) {
      return undefined;
    }

    const endpointHealth = await this.checkOpenAiCompatibleEndpoint(
      subProvider,
      baseURL,
      providerCfg?.options,
      forceRefresh,
    );

    if (!endpointHealth.ok) {
      return endpointHealth;
    }

    if (endpointHealth.servedModelIds && endpointHealth.servedModelIds.length > 0) {
      const normalizedSub = subModelId.toLowerCase();
      const served = endpointHealth.servedModelIds.some(
        (id) => id.toLowerCase() === normalizedSub,
      );
      if (!served) {
        return {
          ...endpointHealth,
          ok: false,
          detail: `${subProvider} reachable, but model "${subModelId}" is not listed in /models`,
        };
      }
    }

    return endpointHealth;
  }

  async probeConfiguredOpenCodeEndpoints(forceRefresh = false): Promise<ExternalHealthResult[]> {
    const config = await this.readOpenCodeConfig();
    if (!config?.provider) return [];

    const tasks: Array<Promise<ExternalHealthResult | undefined>> = [];
    for (const [subProvider, providerCfg] of Object.entries(config.provider)) {
      if (subProvider === "openrouter") {
        tasks.push(this.checkOpenRouter(forceRefresh));
      } else if (providerCfg?.options?.baseURL?.trim()) {
        tasks.push(
          this.checkOpenAiCompatibleEndpoint(
            subProvider,
            providerCfg.options.baseURL.trim(),
            providerCfg.options,
            forceRefresh,
          ),
        );
      }
    }

    const results = await Promise.all(tasks);
    return results.filter((entry): entry is ExternalHealthResult => Boolean(entry));
  }

  async hasOpenRouterKey(): Promise<boolean> {
    const config = await this.readOpenCodeConfig();
    const rawKey = config?.provider?.openrouter?.options?.apiKey ?? process.env.OPENROUTER_API_KEY;
    const apiKey = await resolveConfigValue(rawKey);
    return Boolean(apiKey);
  }

  async getOpenRouterHealth(forceRefresh = false): Promise<ExternalHealthResult> {
    return this.checkOpenRouter(forceRefresh);
  }

  private async checkOpenRouter(forceRefresh: boolean): Promise<ExternalHealthResult> {
    const cacheKey = "opencode:openrouter";
    const now = this.nowMs();
    const cached = this.cache.get(cacheKey);
    if (!forceRefresh && cached && now - cached.checkedAt < this.openRouterTtlMs) {
      return cached;
    }

    const config = await this.readOpenCodeConfig();
    const rawKey = config?.provider?.openrouter?.options?.apiKey ?? process.env.OPENROUTER_API_KEY;
    const apiKey = await resolveConfigValue(rawKey);
    if (!apiKey) {
      const result: ExternalHealthResult = {
        key: cacheKey,
        ok: true,
        kind: "none",
        detail: "OpenRouter API key not found locally (skipping balance check)",
        checkedAt: now,
      };
      this.cache.set(cacheKey, result);
      return result;
    }

    const headers = {
      Authorization: `Bearer ${apiKey}`,
      "User-Agent": "paseo-model-router/0.1",
    };

    try {
      const keyRes = await fetchWithTimeout(
        this.fetchFn,
        "https://openrouter.ai/api/v1/key",
        { method: "GET", headers },
        this.timeoutMs,
      );

      if (keyRes.status === 401 || keyRes.status === 402 || keyRes.status === 403) {
        const result: ExternalHealthResult = {
          key: cacheKey,
          ok: false,
          kind: "openrouter",
          detail: `OpenRouter rejected credentials/credits (HTTP ${keyRes.status})`,
          checkedAt: now,
        };
        this.cache.set(cacheKey, result);
        return result;
      }

      if (keyRes.ok) {
        const payload = (await keyRes.json()) as {
          data?: {
            usage?: number | null;
            usage_weekly?: number | null;
            limit?: number | null;
            limit_remaining?: number | null;
            budgets?: Array<{
              reset_interval?: string | null;
              limit_usd?: number | null;
              remaining_usd?: number | null;
              resets_at?: string | null;
            }>;
            effective_budget?: {
              reset_interval?: string | null;
              limit_usd?: number | null;
              remaining_usd?: number | null;
              resets_at?: string | null;
            } | null;
          };
        };

        const data = payload?.data;
        if (
          data &&
          typeof data === "object" &&
          (typeof data.usage === "number" ||
            typeof data.limit_remaining === "number" ||
            typeof data.usage_weekly === "number")
        ) {
          const totalUsageUsd =
            typeof data.usage === "number" && Number.isFinite(data.usage) ? data.usage : undefined;
          const usageWeeklyUsd =
            typeof data.usage_weekly === "number" && Number.isFinite(data.usage_weekly)
              ? data.usage_weekly
              : undefined;
          const limitRemaining =
            typeof data.limit_remaining === "number" && Number.isFinite(data.limit_remaining)
              ? data.limit_remaining
              : undefined;
          const weeklyBudget =
            data.budgets?.find((b) => b.reset_interval === "weekly") ??
            (data.effective_budget?.reset_interval === "weekly" ? data.effective_budget : undefined);
          const effectiveRemaining =
            typeof data.effective_budget?.remaining_usd === "number" &&
            Number.isFinite(data.effective_budget.remaining_usd)
              ? data.effective_budget.remaining_usd
              : undefined;

          const remainingUsd =
            limitRemaining !== undefined
              ? limitRemaining
              : effectiveRemaining !== undefined
                ? effectiveRemaining
                : undefined;

          const creditsExhausted = remainingUsd !== undefined && remainingUsd <= 0.001;
          const effectiveBudgetExhausted =
            effectiveRemaining !== undefined && effectiveRemaining <= 0.001;
          const ok = !creditsExhausted && !effectiveBudgetExhausted;

          const openRouter: OpenRouterLiveUsageData = {
            ...(totalUsageUsd !== undefined ? { totalUsageUsd } : {}),
            ...(remainingUsd !== undefined ? { remainingCreditsUsd: remainingUsd } : {}),
            ...(usageWeeklyUsd !== undefined ? { usageWeeklyUsd } : {}),
            ...(weeklyBudget?.resets_at ? { serverWeeklyResetsAt: weeklyBudget.resets_at } : {}),
            ...(typeof weeklyBudget?.limit_usd === "number"
              ? { serverWeeklyLimitUsd: weeklyBudget.limit_usd }
              : {}),
            ...(typeof weeklyBudget?.remaining_usd === "number"
              ? { serverWeeklyRemainingUsd: weeklyBudget.remaining_usd }
              : {}),
          };

          const parts: string[] = [];
          if (remainingUsd !== undefined) {
            parts.push(`balance $${Math.max(0, remainingUsd).toFixed(2)}`);
          }
          if (totalUsageUsd !== undefined) {
            parts.push(`total spent $${totalUsageUsd.toFixed(2)}`);
          }
          if (usageWeeklyUsd !== undefined) {
            parts.push(`API weekly $${usageWeeklyUsd.toFixed(2)}`);
          }

          const result: ExternalHealthResult = {
            key: cacheKey,
            ok,
            kind: "openrouter",
            ...(remainingUsd !== undefined ? { remainingUsd } : {}),
            openRouter,
            detail: ok
              ? `OpenRouter ${parts.join(" · ") || "reachable"}`
              : `OpenRouter exhausted (${parts.join(" · ") || "no balance"})`,
            checkedAt: now,
          };
          this.cache.set(cacheKey, result);
          return result;
        }
      }

      // Fallback to /api/v1/credits if /api/v1/key did not return usable key data.
      const response = await fetchWithTimeout(
        this.fetchFn,
        "https://openrouter.ai/api/v1/credits",
        { method: "GET", headers },
        this.timeoutMs,
      );

      if (response.status === 401 || response.status === 402 || response.status === 403) {
        const result: ExternalHealthResult = {
          key: cacheKey,
          ok: false,
          kind: "openrouter",
          detail: `OpenRouter rejected credentials/credits (HTTP ${response.status})`,
          checkedAt: now,
        };
        this.cache.set(cacheKey, result);
        return result;
      }

      if (!response.ok) {
        const result: ExternalHealthResult = {
          key: cacheKey,
          ok: true,
          kind: "openrouter",
          detail: `OpenRouter credits check returned HTTP ${response.status} (allowing)`,
          checkedAt: now,
        };
        this.cache.set(cacheKey, result);
        return result;
      }

      const payload = (await response.json()) as {
        data?: { total_credits?: number; total_usage?: number };
      };
      const totalCredits = Number(payload?.data?.total_credits);
      const totalUsage = Number(payload?.data?.total_usage);

      if (Number.isFinite(totalCredits) && Number.isFinite(totalUsage)) {
        const remaining = totalCredits - totalUsage;
        const ok = remaining > 0.001;
        const result: ExternalHealthResult = {
          key: cacheKey,
          ok,
          kind: "openrouter",
          remainingUsd: remaining,
          openRouter: {
            totalUsageUsd: totalUsage,
            remainingCreditsUsd: remaining,
          },
          detail: ok
            ? `OpenRouter balance $${remaining.toFixed(2)} · total spent $${totalUsage.toFixed(2)}`
            : `OpenRouter balance exhausted ($${Math.max(0, remaining).toFixed(2)} remaining)`,
          checkedAt: now,
        };
        this.cache.set(cacheKey, result);
        return result;
      }

      const result: ExternalHealthResult = {
        key: cacheKey,
        ok: true,
        kind: "openrouter",
        detail: "OpenRouter response parsed without numeric balance",
        checkedAt: now,
      };
      this.cache.set(cacheKey, result);
      return result;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      const result: ExternalHealthResult = {
        key: cacheKey,
        ok: false,
        kind: "openrouter",
        detail: `OpenRouter probe failed: ${message}`,
        checkedAt: now,
      };
      this.cache.set(cacheKey, result);
      return result;
    }
  }

  private async checkOpenAiCompatibleEndpoint(
    subProvider: string,
    baseURL: string,
    options: OpenCodeProviderConfig["options"],
    forceRefresh: boolean,
  ): Promise<ExternalHealthResult> {
    const cacheKey = `opencode:${subProvider}`;
    const now = this.nowMs();
    const cached = this.cache.get(cacheKey);
    if (!forceRefresh && cached && now - cached.checkedAt < this.localTtlMs) {
      return cached;
    }

    const headers: Record<string, string> = {
      "User-Agent": "paseo-model-router/0.1",
    };

    if (options?.headers) {
      for (const [k, v] of Object.entries(options.headers)) {
        const resolved = await resolveConfigValue(v);
        if (resolved !== undefined) {
          headers[k] = resolved;
        }
      }
    }

    const apiKey = await resolveConfigValue(options?.apiKey);
    if (apiKey) {
      headers.Authorization = `Bearer ${apiKey}`;
    }

    const url = `${baseURL.replace(/\/+$/, "")}/models`;

    try {
      const response = await fetchWithTimeout(
        this.fetchFn,
        url,
        {
          method: "GET",
          headers,
        },
        this.timeoutMs,
      );

      if (!response.ok) {
        const result: ExternalHealthResult = {
          key: cacheKey,
          ok: false,
          kind: "local_llm",
          detail: `${subProvider} (${baseURL}) returned HTTP ${response.status}`,
          checkedAt: now,
        };
        this.cache.set(cacheKey, result);
        return result;
      }

      let servedModelIds: string[] | undefined;
      try {
        const payload = (await response.json()) as { data?: Array<{ id?: string }> };
        if (Array.isArray(payload?.data)) {
          servedModelIds = payload.data
            .map((m) => (typeof m?.id === "string" ? m.id : ""))
            .filter((id) => id.length > 0);
        }
      } catch {
        // Non-JSON /models body is still reachable.
      }

      const result: ExternalHealthResult = {
        key: cacheKey,
        ok: true,
        kind: "local_llm",
        servedModelIds,
        detail: servedModelIds
          ? `${subProvider} reachable (${servedModelIds.length} models)`
          : `${subProvider} reachable`,
        checkedAt: now,
      };
      this.cache.set(cacheKey, result);
      return result;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      const result: ExternalHealthResult = {
        key: cacheKey,
        ok: false,
        kind: "local_llm",
        detail: `${subProvider} (${baseURL}) unreachable: ${message}`,
        checkedAt: now,
      };
      this.cache.set(cacheKey, result);
      return result;
    }
  }
}
