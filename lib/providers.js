/**
 * Provider usage normalizers and 95% threshold evaluation for dsh-usage-guard.
 *
 * Only `fiveHour` and `weekly` windows are evaluated. Monthly limits are
 * explicitly ignored by design.
 */

export const GUARDED_PROVIDERS = Object.freeze([
  'commandcode',
  'opencode-go',
  'claude-code',
  'antigravity-native',
])

export const DEFAULT_THRESHOLD_PERCENT = 95

const EVALUATED_WINDOWS = Object.freeze([
  ['fiveHour', '5-hour'],
  ['weekly', 'weekly'],
])

function finiteNumber(value) {
  const n = typeof value === 'string' && value.trim() !== '' ? Number(value) : value
  return typeof n === 'number' && Number.isFinite(n) ? n : undefined
}

function clampPercent(value) {
  const n = finiteNumber(value)
  if (n === undefined) return undefined
  return Math.min(100, Math.max(0, Math.round(n * 10) / 10))
}

function isoFrom(value) {
  if (typeof value === 'string' && value.length > 0 && Number.isFinite(Date.parse(value))) return value
  const n = finiteNumber(value)
  if (n !== undefined && n > 0) return new Date(n).toISOString()
  return null
}

function makeWindow(percent, resetsAt) {
  const pct = clampPercent(percent)
  if (pct === undefined) return undefined
  return { percent: pct, resetsAt: isoFrom(resetsAt) }
}

/**
 * Normalize Command Code's `commandcodeUsage.report()` (multi-account report)
 * or `/commandcode-usage.json` payload.
 */
export function normalizeCommandCodeUsage(input, fetchedAtMs = Date.now()) {
  if (!input || typeof input !== 'object') {
    return { ok: false, code: 'unavailable', message: 'No Command Code usage data.', fetchedAtMs, source: 'commandcode' }
  }
  const snap = input.snapshot ?? input
  if (Array.isArray(snap.accounts)) {
    const configured = snap.accounts.filter((account) => account?.configured)
    if (configured.length === 0) {
      return { ok: false, code: 'not_configured', message: 'No Command Code API key configured.', fetchedAtMs, source: 'commandcode' }
    }
    const active = configured.find((account) => account.active) ?? configured[0]
    const report = active?.report
    if (!report || report.blocked !== undefined) {
      return {
        ok: false,
        code: report?.blocked ?? 'unavailable',
        message: Array.isArray(report?.failures) && report.failures.length > 0 ? report.failures.join('; ') : 'Command Code usage unavailable.',
        fetchedAtMs,
        source: 'commandcode',
      }
    }
    const windows = {}
    const five = report.credits?.fiveHour
    const week = report.credits?.weekly
    if (five) {
      const pct = five.cap > 0 ? (five.used / five.cap) * 100 : five.exceeded ? 100 : 0
      const win = makeWindow(pct, five.resetAt)
      if (win) windows.fiveHour = win
    }
    if (week) {
      const pct = week.cap > 0 ? (week.used / week.cap) * 100 : week.exceeded ? 100 : 0
      const win = makeWindow(pct, week.resetAt)
      if (win) windows.weekly = win
    }
    return { ok: true, windows, plan: report.plan?.name ?? null, fetchedAtMs, source: 'commandcode' }
  }
  if (snap.ok !== true) {
    return { ok: false, code: snap.code ?? 'unavailable', message: snap.message ?? 'Command Code usage unavailable.', fetchedAtMs: snap.fetchedAtMs ?? fetchedAtMs, source: 'commandcode' }
  }
  const windows = {}
  const five = makeWindow(snap.windows?.fiveHour?.percent, snap.windows?.fiveHour?.resetsAt)
  const week = makeWindow(snap.windows?.weekly?.percent, snap.windows?.weekly?.resetsAt)
  if (five) windows.fiveHour = five
  if (week) windows.weekly = week
  return { ok: true, windows, plan: snap.planName ?? null, fetchedAtMs: snap.fetchedAtMs ?? fetchedAtMs, source: 'commandcode' }
}

/**
 * Normalize OpenCode Go's `https://opencode.ai/zen/go/v1/usage` payload or
 * `/opencode-go-usage.json` snapshot. Maps `rolling` -> `fiveHour` and
 * intentionally ignores `monthly`.
 */
export function normalizeOpenCodeGoUsage(input, fetchedAtMs = Date.now()) {
  if (!input || typeof input !== 'object') {
    return { ok: false, code: 'unavailable', message: 'No OpenCode Go usage data.', fetchedAtMs, source: 'opencode-go' }
  }
  const snap = input.snapshot ?? input
  if (snap.ok === false) {
    return { ok: false, code: snap.code ?? 'unavailable', message: snap.message ?? 'OpenCode Go usage unavailable.', fetchedAtMs: snap.fetchedAtMs ?? fetchedAtMs, source: 'opencode-go' }
  }
  const container = snap.usage ?? snap.windows ?? snap
  const rawFive = container.rolling ?? container.rollingUsage ?? container.fiveHour
  const rawWeek = container.weekly ?? container.weeklyUsage
  const windows = {}
  const five = rawFive ? makeWindow(rawFive.percent ?? rawFive.usagePercent ?? rawFive.used, rawFive.resetsAt) : undefined
  const week = rawWeek ? makeWindow(rawWeek.percent ?? rawWeek.usagePercent ?? rawWeek.used, rawWeek.resetsAt) : undefined
  if (five) windows.fiveHour = five
  if (week) windows.weekly = week
  if (!five && !week) {
    return { ok: false, code: 'unexpected_payload', message: 'OpenCode Go usage contained no 5h or weekly window.', fetchedAtMs, source: 'opencode-go' }
  }
  return { ok: true, windows, fetchedAtMs: snap.fetchedAtMs ?? fetchedAtMs, source: 'opencode-go' }
}

/**
 * Normalize Claude Code's `claudeUsage.get()` snapshot.
 */
export function normalizeClaudeUsage(input, fetchedAtMs = Date.now()) {
  if (!input || typeof input !== 'object') {
    return { ok: false, code: 'pending', message: 'No Claude Code usage reading yet.', fetchedAtMs, source: 'claude-code' }
  }
  const snap = input.snapshot ?? input
  if (snap.ok !== true) {
    return { ok: false, code: snap.code ?? 'unavailable', message: snap.error ?? snap.message ?? 'Claude Code usage unavailable.', fetchedAtMs: snap.fetchedAtMs ?? fetchedAtMs, source: 'claude-code' }
  }
  const windows = {}
  const five = makeWindow(snap.windows?.fiveHour?.percent, snap.windows?.fiveHour?.resetsAt)
  const week = makeWindow(snap.windows?.weekly?.percent, snap.windows?.weekly?.resetsAt)
  if (five) windows.fiveHour = five
  if (week) windows.weekly = week
  return { ok: true, windows, plan: snap.plan ?? null, fetchedAtMs: snap.fetchedAtMs ?? fetchedAtMs, source: 'claude-code' }
}

/**
 * Normalize Google Antigravity usage from either `antigravityUsage` normalized
 * snapshots or raw `agy usage --json` output.
 */
export function normalizeAntigravityUsage(input, fetchedAtMs = Date.now()) {
  let payload = input
  if (typeof input === 'string') {
    try {
      payload = JSON.parse(input)
    } catch {
      return { ok: false, code: 'unexpected_payload', message: 'Could not parse agy usage JSON.', fetchedAtMs, source: 'antigravity-native' }
    }
  }
  if (!payload || typeof payload !== 'object') {
    return { ok: false, code: 'unavailable', message: 'No Antigravity usage data.', fetchedAtMs, source: 'antigravity-native' }
  }
  const snap = payload.snapshot ?? payload
  if (snap.status === 'SUCCESS' && Array.isArray(snap.command?.data?.groups)) {
    const groups = snap.command.data.groups
    const primary = groups.find((g) => g?.name === 'Gemini Models') ?? groups.find((g) => /gemini/i.test(String(g?.name ?? ''))) ?? groups[0]
    const buckets = Array.isArray(primary?.buckets) ? primary.buckets : []
    const fiveBucket = buckets.find((b) => b?.window === '5h' || /5h/i.test(String(b?.id ?? '')))
    const weekBucket = buckets.find((b) => b?.window === 'weekly' || /weekly/i.test(String(b?.id ?? '')))
    const windows = {}
    if (fiveBucket && finiteNumber(fiveBucket.remaining_fraction) !== undefined) {
      const used = (1 - Math.min(1, Math.max(0, Number(fiveBucket.remaining_fraction)))) * 100
      const win = makeWindow(used, fiveBucket.reset_time)
      if (win) windows.fiveHour = win
    }
    if (weekBucket && finiteNumber(weekBucket.remaining_fraction) !== undefined) {
      const used = (1 - Math.min(1, Math.max(0, Number(weekBucket.remaining_fraction)))) * 100
      const win = makeWindow(used, weekBucket.reset_time)
      if (win) windows.weekly = win
    }
    return { ok: true, windows, primaryGroup: primary?.name ?? null, fetchedAtMs, source: 'antigravity-native' }
  }
  if (snap.ok !== true) {
    return { ok: false, code: snap.code ?? 'unavailable', message: snap.message ?? 'Antigravity usage unavailable.', fetchedAtMs: snap.fetchedAtMs ?? fetchedAtMs, source: 'antigravity-native' }
  }
  const windows = {}
  const five = makeWindow(snap.windows?.fiveHour?.percent, snap.windows?.fiveHour?.resetsAt)
  const week = makeWindow(snap.windows?.weekly?.percent, snap.windows?.weekly?.resetsAt)
  if (five) windows.fiveHour = five
  if (week) windows.weekly = week
  return { ok: true, windows, primaryGroup: snap.primaryGroup ?? null, fetchedAtMs: snap.fetchedAtMs ?? fetchedAtMs, source: 'antigravity-native' }
}

function isExpired(resetsAt, nowMs) {
  if (!resetsAt) return false
  const ms = Date.parse(resetsAt)
  return Number.isFinite(ms) && ms <= nowMs
}

/**
 * Evaluate whether a normalized snapshot crosses the threshold on either
 * `fiveHour` or `weekly`. Monthly limits are intentionally ignored.
 */
export function evaluateGuard(snapshot, { thresholdPercent = DEFAULT_THRESHOLD_PERCENT, nowMs = Date.now() } = {}) {
  const threshold = clampPercent(thresholdPercent) ?? DEFAULT_THRESHOLD_PERCENT
  if (!snapshot || snapshot.ok !== true || !snapshot.windows) {
    return { blocked: false }
  }
  for (const [key, label] of EVALUATED_WINDOWS) {
    const win = snapshot.windows[key]
    if (!win) continue
    if (isExpired(win.resetsAt, nowMs)) continue
    const percent = clampPercent(win.percent)
    if (percent !== undefined && percent >= threshold) {
      return {
        blocked: true,
        window: key,
        label,
        percent,
        thresholdPercent: threshold,
        resetsAt: win.resetsAt ?? null,
      }
    }
  }
  return { blocked: false }
}

/**
 * Summarize a provider's live quota and remaining allowance for UI and
 * subagent routing.
 */
export function summarizeProvider(provider, snapshot, options = {}) {
  const nowMs = options.nowMs ?? Date.now()
  const decision = evaluateGuard(snapshot, { ...options, nowMs })
  const activePercents = []
  let fiveHourPercent = null
  let weeklyPercent = null
  let fiveHourResetsAt = null
  let weeklyResetsAt = null
  if (snapshot?.ok === true && snapshot.windows) {
    const five = snapshot.windows.fiveHour
    if (five && !isExpired(five.resetsAt, nowMs)) {
      fiveHourPercent = clampPercent(five.percent) ?? null
      fiveHourResetsAt = five.resetsAt ?? null
      if (fiveHourPercent !== null) activePercents.push(fiveHourPercent)
    }
    const week = snapshot.windows.weekly
    if (week && !isExpired(week.resetsAt, nowMs)) {
      weeklyPercent = clampPercent(week.percent) ?? null
      weeklyResetsAt = week.resetsAt ?? null
      if (weeklyPercent !== null) activePercents.push(weeklyPercent)
    }
  }
  const maxUsed = activePercents.length > 0 ? Math.max(...activePercents) : null
  const remainingPercent = maxUsed !== null ? Math.max(0, Math.round((100 - maxUsed) * 10) / 10) : null
  return {
    provider,
    ok: snapshot?.ok === true,
    code: snapshot?.ok === true ? undefined : snapshot?.code ?? 'unavailable',
    message: snapshot?.ok === true ? undefined : snapshot?.message,
    blocked: decision.blocked,
    ...(decision.blocked ? {
      blockedWindow: decision.window,
      blockedLabel: decision.label,
      blockedPercent: decision.percent,
      resetsAt: decision.resetsAt,
    } : {}),
    fiveHourPercent,
    fiveHourResetsAt,
    weeklyPercent,
    weeklyResetsAt,
    remainingPercent,
    fetchedAtMs: snapshot?.fetchedAtMs ?? 0,
    source: snapshot?.source ?? provider,
  }
}

export function formatStopMessage(provider, decision) {
  const pct = Math.round(Number(decision.percent ?? 100))
  const threshold = Math.round(Number(decision.thresholdPercent ?? DEFAULT_THRESHOLD_PERCENT))
  const reset = decision.resetsAt ? ` It resets at ${decision.resetsAt}.` : ''
  return `[usage-guard] Stopped ${provider} work: ${decision.label} quota is at ${pct}% (limit ${threshold}%).${reset} Auto-compaction was skipped.`
}
