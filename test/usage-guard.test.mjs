import assert from 'node:assert/strict'
import test from 'node:test'
import {
  apply,
  createProviderUsageService,
  normalizeAntigravityUsage,
  normalizeClaudeUsage,
  normalizeCodexUsage,
  normalizeCommandCodeUsage,
  normalizeOpenCodeGoUsage,
  PROVIDER_USAGE_ROUTE,
  summarizeProvider,
  TRACKED_PROVIDERS,
} from '../index.js'

test('normalizes Command Code multi-account reports into 5h and weekly percentages', () => {
  const snap = normalizeCommandCodeUsage({
    accounts: [{
      configured: true,
      active: true,
      report: {
        failures: [],
        plan: { name: 'Pro' },
        credits: {
          fiveHour: { used: 9.5, cap: 10, exceeded: false, resetAt: Date.parse('2026-12-24T12:00:00Z') },
          weekly: { used: 2, cap: 10, exceeded: false, resetAt: Date.parse('2026-12-30T12:00:00Z') },
        },
      },
    }],
  }, 1000)
  assert.equal(snap.ok, true)
  assert.equal(snap.windows.fiveHour.percent, 95)
  assert.equal(snap.windows.weekly.percent, 20)
  assert.equal(snap.windows.fiveHour.resetsAt, '2026-12-24T12:00:00.000Z')
})

test('normalizes OpenCode Go rolling -> fiveHour, weekly -> weekly, and ignores monthly', () => {
  const snap = normalizeOpenCodeGoUsage({
    usage: {
      rolling: { percent: 40, resetsAt: '2026-12-24T12:00:00Z' },
      weekly: { percent: 25, resetsAt: '2026-12-30T12:00:00Z' },
      monthly: { percent: 100, resetsAt: '2027-01-01T00:00:00Z' },
    },
  }, 1000)
  assert.equal(snap.ok, true)
  assert.equal(snap.windows.fiveHour.percent, 40)
  assert.equal(snap.windows.weekly.percent, 25)
  assert.equal(snap.windows.monthly, undefined)
})

test('normalizes Claude Code usage snapshots', () => {
  const snap = normalizeClaudeUsage({
    ok: true,
    plan: 'max',
    windows: {
      fiveHour: { percent: 96, resetsAt: '2026-12-24T12:00:00Z' },
      weekly: { percent: 50, resetsAt: '2026-12-30T12:00:00Z' },
    },
  }, 1000)
  assert.equal(snap.ok, true)
  assert.equal(snap.windows.fiveHour.percent, 96)
  assert.equal(snap.windows.weekly.percent, 50)
})

test('normalizes raw agy usage --json using Gemini Models as primary group', () => {
  const raw = JSON.stringify({
    status: 'SUCCESS',
    command: {
      data: {
        groups: [
          {
            name: 'Gemini Models',
            buckets: [
              { id: 'gemini-5h', window: '5h', remaining_fraction: 0.05, reset_time: '2026-12-24T12:00:00Z' },
              { id: 'gemini-weekly', window: 'weekly', remaining_fraction: 0.8, reset_time: '2026-12-30T12:00:00Z' },
            ],
          },
          {
            name: 'Claude and GPT models',
            buckets: [
              { id: '3p-5h', window: '5h', remaining_fraction: 1 },
            ],
          },
        ],
      },
    },
  })
  const snap = normalizeAntigravityUsage(raw, 1000)
  assert.equal(snap.ok, true)
  assert.equal(snap.windows.fiveHour.percent, 95)
  assert.equal(snap.windows.weekly.percent, 20)
})

test('normalizes Codex usage snapshots', () => {
  const snap = normalizeCodexUsage({
    ok: true,
    plan: 'pro',
    windows: {
      fiveHour: { percent: 12, resetsAt: '2026-12-24T12:00:00Z' },
      weekly: { percent: 70, resetsAt: '2026-12-30T12:00:00Z' },
    },
  }, 1000)
  assert.equal(snap.ok, true)
  assert.equal(snap.source, 'codex-app')
  assert.equal(snap.plan, 'pro')
  assert.equal(snap.windows.fiveHour.percent, 12)
  assert.equal(snap.windows.weekly.percent, 70)
  assert.equal(normalizeCodexUsage({ ok: false, code: 'auth_required', message: 'sign in' }).code, 'auth_required')
})

test('the codex-app reader uses the codexUsage service', async () => {
  const service = createProviderUsageService({
    get: (key) => (key === 'codexUsage'
      ? { ensureFresh: async () => ({ ok: true, windows: { weekly: { percent: 40, resetsAt: null } } }) }
      : undefined),
  })
  await service.ensureProvider('codex-app', true)
  assert.equal(service.getProvider('codex-app').remainingPercent, 60)
})

test('summarizeProvider reports remainingPercent based on highest non-expired window', () => {
  const nowMs = Date.parse('2026-12-24T10:00:00Z')
  const summary = summarizeProvider('opencode-go', {
    ok: true,
    windows: {
      fiveHour: { percent: 25, resetsAt: '2026-12-24T15:00:00Z' },
      weekly: { percent: 60, resetsAt: '2026-12-30T15:00:00Z' },
    },
  }, { nowMs })
  assert.equal('blocked' in summary, false)
  assert.equal(summary.remainingPercent, 40)
})

test('apply never intercepts model calls, even at 100%, and serves /provider-usage.json', async () => {
  const listeners = new Map()
  const provided = new Map()
  let registeredRoute
  const ctx = {
    logger: { warn() {}, info() {} },
    provide: (key, value) => provided.set(key, value),
    on: (event, handler) => listeners.set(event, handler),
    get: (key) => (key === 'webServer' ? { register: (r) => { registeredRoute = r; return () => {} } } : undefined),
  }
  const nowMs = Date.parse('2026-12-24T10:00:00Z')
  const resetsAt = '2026-12-24T15:00:00Z'
  const full = async () => ({ ok: true, windows: { fiveHour: { percent: 100, resetsAt }, weekly: { percent: 100, resetsAt } }, fetchedAtMs: nowMs })
  apply(ctx, {
    // A leftover threshold from an older profile must not bring the cutoff back.
    thresholdPercent: 95,
    now: () => nowMs,
    fetchers: Object.fromEntries(TRACKED_PROVIDERS.map((provider) => [provider, full])),
  })

  assert.equal(listeners.has('llm/stream'), false)
  assert.ok(provided.has('providerUsage'))
  assert.equal(registeredRoute.path, PROVIDER_USAGE_ROUTE)

  let body = ''
  await registeredRoute.handler({ method: 'GET', url: PROVIDER_USAGE_ROUTE }, { statusCode: 0, setHeader() {}, end: (b) => { body = b } })
  const payload = JSON.parse(body)
  assert.deepEqual(Object.keys(payload.providers).sort(), ['antigravity-native', 'claude-code', 'codex-app', 'commandcode', 'opencode-go'])
  for (const summary of Object.values(payload.providers)) {
    assert.equal(summary.remainingPercent, 0)
    assert.equal('blocked' in summary, false)
  }
})

test('formatSummary lists providers and remaining allowance', async () => {
  const nowMs = Date.parse('2026-12-24T10:00:00Z')
  const service = createProviderUsageService({}, {
    now: () => nowMs,
    fetchers: {
      commandcode: async () => ({ ok: true, windows: { fiveHour: { percent: 96, resetsAt: '2026-12-24T15:00:00Z' } }, fetchedAtMs: nowMs }),
      'opencode-go': async () => ({ ok: true, windows: { fiveHour: { percent: 20, resetsAt: '2026-12-24T15:00:00Z' }, weekly: { percent: 35, resetsAt: '2026-12-30T15:00:00Z' } }, fetchedAtMs: nowMs }),
      'claude-code': async () => ({ ok: false, code: 'pending', fetchedAtMs: 0 }),
      'antigravity-native': async () => ({ ok: true, windows: { fiveHour: { percent: 24, resetsAt: '2026-12-24T15:00:00Z' } }, fetchedAtMs: nowMs }),
    },
  })
  await service.refreshAll(true)
  const text = service.formatSummary()
  assert.match(text, /commandcode.*4% remaining/)
  assert.doesNotMatch(text, /BLOCKED/)
  assert.match(text, /opencode-go.*65% remaining/)
  assert.match(text, /antigravity-native.*76% remaining/)
})
