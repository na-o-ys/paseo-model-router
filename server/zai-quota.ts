import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import type { UsageReport, UsageSourceRegistration } from "@getpaseo/plugin/server";
import { z } from "zod";
import type { AccountUsageSnapshot, UsageWindowSnapshot } from "../shared/types";

const DEFAULT_TIMEOUT_MS = 3_000;
const DEFAULT_TTL_MS = 60_000;
const ZAI_QUOTA_URL = "https://api.z.ai/api/monitor/usage/quota/limit";

interface SqliteDatabase {
  prepare(sql: string): { all(...args: string[]): unknown[] };
  close(): void;
}

interface SqliteModule {
  DatabaseSync: new (filePath: string, options: { readOnly: boolean }) => SqliteDatabase;
}

export interface ZaiRawLimit {
  type?: string;
  unit?: number;
  number?: number;
  usage?: number;
  currentValue?: number;
  remaining?: number;
  percentage?: number;
  nextResetTime?: number | null;
}

export interface ZaiQuotaApiResponse {
  code?: number;
  msg?: string;
  success?: boolean;
  data?: {
    level?: string;
    limits?: ZaiRawLimit[];
  };
}

export interface ZaiQuotaSnapshot {
  ok: boolean;
  planLabel?: string;
  windows: UsageWindowSnapshot[];
  details: Array<{ id: string; label: string; value: string }>;
  detail: string;
  checkedAt: number;
}

export interface ZaiQuotaCheckerOptions {
  opencodeDbPath?: string;
  opencodeAuthPath?: string;
  apiUrl?: string;
  fetchFn?: typeof fetch;
  timeoutMs?: number;
  ttlMs?: number;
  nowMs?: () => number;
  env?: NodeJS.ProcessEnv;
}

function getBuiltinSqlite(): SqliteModule | undefined {
  const proc = process as unknown as { getBuiltinModule?: (id: string) => unknown };
  const mod = proc.getBuiltinModule?.("node:sqlite") as Partial<SqliteModule> | undefined;
  return typeof mod?.DatabaseSync === "function" ? (mod as SqliteModule) : undefined;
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

function toneForRemainingPct(remainingPct: number): "ok" | "warning" | "danger" {
  if (remainingPct <= 10) return "danger";
  if (remainingPct <= 25) return "warning";
  return "ok";
}

function describeZaiDuration(unit: number | undefined, num: number | undefined): {
  id: string;
  label: string;
  shortLabel: string;
  durationSeconds?: number;
  summary: boolean;
} {
  const count = typeof num === "number" && num > 0 ? num : 1;
  switch (unit) {
    case 2: // minutes
      return {
        id: `min_${count}`,
        label: `${count}m`,
        shortLabel: `${count}m`,
        durationSeconds: count * 60,
        summary: false,
      };
    case 3: // hours (e.g. unit=3, number=5 -> 5h)
      return {
        id: count === 5 ? "five_hour" : `hour_${count}`,
        label: count === 5 ? "Session (5h)" : `${count}h`,
        shortLabel: `${count}h`,
        durationSeconds: count * 3600,
        summary: true,
      };
    case 4: // days
      return {
        id: count === 7 ? "weekly" : `day_${count}`,
        label: count === 7 ? "Weekly" : `${count}d`,
        shortLabel: count === 7 ? "wk" : `${count}d`,
        durationSeconds: count * 86400,
        summary: count === 7,
      };
    case 5: // months
      return {
        id: `month_${count}`,
        label: count === 1 ? "Monthly" : `${count}mo`,
        shortLabel: "mo",
        durationSeconds: count * 30 * 86400,
        summary: false,
      };
    case 6: // weeks (e.g. unit=6, number=1 -> weekly)
      return {
        id: count === 1 ? "weekly" : `week_${count}`,
        label: count === 1 ? "Weekly" : `${count}w`,
        shortLabel: count === 1 ? "wk" : `${count}w`,
        durationSeconds: count * 7 * 86400,
        summary: true,
      };
    default:
      return {
        id: `limit_${unit ?? "x"}_${count}`,
        label: "Quota",
        shortLabel: "q",
        summary: true,
      };
  }
}

export function parseZaiQuotaResponse(
  payload: ZaiQuotaApiResponse,
  checkedAt = Date.now(),
): ZaiQuotaSnapshot {
  if (payload.success === false || (typeof payload.code === "number" && payload.code !== 200)) {
    return {
      ok: false,
      windows: [],
      details: [],
      detail: `Z.AI quota API error (${payload.code ?? "error"}): ${payload.msg ?? "unknown error"}`,
      checkedAt,
    };
  }

  const rawLimits = payload.data?.limits ?? [];
  const planLabel = payload.data?.level?.trim() || undefined;
  const windows: UsageWindowSnapshot[] = [];
  const details: Array<{ id: string; label: string; value: string }> = [];

  for (const limit of rawLimits) {
    // Only meter credit/token quota windows (skip unrelated non-quota limits if any).
    if (limit.type && !/(CREDIT_LIMIT|TOKENS_LIMIT)/i.test(limit.type)) {
      continue;
    }

    const meta = describeZaiDuration(limit.unit, limit.number);
    let remainingPct: number | null = null;
    let usedPct: number | null = null;

    if (
      typeof limit.usage === "number" &&
      limit.usage > 0 &&
      typeof limit.remaining === "number" &&
      Number.isFinite(limit.remaining)
    ) {
      remainingPct = Math.min(100, Math.max(0, (limit.remaining / limit.usage) * 100));
      usedPct = Math.min(100, Math.max(0, 100 - remainingPct));
    } else if (typeof limit.percentage === "number" && Number.isFinite(limit.percentage)) {
      usedPct = Math.min(100, Math.max(0, limit.percentage));
      remainingPct = Math.min(100, Math.max(0, 100 - usedPct));
    }

    if (remainingPct === null || usedPct === null) continue;

    let resetsAt: string | null = null;
    if (
      typeof limit.nextResetTime === "number" &&
      Number.isFinite(limit.nextResetTime) &&
      limit.nextResetTime > 0
    ) {
      resetsAt = new Date(limit.nextResetTime).toISOString();
    }

    windows.push({
      id: meta.id,
      label: meta.label,
      usedPct,
      remainingPct,
      resetsAt,
      ...(meta.durationSeconds !== undefined ? { durationSeconds: meta.durationSeconds } : {}),
      tone: toneForRemainingPct(remainingPct),
    });

    if (
      typeof limit.usage === "number" &&
      limit.usage > 0 &&
      typeof limit.remaining === "number"
    ) {
      details.push({
        id: `${meta.id}_credits`,
        label: `${meta.label} remaining`,
        value: `${limit.remaining.toLocaleString()} / ${limit.usage.toLocaleString()}`,
      });
    }
  }

  const summaryParts = windows.map(
    (w) => `${w.label} ${(w.remainingPct ?? 0).toFixed(1)}% left`,
  );

  return {
    ok: true,
    planLabel,
    windows,
    details,
    detail:
      summaryParts.length > 0
        ? `Z.AI${planLabel ? ` (${planLabel})` : ""}: ${summaryParts.join(" · ")}`
        : "Z.AI quota reachable",
    checkedAt,
  };
}

export function buildZaiAccountUsage(snapshot: ZaiQuotaSnapshot): AccountUsageSnapshot {
  return {
    sourceId: "zai-coding-plan",
    displayName: "Z.AI Coding Plan",
    status: snapshot.ok ? "available" : "error",
    planLabel: snapshot.planLabel ?? null,
    windows: snapshot.windows,
    balances: [],
    error: snapshot.ok ? null : snapshot.detail,
  };
}

export class ZaiQuotaChecker {
  private cached: ZaiQuotaSnapshot | null = null;
  private readonly opencodeDbPath: string;
  private readonly opencodeAuthPath: string;
  private readonly apiUrl: string;
  private readonly fetchFn: typeof fetch;
  private readonly timeoutMs: number;
  private readonly ttlMs: number;
  private readonly nowMs: () => number;
  private readonly env: NodeJS.ProcessEnv;

  constructor(options: ZaiQuotaCheckerOptions = {}) {
    this.env = options.env ?? process.env;
    const dataHome = this.env.XDG_DATA_HOME?.trim() || path.join(homedir(), ".local", "share");
    const opencodeDir = path.join(dataHome, "opencode");
    this.opencodeDbPath =
      options.opencodeDbPath ?? path.resolve(opencodeDir, this.env.OPENCODE_DB || "opencode.db");
    this.opencodeAuthPath = options.opencodeAuthPath ?? path.join(opencodeDir, "auth.json");
    this.apiUrl = options.apiUrl ?? ZAI_QUOTA_URL;
    this.fetchFn = options.fetchFn ?? fetch;
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.ttlMs = options.ttlMs ?? DEFAULT_TTL_MS;
    this.nowMs = options.nowMs ?? (() => Date.now());
  }

  clearCache(): void {
    this.cached = null;
  }

  private async resolveApiKey(): Promise<string | undefined> {
    // 1. OpenCode v2 SQLite credential table (integration_id = "zai-coding-plan")
    const sqlite = getBuiltinSqlite();
    if (sqlite && existsSync(this.opencodeDbPath)) {
      let db: SqliteDatabase | undefined;
      try {
        db = new sqlite.DatabaseSync(this.opencodeDbPath, { readOnly: true });
        const rows = db
          .prepare(
            "SELECT value FROM credential WHERE integration_id = ? AND (active = 1 OR active IS NULL) ORDER BY active DESC, time_created DESC, id DESC LIMIT 1",
          )
          .all("zai-coding-plan") as Array<{ value?: unknown }>;
        const raw = rows[0]?.value;
        if (typeof raw === "string") {
          const parsed = JSON.parse(raw) as { key?: unknown; apiKey?: unknown; token?: unknown };
          const key =
            (typeof parsed.key === "string" && parsed.key.trim()) ||
            (typeof parsed.apiKey === "string" && parsed.apiKey.trim()) ||
            (typeof parsed.token === "string" && parsed.token.trim()) ||
            "";
          if (key) return key;
        }
      } catch {
        // Ignore DB read issues and fall back to auth.json / env.
      } finally {
        try {
          db?.close();
        } catch {
          // ignore
        }
      }
    }

    // 2. OpenCode v1 auth.json fallback
    if (existsSync(this.opencodeAuthPath)) {
      try {
        const parsed = JSON.parse(await readFile(this.opencodeAuthPath, "utf8")) as Record<
          string,
          { key?: unknown; apiKey?: unknown; token?: unknown }
        >;
        const entry = parsed["zai-coding-plan"];
        const key =
          (typeof entry?.key === "string" && entry.key.trim()) ||
          (typeof entry?.apiKey === "string" && entry.apiKey.trim()) ||
          (typeof entry?.token === "string" && entry.token.trim()) ||
          "";
        if (key) return key;
      } catch {
        // ignore
      }
    }

    // 3. Environment variable fallback
    const envKey = this.env.ZAI_API_KEY?.trim() || this.env.ZHIPU_API_KEY?.trim();
    return envKey || undefined;
  }

  async hasApiKey(): Promise<boolean> {
    return Boolean(await this.resolveApiKey());
  }

  async getQuota(forceRefresh = false): Promise<ZaiQuotaSnapshot | null> {
    const now = this.nowMs();
    if (!forceRefresh && this.cached && now - this.cached.checkedAt < this.ttlMs) {
      return this.cached;
    }

    const apiKey = await this.resolveApiKey();
    if (!apiKey) {
      return null;
    }

    try {
      const response = await fetchWithTimeout(
        this.fetchFn,
        this.apiUrl,
        {
          method: "GET",
          headers: {
            Authorization: `Bearer ${apiKey}`,
            Accept: "application/json",
            "User-Agent": "paseo-model-router/0.1",
          },
        },
        this.timeoutMs,
      );

      if (response.status === 401 || response.status === 403) {
        const snap: ZaiQuotaSnapshot = {
          ok: false,
          windows: [],
          details: [],
          detail: `Z.AI rejected credentials (HTTP ${response.status})`,
          checkedAt: now,
        };
        this.cached = snap;
        return snap;
      }

      if (!response.ok) {
        const snap: ZaiQuotaSnapshot = {
          ok: false,
          windows: [],
          details: [],
          detail: `Z.AI quota endpoint returned HTTP ${response.status}`,
          checkedAt: now,
        };
        this.cached = snap;
        return snap;
      }

      const payload = (await response.json()) as ZaiQuotaApiResponse;
      const snap = parseZaiQuotaResponse(payload, now);
      this.cached = snap;
      return snap;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      const snap: ZaiQuotaSnapshot = {
        ok: false,
        windows: [],
        details: [],
        detail: `Z.AI quota probe failed: ${message}`,
        checkedAt: now,
      };
      this.cached = snap;
      return snap;
    }
  }
}

const zaiUsageInputSchema = z.object({
  source: z.literal("opencode"),
});

export function createZaiUsageSource(checker: ZaiQuotaChecker): UsageSourceRegistration {
  return {
    id: "zai-coding-plan",
    label: "Z.AI Coding Plan",
    providers: ["opencode"],
    input: zaiUsageInputSchema,
    async discover(scope) {
      if (scope.kind === "session") {
        if (scope.provider !== "opencode" || !scope.model?.startsWith("zai-coding-plan/")) {
          return [];
        }
      }

      const hasKey = await checker.hasApiKey();
      if (!hasKey) return [];

      return [
        {
          key: "zai-coding-plan-default",
          label: "Z.AI Coding Plan",
          harness: "OpenCode",
          provider: "opencode",
          input: { source: "opencode" },
        },
      ];
    },
    async fetch(): Promise<UsageReport> {
      const snap = await checker.getQuota(true);
      if (!snap) {
        return {
          status: "unavailable",
          problem: { kind: "no_quota", detail: "Z.AI Coding Plan API key not found locally" },
        };
      }
      if (!snap.ok) {
        return {
          status: "error",
          error: snap.detail,
        };
      }

      return {
        status: "available",
        ...(snap.planLabel ? { planLabel: snap.planLabel } : {}),
        windows: snap.windows.map((w) => ({
          id: w.id,
          label: w.label,
          shortLabel: w.id === "five_hour" ? "5h" : w.id === "weekly" ? "wk" : w.id,
          summary: w.id === "five_hour" || w.id === "weekly",
          usedPct: w.usedPct ?? null,
          remainingPct: w.remainingPct ?? null,
          resetsAt: w.resetsAt ?? null,
          ...(w.durationSeconds !== undefined ? { durationSeconds: w.durationSeconds } : {}),
          tone: w.tone,
        })),
        details: snap.details,
      };
    },
  };
}
