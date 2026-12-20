export const ROUTER_METADATA_KEY = "modelRouter";
export const ROUTER_RESULT_METADATA_KEY = "modelRouterResult";
export const ROUTER_SUGGESTION_METADATA_KEY = "modelRouterSuggestion";

export type RouterComposerMode = "auto" | "category" | "manual";

export interface RouterIntentMetadata {
  mode: RouterComposerMode;
  category?: string;
}

export type CategorySource = "adhoc" | "workspace" | "default";

export interface RouterDecisionMetadata {
  category: string;
  source: CategorySource;
  selectedProvider: string;
  selectedModel: string;
  accountLabel?: string;
  workspaceId?: string | null;
  reason: string;
  decidedAt: string;
}

export interface RouterSwitchSuggestion {
  kind: "switch" | "blocked";
  category: string;
  currentProvider: string;
  currentModel?: string | null;
  suggestedProvider?: string;
  suggestedModel?: string;
  suggestedModelName?: string;
  suggestedAccountLabel?: string;
  sameProvider: boolean;
  urgent: boolean;
  reason: string;
  suggestedAt: string;
}

export interface UsageWindowSnapshot {
  id: string;
  label: string;
  usedPct?: number | null;
  remainingPct?: number | null;
  resetsAt?: string | null;
  durationSeconds?: number;
  tone?: "default" | "warning" | "danger" | "ok";
}

export interface AccountUsageSnapshot {
  sourceId: string;
  displayName: string;
  accountLabel?: string;
  status: "available" | "unavailable" | "error" | "not_fetched";
  planLabel?: string | null;
  windows: UsageWindowSnapshot[];
  balances: Array<{
    id: string;
    label: string;
    used?: number | null;
    remaining?: number | null;
    limit?: number | null;
    unit: string;
  }>;
  error?: string | null;
}

export interface ProviderModelCandidate {
  providerId: string;
  baseProvider: string;
  providerLabel: string;
  modelId: string;
  modelName: string;
  accountLabel?: string;
  available: boolean;
  unavailableReason?: string;
  usage?: AccountUsageSnapshot;
  externalHealth?: {
    ok: boolean;
    kind: "openrouter" | "local_llm" | "none";
    detail: string;
    remainingUsd?: number;
  };
  thinkingOptionIds?: string[];
  modeIds?: string[];
  defaultModeId?: string | null;
}

export interface CandidateEvaluation {
  requestedModel: string;
  tier: "main" | "fallback";
  providerId?: string;
  modelId?: string;
  accountLabel?: string;
  eligible: boolean;
  hasWeeklyWindow: boolean;
  remainingPct?: number;
  remainingWeekPct?: number;
  hoursUntilReset?: number;
  hasPaceHeadroom?: boolean;
  burnUrgency?: number;
  paceMargin?: number;
  reason: string;
}

export interface RouteDecision {
  status: "routed" | "bypass" | "blocked";
  category?: string;
  categorySource?: CategorySource;
  selected?: {
    providerId: string;
    baseProvider: string;
    providerLabel: string;
    modelId: string;
    modelName: string;
    accountLabel?: string;
    defaultModeId?: string | null;
    modeIds?: string[];
    thinkingOptionIds?: string[];
  };
  reason: string;
  evaluations: CandidateEvaluation[];
}
