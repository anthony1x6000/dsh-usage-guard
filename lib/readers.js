/**
 * Live in-process readers for all four guarded providers.
 *
 * Prefers each plugin's Cordis service when mounted (`commandcodeUsage`,
 * `claudeUsage`, `antigravityUsage`, `opencodeGoUsage`), with direct local
 * fallbacks for OpenCode Go (`OPENCODE_GO_API_KEY` or OpenCode's auth.json)
 * and Google Antigravity (`agy usage --json`).
 */

import { execFile } from 'node:child_process'
import { readFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import {
  DEFAULT_THRESHOLD_PERCENT,
  evaluateGuard,
  GUARDED_PROVIDERS,
  normalizeAntigravityUsage,
  normalizeClaudeUsage,
  normalizeCommandCodeUsage,
  normalizeOpenCodeGoUsage,
  summarizeProvider,
} from './providers.js'

const execFileAsync = promisify(execFile)
const OPENCODE_GO_USAGE_URL = 'https://opencode.ai/zen/go/v1/usage'
const DEFAULT_MIN_INTERVAL_MS = 30_000
const DEFAULT_TIMEOUT_MS = 15_000

async function readOpencodeAuthKey() {
  const home = homedir()
  const candidates = []
  if (process.env.XDG_DATA_HOME) candidates.push(join(process.env.XDG_DATA_HOME, 'opencode', 'auth.json'))
  if (home) candidates.push(join(home, '.local', 'share', 'opencode', 'auth.json'))
  if (process.env.LOCALAPPDATA) candidates.push(join(process.env.LOCALAPPDATA, 'opencode', 'auth.json'))
  if (process.env.APPDATA) candidates.push(join(process.env.APPDATA, 'opencode', 'auth.json'))
  for (const file of candidates) {
    try {
      const parsed = JSON.parse(await readFile(file, 'utf8'))
      const entry = parsed?.['opencode-go']
      const key = typeof entry === 'string' ? entry : entry?.key
      if (typeof key === 'string' && key.trim() !== '') return key.trim()
    } catch {
      // Missing or unreadable auth file simply falls through.
    }
  }
  return undefined
}

async function resolveOpencodeKey(ctx, config) {
  if (typeof config?.opencodeApiKey === 'string' && config.opencodeApiKey.trim() !== '') {
    return config.opencodeApiKey.trim()
  }
  const credentials = ctx?.get?.('credentials')
  if (typeof credentials?.resolve === 'function') {
    try {
      const resolved = await credentials.resolve(config?.opencodeCredentialRef ?? 'OPENCODE_GO_API_KEY')
      const value = typeof resolved === 'string' ? resolved : resolved?.value
      if (typeof value === 'string' && value.trim() !== '') return value.trim()
    } catch {
      // Fall through to OpenCode auth.json.
    }
  }
  return readOpencodeAuthKey()
}

export function createDefaultFetchers(ctx, config = {}) {
  const fetchImpl = config.fetch ?? globalThis.fetch
  const runCli = config.runCli ?? (async (exe, args, opts) => {
    const { stdout } = await execFileAsync(exe, args, opts)
    return stdout
  })
  const now = config.now ?? (() => Date.now())

  return {
    async commandcode() {
      const svc = ctx?.get?.('commandcodeUsage')
      if (typeof svc?.report === 'function') {
        return normalizeCommandCodeUsage(await svc.report(), now())
      }
      return { ok: false, code: 'unavailable', message: 'commandcodeUsage service not mounted.', fetchedAtMs: now(), source: 'commandcode' }
    },

    async 'opencode-go'() {
      const svc = ctx?.get?.('opencodeGoUsage')
      if (typeof svc?.ensureFresh === 'function') {
        return normalizeOpenCodeGoUsage(await svc.ensureFresh(false), now())
      }
      if (typeof svc?.get === 'function') {
        const snap = svc.get()
        if (snap?.ok === true) return normalizeOpenCodeGoUsage(snap, now())
      }
      const key = await resolveOpencodeKey(ctx, config)
      if (!key) {
        return { ok: false, code: 'not_configured', message: 'No OpenCode Go API key found.', fetchedAtMs: now(), source: 'opencode-go' }
      }
      const controller = new AbortController()
      const timer = setTimeout(() => controller.abort(), DEFAULT_TIMEOUT_MS)
      try {
        const response = await fetchImpl(OPENCODE_GO_USAGE_URL, {
          method: 'GET',
          headers: {
            authorization: `Bearer ${key}`,
            accept: 'application/json',
            'user-agent': 'dsh-usage-guard/0.1',
          },
          signal: controller.signal,
        })
        if (!response.ok) {
          return { ok: false, code: 'http_error', message: `OpenCode Go usage returned HTTP ${response.status}.`, fetchedAtMs: now(), source: 'opencode-go' }
        }
        return normalizeOpenCodeGoUsage(await response.json(), now())
      } finally {
        clearTimeout(timer)
      }
    },

    async 'claude-code'() {
      const svc = ctx?.get?.('claudeUsage')
      if (typeof svc?.get === 'function') {
        return normalizeClaudeUsage(svc.get(), now())
      }
      return { ok: false, code: 'pending', message: 'claudeUsage service not mounted.', fetchedAtMs: now(), source: 'claude-code' }
    },

    async 'antigravity-native'() {
      const svc = ctx?.get?.('antigravityUsage')
      if (typeof svc?.ensureFresh === 'function') {
        return normalizeAntigravityUsage(await svc.ensureFresh(false), now())
      }
      const stdout = await runCli(config.agyExecutable ?? 'agy', ['usage', '--json'], {
        timeout: DEFAULT_TIMEOUT_MS,
        maxBuffer: 1024 * 1024,
        windowsHide: true,
      })
      return normalizeAntigravityUsage(stdout, now())
    },
  }
}

export function createProviderUsageService(ctx, config = {}) {
  const thresholdPercent = typeof config.thresholdPercent === 'number' && Number.isFinite(config.thresholdPercent)
    ? config.thresholdPercent
    : DEFAULT_THRESHOLD_PERCENT
  const minIntervalMs = typeof config.minIntervalMs === 'number' && Number.isFinite(config.minIntervalMs)
    ? Math.max(0, config.minIntervalMs)
    : DEFAULT_MIN_INTERVAL_MS
  const now = config.now ?? (() => Date.now())
  const fetchers = config.fetchers ?? createDefaultFetchers(ctx, config)

  const snapshots = new Map()
  const inflight = new Map()

  for (const provider of GUARDED_PROVIDERS) {
    snapshots.set(provider, { ok: false, code: 'pending', message: 'Usage has not been fetched yet.', fetchedAtMs: 0, source: provider })
  }

  async function refreshProvider(provider) {
    const fetcher = fetchers[provider]
    if (typeof fetcher !== 'function') return snapshots.get(provider)
    const startedAt = now()
    try {
      const next = await fetcher()
      snapshots.set(provider, { ...next, fetchedAtMs: next?.fetchedAtMs || startedAt, source: next?.source ?? provider })
    } catch (error) {
      snapshots.set(provider, {
        ok: false,
        code: 'fetch_error',
        message: error instanceof Error ? error.message : String(error),
        fetchedAtMs: startedAt,
        source: provider,
      })
    }
    return snapshots.get(provider)
  }

  async function ensureProvider(provider, force = false) {
    if (!GUARDED_PROVIDERS.includes(provider)) return undefined
    // claude-code reads in-process state updated on every turn; always pull live.
    if (provider === 'claude-code') return refreshProvider(provider)
    const current = snapshots.get(provider)
    const age = now() - (current?.fetchedAtMs ?? 0)
    if (!force && current?.fetchedAtMs > 0 && age >= 0 && age < minIntervalMs) return current
    if (!inflight.has(provider)) {
      inflight.set(provider, refreshProvider(provider).finally(() => inflight.delete(provider)))
    }
    await inflight.get(provider)
    return snapshots.get(provider)
  }

  async function refreshAll(force = false) {
    await Promise.all(GUARDED_PROVIDERS.map((provider) => ensureProvider(provider, force)))
    return getAll()
  }

  function getProvider(provider) {
    if (!GUARDED_PROVIDERS.includes(provider)) return undefined
    return summarizeProvider(provider, snapshots.get(provider), { thresholdPercent, nowMs: now() })
  }

  function getAll() {
    const result = {}
    for (const provider of GUARDED_PROVIDERS) {
      result[provider] = summarizeProvider(provider, snapshots.get(provider), { thresholdPercent, nowMs: now() })
    }
    return result
  }

  function evaluate(provider, nowMs = now()) {
    if (!GUARDED_PROVIDERS.includes(provider)) return { blocked: false }
    return evaluateGuard(snapshots.get(provider), { thresholdPercent, nowMs })
  }

  async function ensureEvaluate(provider, force = false) {
    if (!GUARDED_PROVIDERS.includes(provider)) return { blocked: false }
    const snapshot = await ensureProvider(provider, force)
    return evaluateGuard(snapshot, { thresholdPercent, nowMs: now() })
  }

  function formatSummary() {
    const all = getAll()
    return GUARDED_PROVIDERS.map((provider) => {
      const s = all[provider]
      if (!s.ok) return `- \`${provider}\`: usage unavailable (${s.code ?? 'unknown'})`
      const parts = []
      if (s.fiveHourPercent !== null) parts.push(`5h ${Math.round(s.fiveHourPercent)}% used`)
      if (s.weeklyPercent !== null) parts.push(`week ${Math.round(s.weeklyPercent)}% used`)
      const rem = s.remainingPercent !== null ? `${Math.round(s.remainingPercent)}% remaining` : 'remaining unknown'
      const status = s.blocked ? 'BLOCKED (>=95%)' : rem
      return `- \`${provider}\`: ${parts.join(', ') || 'no 5h/weekly window'} — ${status}`
    }).join('\n')
  }

  return {
    thresholdPercent,
    providers: GUARDED_PROVIDERS,
    getAll,
    getProvider,
    ensureProvider,
    refreshAll,
    evaluate,
    ensureEvaluate,
    formatSummary,
  }
}
