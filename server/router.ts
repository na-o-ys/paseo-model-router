import {
  FALLBACK_TOKEN,
  resolveOvertakeMode,
  type CategoryRule,
  type RoutingSettings,
} from "../shared/settings";
import type {
  AccountUsageSnapshot,
  CandidateEvaluation,
  CategorySource,
  ProviderModelCandidate,
  RouteDecision,
  UsageWindowSnapshot,
} from "../shared/types";

const DEFAULT_WEEK_SECONDS = 7 * 24 * 3600;
const SHORT_WINDOW_MAX_SECONDS = 24 * 3600;
const MIN_HOURS_FOR_URGENCY = 0.25;

interface EvaluatedAccount {
  candidate: ProviderModelCandidate;
  evaluation: CandidateEvaluation;
  priorityIndex: number;
}

function getRemainingPct(window: UsageWindowSnapshot): number | null {
  if (typeof window.remainingPct === "number" && Number.isFinite(window.remainingPct)) {
    return window.remainingPct;
  }
  if (typeof window.usedPct === "number" && Number.isFinite(window.usedPct)) {
    return Math.max(0, Math.min(100, 100 - window.usedPct));
  }
  return null;
}

function isShortWindow(window: UsageWindowSnapshot): boolean {
  if (typeof window.durationSeconds === "number" && window.durationSeconds > 0) {
    return window.durationSeconds <= SHORT_WINDOW_MAX_SECONDS;
  }
  return /(5h|five_hour|session|hourly|daily)/i.test(window.id) || /\b5h\b|session/i.test(window.label);
}

function isWeeklyWindow(window: UsageWindowSnapshot): boolean {
  if (typeof window.durationSeconds === "number" && window.durationSeconds > SHORT_WINDOW_MAX_SECONDS) {
    return true;
  }
  return /(weekly|seven_day|7d)/i.test(window.id) || /weekly/i.test(window.label);
}

export function selectApplicableWindows(
  baseProvider: string,
  modelId: string,
  windows: readonly UsageWindowSnapshot[],
): UsageWindowSnapshot[] {
  const normalizedProvider = baseProvider.toLowerCase();
  const normalizedModel = modelId.toLowerCase();

  if (normalizedProvider === "antigravity") {
    const isGemini = normalizedModel.startsWith("gemini");
    return windows.filter((window) => {
      const id = window.id.toLowerCase();
      if (isGemini) {
        return id.startsWith("gemini") || (!id.startsWith("3p") && !/claude|gpt/i.test(window.label));
      }
      return id.startsWith("3p") || /claude|gpt/i.test(window.label);
    });
  }

  if (normalizedProvider === "claude") {
    return windows.filter((window) => {
      const id = window.id.toLowerCase();
      if (id === "five_hour" || id === "weekly" || id === "seven_day") {
        return true;
      }
      const modelMatch = id.match(/^weekly_model_([a-z0-9_]+)$/);
      if (modelMatch) {
        const token = modelMatch[1].replace(/_/g, "");
        return normalizedModel.replace(/[^a-z0-9]/g, "").includes(token);
      }
      // Exclude surface-scoped or unrelated model-scoped windows
      if (id.startsWith("weekly_model_") || id.startsWith("weekly_surface_")) {
        return false;
      }
      return true;
    });
  }

  return [...windows];
}

function evaluateUsage(
  baseProvider: string,
  modelId: string,
  usage: AccountUsageSnapshot | undefined,
  settings: RoutingSettings,
  nowMs: number,
): {
  eligible: boolean;
  hasWeeklyWindow: boolean;
  remainingPct?: number;
  remainingWeekPct?: number;
  hoursUntilReset?: number;
  hasPaceHeadroom?: boolean;
  burnUrgency?: number;
  paceMargin?: number;
  reason: string;
} {
  if (!usage) {
    return {
      eligible: true,
      hasWeeklyWindow: false,
      reason: "no quota window (eligible)",
    };
  }

  if (
    usage.status === "not_fetched" ||
    (usage.status === "unavailable" &&
      usage.windows.length === 0 &&
      /not fetched/i.test(usage.error ?? ""))
  ) {
    return {
      eligible: true,
      hasWeeklyWindow: false,
      reason: "usage not fetched yet (eligible)",
    };
  }

  if (usage.status === "unavailable" || usage.status === "error") {
    return {
      eligible: false,
      hasWeeklyWindow: false,
      reason: `usage ${usage.status}${usage.error ? `: ${usage.error}` : ""}`,
    };
  }

  const applicable = selectApplicableWindows(baseProvider, modelId, usage.windows);

  // Check exhaustion across all applicable windows (both short/5h and weekly).
  for (const window of applicable) {
    const remaining = getRemainingPct(window);
    if (remaining !== null && remaining <= settings.minRemainingPct) {
      return {
        eligible: false,
        hasWeeklyWindow: isWeeklyWindow(window),
        remainingPct: remaining,
        reason: `${window.label || window.id} exhausted (${remaining.toFixed(1)}% left)`,
      };
    }
  }

  const weeklyWindows = applicable.filter(isWeeklyWindow);
  if (weeklyWindows.length === 0) {
    const shortWin = applicable.find(isShortWindow);
    const shortRem = shortWin ? getRemainingPct(shortWin) : null;
    return {
      eligible: true,
      hasWeeklyWindow: false,
      ...(shortRem !== null ? { remainingPct: shortRem } : {}),
      reason: shortRem !== null ? `eligible (short window ${shortRem.toFixed(1)}% left)` : "eligible",
    };
  }

  // Evaluate each applicable weekly window and take the most constraining one.
  let binding:
    | {
        windowLabel: string;
        remainingPct: number;
        remainingWeekPct: number;
        hoursUntilReset: number;
        hasPaceHeadroom: boolean;
        isDrainWindow: boolean;
        burnUrgency: number;
        paceMargin: number;
      }
    | undefined;

  for (const window of weeklyWindows) {
    const remainingPct = getRemainingPct(window);
    if (remainingPct === null) continue;

    const durationSec =
      typeof window.durationSeconds === "number" && window.durationSeconds > 0
        ? window.durationSeconds
        : DEFAULT_WEEK_SECONDS;

    let hoursUntilReset = durationSec / 3600;
    let remainingWeekPct = 50;
    let hasKnownReset = false;

    if (window.resetsAt) {
      const parsed = Date.parse(window.resetsAt);
      if (Number.isFinite(parsed)) {
        const msUntilReset = Math.max(0, parsed - nowMs);
        hoursUntilReset = msUntilReset / 3_600_000;
        remainingWeekPct = Math.min(100, Math.max(0, (msUntilReset / (durationSec * 1000)) * 100));
        hasKnownReset = true;
      }
    } else if (remainingPct >= 100) {
      // Untouched window (e.g. 0% used, reset timer not started yet).
      hoursUntilReset = durationSec / 3600;
      remainingWeekPct = 100;
    }

    const paceMargin = remainingPct - remainingWeekPct;
    const isDrainWindow =
      hasKnownReset && settings.drainHours > 0 && hoursUntilReset <= settings.drainHours;
    const hasPaceHeadroom =
      remainingPct >= 100 || paceMargin >= settings.paceBufferPct || isDrainWindow;
    const burnUrgency =
      remainingPct /
      Math.pow(Math.max(hoursUntilReset, MIN_HOURS_FOR_URGENCY), settings.deadlineWeightAlpha);

    const candidateMetrics = {
      windowLabel: window.label || window.id,
      remainingPct,
      remainingWeekPct,
      hoursUntilReset,
      hasPaceHeadroom,
      isDrainWindow,
      burnUrgency,
      paceMargin,
    };

    if (
      !binding ||
      candidateMetrics.paceMargin < binding.paceMargin ||
      (candidateMetrics.paceMargin === binding.paceMargin &&
        candidateMetrics.remainingPct < binding.remainingPct)
    ) {
      binding = candidateMetrics;
    }
  }

  if (!binding) {
    return {
      eligible: true,
      hasWeeklyWindow: false,
      reason: "eligible (weekly window without percentage)",
    };
  }

  return {
    eligible: true,
    hasWeeklyWindow: true,
    remainingPct: binding.remainingPct,
    remainingWeekPct: binding.remainingWeekPct,
    hoursUntilReset: binding.hoursUntilReset,
    hasPaceHeadroom: binding.hasPaceHeadroom,
    burnUrgency: binding.burnUrgency,
    paceMargin: binding.paceMargin,
    reason: binding.hasPaceHeadroom
      ? binding.isDrainWindow && binding.paceMargin < settings.paceBufferPct
        ? `${binding.windowLabel} ${binding.remainingPct.toFixed(1)}% left (resets in ${binding.hoursUntilReset.toFixed(1)}h <= ${settings.drainHours}h drain window)`
        : `${binding.windowLabel} ${binding.remainingPct.toFixed(1)}% left >= ${binding.remainingWeekPct.toFixed(1)}% week left (headroom, score ${binding.burnUrgency.toFixed(3)})`
      : `${binding.windowLabel} ${binding.remainingPct.toFixed(1)}% left < ${binding.remainingWeekPct.toFixed(1)}% week left (over-pace)`,
  };
}

function evaluateCandidate(
  requestedModel: string,
  tier: "main" | "fallback",
  candidate: ProviderModelCandidate,
  settings: RoutingSettings,
  nowMs: number,
  priorityIndex: number,
): EvaluatedAccount {
  if (!candidate.available) {
    return {
      candidate,
      priorityIndex,
      evaluation: {
        requestedModel,
        tier,
        providerId: candidate.providerId,
        modelId: candidate.modelId,
        accountLabel: candidate.accountLabel,
        eligible: false,
        hasWeeklyWindow: false,
        reason: candidate.unavailableReason || "provider unavailable",
      },
    };
  }

  if (candidate.externalHealth && !candidate.externalHealth.ok) {
    return {
      candidate,
      priorityIndex,
      evaluation: {
        requestedModel,
        tier,
        providerId: candidate.providerId,
        modelId: candidate.modelId,
        accountLabel: candidate.accountLabel,
        eligible: false,
        hasWeeklyWindow: false,
        reason: candidate.externalHealth.detail,
      },
    };
  }

  const usageEval = evaluateUsage(
    candidate.baseProvider,
    candidate.modelId,
    candidate.usage,
    settings,
    nowMs,
  );

  return {
    candidate,
    priorityIndex,
    evaluation: {
      requestedModel,
      tier,
      providerId: candidate.providerId,
      modelId: candidate.modelId,
      accountLabel: candidate.accountLabel,
      ...usageEval,
    },
  };
}

function compareAccountsForSameModel(a: EvaluatedAccount, b: EvaluatedAccount): number {
  const aWeekly = a.evaluation.hasWeeklyWindow;
  const bWeekly = b.evaluation.hasWeeklyWindow;

  if (aWeekly && bWeekly) {
    const aUrgency = a.evaluation.burnUrgency ?? 0;
    const bUrgency = b.evaluation.burnUrgency ?? 0;
    if (Math.abs(aUrgency - bUrgency) > 1e-6) {
      return bUrgency - aUrgency;
    }
    const aRem = a.evaluation.remainingPct ?? 0;
    const bRem = b.evaluation.remainingPct ?? 0;
    if (Math.abs(aRem - bRem) > 1e-6) {
      return bRem - aRem;
    }
  } else if (aWeekly !== bWeekly) {
    // Prefer an account with a tracked expiring weekly budget over an untracked one so quota isn't wasted.
    return aWeekly ? -1 : 1;
  }

  return a.candidate.providerId.localeCompare(b.candidate.providerId);
}

function pickBestAccount(accounts: EvaluatedAccount[]): EvaluatedAccount | undefined {
  if (accounts.length === 0) return undefined;
  return [...accounts].sort(compareAccountsForSameModel)[0];
}

function buildRoutedResult(
  chosen: EvaluatedAccount,
  category: string,
  categorySource: CategorySource,
  evaluations: CandidateEvaluation[],
  summaryPrefix: string,
): RouteDecision {
  const acct = chosen.candidate.accountLabel ? ` (${chosen.candidate.accountLabel})` : "";
  return {
    status: "routed",
    category,
    categorySource,
    selected: {
      providerId: chosen.candidate.providerId,
      baseProvider: chosen.candidate.baseProvider,
      providerLabel: chosen.candidate.providerLabel,
      modelId: chosen.candidate.modelId,
      modelName: chosen.candidate.modelName,
      accountLabel: chosen.candidate.accountLabel,
      defaultModeId: chosen.candidate.defaultModeId,
      modeIds: chosen.candidate.modeIds,
      thinkingOptionIds: chosen.candidate.thinkingOptionIds,
    },
    reason: `${summaryPrefix}: ${chosen.candidate.providerId}/${chosen.candidate.modelId}${acct} — ${chosen.evaluation.reason}`,
    evaluations,
  };
}

function selectWithinTier(
  groupedByModel: EvaluatedAccount[][],
  allowLowerModelOvertake: boolean,
): { chosen: EvaluatedAccount; mode: "headroom" | "direct" | "overtake" | "priority_overpace" } | undefined {
  let sawEarlierEligibleWeekly = false;

  // Pass 1: priority order, picking the first model with weekly pace headroom,
  // or a non-weekly model if no higher-priority weekly model is eligible.
  for (const group of groupedByModel) {
    const eligible = group.filter((item) => item.evaluation.eligible);
    if (eligible.length === 0) continue;

    const weeklyEligible = eligible.filter((item) => item.evaluation.hasWeeklyWindow);
    if (weeklyEligible.length > 0) {
      const withHeadroom = weeklyEligible.filter((item) => item.evaluation.hasPaceHeadroom);
      if (withHeadroom.length > 0) {
        const best = pickBestAccount(withHeadroom);
        if (best) return { chosen: best, mode: "headroom" };
      }
      sawEarlierEligibleWeekly = true;
    } else if (!sawEarlierEligibleWeekly) {
      // Non-weekly model (e.g. OpenCode z.ai / OpenRouter / local LLM) is the highest-priority eligible model.
      const best = pickBestAccount(eligible);
      if (best) return { chosen: best, mode: "direct" };
    }
  }

  // Pass 2: no weekly model had pace headroom.
  const allEligible = groupedByModel.flatMap((group) => group.filter((item) => item.evaluation.eligible));
  if (allEligible.length === 0) return undefined;

  if (allowLowerModelOvertake) {
    const weeklyEligible = allEligible.filter((item) => item.evaluation.hasWeeklyWindow);
    if (weeklyEligible.length > 0) {
      const sorted = [...weeklyEligible].sort((a, b) => {
        const aMargin = a.evaluation.paceMargin ?? -Infinity;
        const bMargin = b.evaluation.paceMargin ?? -Infinity;
        if (Math.abs(aMargin - bMargin) > 1e-6) {
          return bMargin - aMargin;
        }
        if (a.priorityIndex !== b.priorityIndex) {
          return a.priorityIndex - b.priorityIndex;
        }
        return compareAccountsForSameModel(a, b);
      });
      return { chosen: sorted[0], mode: "overtake" };
    }
  }

  // Default (allowLowerModelOvertake === false): highest-priority eligible model, best account within it.
  for (const group of groupedByModel) {
    const eligible = group.filter((item) => item.evaluation.eligible);
    if (eligible.length === 0) continue;
    const best = pickBestAccount(eligible);
    if (best) return { chosen: best, mode: "priority_overpace" };
  }

  return undefined;
}

export interface RouteOptions {
  settings: RoutingSettings;
  categoryName: string;
  categorySource: CategorySource;
  resolveCandidates(modelSpec: string): ProviderModelCandidate[];
  nowMs?: number;
}

export function routeForCategory(options: RouteOptions): RouteDecision {
  const { settings, categoryName, categorySource, resolveCandidates } = options;
  const nowMs = options.nowMs ?? Date.now();

  const categoryRule: CategoryRule | undefined = settings.categories.find(
    (entry) => entry.name.toLowerCase() === categoryName.toLowerCase(),
  );

  if (!categoryRule) {
    return {
      status: "bypass",
      category: categoryName,
      categorySource,
      reason: `Category "${categoryName}" is not defined in settings; skipping auto-route.`,
      evaluations: [],
    };
  }

  const mainSpecs = categoryRule.models
    .map((m) => m.trim())
    .filter((m) => m.length > 0 && m.toLowerCase() !== FALLBACK_TOKEN);
  const usesFallback =
    categoryRule.useFallback ||
    categoryRule.models.some((m) => m.trim().toLowerCase() === FALLBACK_TOKEN);
  const fallbackSpecs = usesFallback
    ? settings.fallback.map((m) => m.trim()).filter((m) => m.length > 0)
    : [];

  const evaluations: CandidateEvaluation[] = [];

  const evaluateSpecs = (specs: string[], tier: "main" | "fallback"): EvaluatedAccount[][] => {
    return specs.map((spec, index) => {
      const matched = resolveCandidates(spec);
      if (matched.length === 0) {
        evaluations.push({
          requestedModel: spec,
          tier,
          eligible: false,
          hasWeeklyWindow: false,
          reason: "no matching enabled/available provider model",
        });
        return [];
      }
      const evaluated = matched.map((candidate) =>
        evaluateCandidate(spec, tier, candidate, settings, nowMs, index),
      );
      for (const item of evaluated) {
        evaluations.push(item.evaluation);
      }
      return evaluated;
    });
  };

  const mainGroups = evaluateSpecs(mainSpecs, "main");
  const mainResult = selectWithinTier(mainGroups, false);

  // If main tier has a model with pace headroom or direct non-weekly #1, select immediately.
  if (mainResult && (mainResult.mode === "headroom" || mainResult.mode === "direct")) {
    const label =
      mainResult.mode === "headroom"
        ? `[${categoryRule.name}] pace-headroom match`
        : `[${categoryRule.name}] priority match`;
    return buildRoutedResult(mainResult.chosen, categoryRule.name, categorySource, evaluations, label);
  }

  const overtakeMode = resolveOvertakeMode(settings);

  // Main tier had eligible models, all over-pace.
  if (mainResult) {
    if (overtakeMode === "off") {
      return buildRoutedResult(
        mainResult.chosen,
        categoryRule.name,
        categorySource,
        evaluations,
        `[${categoryRule.name}] all main models over-pace; keeping highest-priority usable`,
      );
    }

    if (overtakeMode === "main") {
      const balanced = selectWithinTier(mainGroups, true);
      if (balanced) {
        return buildRoutedResult(
          balanced.chosen,
          categoryRule.name,
          categorySource,
          evaluations,
          `[${categoryRule.name}] all main models over-pace; balancing within main list`,
        );
      }
    }

    // overtakeMode === "fallback": check fallback headroom first (if enabled), then best pace margin across main + fallback.
    const fallbackGroups = usesFallback ? evaluateSpecs(fallbackSpecs, "fallback") : [];
    const fallbackHeadroom = selectWithinTier(fallbackGroups, false);
    if (fallbackHeadroom && fallbackHeadroom.mode === "headroom") {
      return buildRoutedResult(
        fallbackHeadroom.chosen,
        categoryRule.name,
        categorySource,
        evaluations,
        `[${categoryRule.name}] lower-model overtake (fallback with pace headroom)`,
      );
    }

    const combinedGroups = [...mainGroups, ...fallbackGroups];
    const overtaken = selectWithinTier(combinedGroups, true);
    if (overtaken) {
      return buildRoutedResult(
        overtaken.chosen,
        categoryRule.name,
        categorySource,
        evaluations,
        `[${categoryRule.name}] lower-model overtake (best pace margin)`,
      );
    }
  }

  // Main tier had ZERO eligible candidates.
  if (!usesFallback || fallbackSpecs.length === 0) {
    const summary = evaluations
      .map((e) => `${e.requestedModel}${e.providerId ? ` (${e.providerId})` : ""}: ${e.reason}`)
      .join("; ");
    return {
      status: "blocked",
      category: categoryRule.name,
      categorySource,
      reason: `Category "${categoryRule.name}" has no available models and no fallback configured. Candidates: ${summary || "none"}`,
      evaluations,
    };
  }

  const fallbackGroups = evaluateSpecs(fallbackSpecs, "fallback");
  const fallbackResult = selectWithinTier(fallbackGroups, overtakeMode !== "off");
  if (fallbackResult) {
    return buildRoutedResult(
      fallbackResult.chosen,
      categoryRule.name,
      categorySource,
      evaluations,
      `[${categoryRule.name}] fallback`,
    );
  }

  const summary = evaluations
    .map((e) => `${e.requestedModel}${e.providerId ? ` (${e.providerId})` : ""}: ${e.reason}`)
    .join("; ");
  return {
    status: "blocked",
    category: categoryRule.name,
    categorySource,
    reason: `Category "${categoryRule.name}" and its fallback list have no available models. Candidates: ${summary || "none"}`,
    evaluations,
  };
}
