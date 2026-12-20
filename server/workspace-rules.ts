import { MANUAL_CATEGORY_VALUE, type RoutingSettings, type WorkspaceRule } from "../shared/settings";
import type { CategorySource } from "../shared/types";

export interface WorkspaceContextInfo {
  workspaceId?: string | null;
  projectName?: string | null;
  cwd?: string | null;
}

export interface ResolvedCategory {
  category: string | null;
  source: CategorySource | null;
  manualOverride: boolean;
  matchedRule?: WorkspaceRule;
}

function normalizePath(value: string): string {
  return value.replace(/\/+$/, "").toLowerCase();
}

export function matchWorkspaceRule(
  rules: readonly WorkspaceRule[],
  context: WorkspaceContextInfo,
): WorkspaceRule | undefined {
  const workspaceId = context.workspaceId?.trim() ?? "";
  const projectName = context.projectName?.trim().toLowerCase() ?? "";
  const cwd = context.cwd ? normalizePath(context.cwd) : "";

  // Exact workspaceId rules take precedence over project rules, which take precedence over cwdPrefix.
  if (workspaceId) {
    const byId = rules.find(
      (rule) => rule.matchType === "workspaceId" && rule.pattern.trim() === workspaceId,
    );
    if (byId) return byId;
  }

  if (projectName) {
    const byProject = rules.find(
      (rule) =>
        rule.matchType === "project" && rule.pattern.trim().toLowerCase() === projectName,
    );
    if (byProject) return byProject;
  }

  if (cwd) {
    const matchingCwdRules = rules
      .filter((rule) => {
        if (rule.matchType !== "cwdPrefix") return false;
        const prefix = normalizePath(rule.pattern.trim());
        if (!prefix) return false;
        return cwd === prefix || cwd.startsWith(`${prefix}/`);
      })
      .sort((a, b) => b.pattern.length - a.pattern.length);
    if (matchingCwdRules.length > 0) return matchingCwdRules[0];
  }

  return undefined;
}

export function resolveEffectiveCategory(options: {
  settings: RoutingSettings;
  adhocCategory?: string | null;
  workspace?: WorkspaceContextInfo;
}): ResolvedCategory {
  const { settings, adhocCategory, workspace } = options;

  const trimmedAdhoc = adhocCategory?.trim();
  if (trimmedAdhoc) {
    if (trimmedAdhoc.toLowerCase() === MANUAL_CATEGORY_VALUE) {
      return { category: null, source: "adhoc", manualOverride: true };
    }
    return { category: trimmedAdhoc, source: "adhoc", manualOverride: false };
  }

  if (workspace) {
    const matchedRule = matchWorkspaceRule(settings.workspaceRules, workspace);
    if (matchedRule) {
      if (matchedRule.category.trim().toLowerCase() === MANUAL_CATEGORY_VALUE) {
        return { category: null, source: "workspace", manualOverride: true, matchedRule };
      }
      return {
        category: matchedRule.category.trim(),
        source: "workspace",
        manualOverride: false,
        matchedRule,
      };
    }
  }

  const defaultCategory = settings.defaultCategory?.trim();
  if (defaultCategory) {
    if (defaultCategory.toLowerCase() === MANUAL_CATEGORY_VALUE) {
      return { category: null, source: "default", manualOverride: true };
    }
    return { category: defaultCategory, source: "default", manualOverride: false };
  }

  return { category: null, source: null, manualOverride: false };
}
