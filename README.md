# dsh-usage-guard

Standalone DeepSeek Harness usage guard plugin.

Reads live 5-hour and weekly quota usage for:

- `commandcode` (via `commandcodeUsage` Cordis service)
- `opencode-go` (via `opencodeGoUsage` service or `OPENCODE_GO_API_KEY` / OpenCode `auth.json`)
- `claude-code` (via `claudeUsage` Cordis service)
- `antigravity-native` (via `antigravityUsage` service or `agy usage --json`)

## Behavior

- Stops work at **95%** (configurable via `thresholdPercent`) on **either** the **5-hour** or **weekly** window.
- Pauses any active goal via `goals.pause`.
- **Never triggers auto-compaction.**
- **Ignores monthly limits.**
- Ignores windows whose `resetsAt` timestamp is already in the past.
- Allows internal maintenance requests (`title`, `compaction`, `summary`) through.
- Exposes the `providerUsage` Host service and `GET /provider-usage.json` (with `?refresh=1`) for `dsh-cross-provider-subagents` and diagnostics.
