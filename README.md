# dsh-usage-guard

Provider usage reporting for DeepSeek Harness.

Reads live 5-hour and weekly quota usage for:

- `commandcode` (via `commandcodeUsage` Cordis service)
- `opencode-go` (via `opencodeGoUsage` service or `OPENCODE_GO_API_KEY` / OpenCode `auth.json`)
- `claude-code` (via `claudeUsage` Cordis service)
- `antigravity-native` (via `antigravityUsage` service or `agy usage --json`)
- `codex-app` (via `codexUsage` Cordis service)

## Behavior

- **Reports only.** It never stops a model call, pauses a goal, or compacts a session, at any usage level. The 95% cutoff of 0.1.0 is gone; a leftover `thresholdPercent` in a profile is ignored.
- Ignores monthly limits and windows whose `resetsAt` timestamp is already in the past.
- Exposes the `providerUsage` Host service and `GET /provider-usage.json` (with `?refresh=1`) for `dsh-cross-provider-subagents` and diagnostics.
