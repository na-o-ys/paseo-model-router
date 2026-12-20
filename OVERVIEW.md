# Model Router

Model Router is a trusted Paseo plugin that automatically selects the provider, model, and account for agents based on task category, model priority, weekly quota pacing, multi-account reset schedules, and provider health.

## How it works

1. Routing rules, task categories, priority chains, fallback models, workspace overrides, the lower-model overtake switch, and optional self-managed OpenRouter weekly limits are stored in host-side plugin settings (`~/.paseo/plugin-settings/paseo-model-router/routing.json`) and edited in Settings → Plugins → Model Router.
2. Accounts and credentials are never duplicated in plugin settings. At routing time, the plugin queries Paseo's registered providers, models, and usage reports (`providers.snapshot()`, `config.get()`, and `providers.listUsage()`), automatically reflecting providers added or removed in Paseo.
3. Precedence order is: ad-hoc selection (composer Route selector or `select_routed_model` tool) → workspace override rule → global default category. Direct model selection in the model picker or in `create_agent` is never overwritten.
4. Exhausted accounts (short or weekly window at or below threshold), depleted OpenRouter balance/budget, exhausted Z.AI Coding Plan quotas, and unreachable OpenCode local LLM endpoints are excluded. Models with weekly pace headroom (`remainingPct >= remainingWeekPct + buffer`) are preferred in priority order; among multiple accounts for the same model, the account with the highest burn urgency (`remainingPct / hoursUntilReset`) is selected so expiring quota is used before reset.
5. Categories without fallback stop creation and notify the user when all candidate models are unavailable.
6. On running agents, re-selecting a route in the composer immediately switches the model in place when the optimal target stays on the same provider, or displays a subtle red dot on the composer pill when a better target is on another provider. After each turn (`agent.turn.after`), quota exhaustion, rate-limit failures, or weekly over-pace conditions also surface a quiet red-dot switch suggestion on the pill.

## Setup

Configure task categories, model priority chains, fallback models, workspace rules, and optional OpenRouter weekly limits in Settings → Plugins → Model Router. With default settings (no categories configured), the plugin does not modify agent creation.

To use multiple subscription accounts for the same provider (such as Claude or Codex), register each additional account as a custom provider in `~/.paseo/config.json` with `extends` and its own `CLAUDE_CONFIG_DIR` or `CODEX_HOME`. Paseo discovers each login in Usage, and Model Router automatically includes every enabled registration as a candidate account.

For OpenRouter weekly budget tracking, enable "Self-managed weekly usage limit" in Settings and set a weekly USD budget plus a single anchor point (date and cumulative USD spend at that date). Weekly remaining allowance, pace, and reset timestamps are reverse-calculated automatically without periodic resets.

## Capabilities and permissions

- Hooks: `agent.create.before` (applies routed provider/model and sanitizes incompatible provider options), `agent.open.before` (attaches `select_routed_model` and `list_routing_status` tools plus a brief routing prompt note for interactive agents), and `agent.turn.after` (checks quota/failure state and updates quiet switch suggestions).
- Usage sources: registers native Paseo usage sources for OpenRouter (balance + weekly budget) and Z.AI Coding Plan (5h + weekly quotas) when local OpenCode credentials exist.
- External health probes (optional, enabled by default): reads local OpenCode configuration/credentials in memory to query OpenRouter `/api/v1/key`, Z.AI `/api/monitor/usage/quota/limit`, and OpenAI-compatible local LLM `/models`. Credentials are never logged or persisted by the plugin.
- Supported platforms: macOS, Linux, and Windows daemons running Paseo 0.21.6 or newer; client UI works across desktop, web, iOS, and Android.
