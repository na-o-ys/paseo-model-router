import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { routingSettingsSchema } from "../shared/settings";
import { resolveEffectiveCategory } from "../server/workspace-rules";

describe("resolveEffectiveCategory precedence", () => {
  const settings = routingSettingsSchema.parse({
    enabled: true,
    defaultCategory: "General",
    categories: [
      { name: "UI", models: ["claude-fable-5-2"], useFallback: true },
      { name: "NN", models: ["gpt-6.3-astra"], useFallback: true },
      { name: "General", models: ["gpt-6.3-astra"], useFallback: true },
      { name: "Redteam", models: ["zai-coding-plan/glm-5.4"], useFallback: false },
    ],
    workspaceRules: [
      { id: "r1", matchType: "cwdPrefix", pattern: "/workspace/projects", category: "NN", note: "" },
      { id: "r2", matchType: "cwdPrefix", pattern: "/workspace/projects/sandbox", category: "Redteam", note: "" },
      { id: "r3", matchType: "project", pattern: "web-app", category: "UI", note: "" },
      { id: "r4", matchType: "workspaceId", pattern: "wks_special", category: "manual", note: "" },
    ],
  });

  it("prefers ad-hoc category over workspace rule and global default", () => {
    const res = resolveEffectiveCategory({
      settings,
      adhocCategory: "NN",
      workspace: { workspaceId: "wks_1", projectName: "web-app", cwd: "/workspace/projects/sandbox" },
    });
    assert.equal(res.category, "NN");
    assert.equal(res.source, "adhoc");
    assert.equal(res.manualOverride, false);
  });

  it("prefers workspaceId > project > longest cwdPrefix > default", () => {
    const byWsId = resolveEffectiveCategory({
      settings,
      workspace: { workspaceId: "wks_special", projectName: "web-app", cwd: "/workspace/projects/sandbox" },
    });
    assert.equal(byWsId.manualOverride, true);
    assert.equal(byWsId.source, "workspace");

    const byProject = resolveEffectiveCategory({
      settings,
      workspace: { workspaceId: "wks_other", projectName: "web-app", cwd: "/workspace/projects/sandbox" },
    });
    assert.equal(byProject.category, "UI");
    assert.equal(byProject.source, "workspace");

    const byLongestCwd = resolveEffectiveCategory({
      settings,
      workspace: { workspaceId: "wks_other", projectName: "other", cwd: "/workspace/projects/sandbox/sub" },
    });
    assert.equal(byLongestCwd.category, "Redteam");
    assert.equal(byLongestCwd.source, "workspace");

    const byDefault = resolveEffectiveCategory({
      settings,
      workspace: { workspaceId: "wks_other", projectName: "other", cwd: "/tmp/unrelated" },
    });
    assert.equal(byDefault.category, "General");
    assert.equal(byDefault.source, "default");
  });

  it("returns null when unconfigured (code default)", () => {
    const empty = routingSettingsSchema.parse({});
    const res = resolveEffectiveCategory({
      settings: empty,
      workspace: { projectName: "anything", cwd: "/tmp/x" },
    });
    assert.equal(res.category, null);
    assert.equal(res.source, null);
  });
});
