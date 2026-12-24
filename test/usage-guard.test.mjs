import assert from 'node:assert/strict'
import test from 'node:test'
import {
  apply,
  createProviderUsageService,
  evaluateGuard,
  normalizeAntigravityUsage,
  normalizeClaudeUsage,
  normalizeCommandCodeUsage,
  normalizeOpenCodeGoUsage,
  PROVIDER_USAGE_ROUTE,
  summarizeProvider,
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
  assert.equal(evaluateGuard(snap, { thresholdPercent: 95, nowMs: Date.parse('2026-12-24T08:00:00Z') }).blocked, false)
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

test('evaluateGuard blocks at >=95% for both 5h and weekly, allows 94.9%, ignores expired resets and monthly', () => {
  const nowMs = Date.parse('2026-12-24T10:00:00Z')
  const future = '2026-12-24T15:00:00Z'
  const past = '2026-12-24T09:00:00Z'

  assert.equal(evaluateGuard({ ok: true, windows: { fiveHour: { percent: 94.9, resetsAt: future } } }, { nowMs }).blocked, false)
  assert.equal(evaluateGuard({ ok: true, windows: { fiveHour: { percent: 95, resetsAt: future } } }, { nowMs }).blocked, true)
  assert.equal(evaluateGuard({ ok: true, windows: { weekly: { percent: 95, resetsAt: future } } }, { nowMs }).blocked, true)
  assert.equal(evaluateGuard({ ok: true, windows: { fiveHour: { percent: 100, resetsAt: past } } }, { nowMs }).blocked, false)
  assert.equal(evaluateGuard({ ok: true, windows: { monthly: { percent: 100, resetsAt: future } } }, { nowMs }).blocked, false)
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
  assert.equal(summary.blocked, false)
  assert.equal(summary.remainingPercent, 40)
})

test('apply hooks llm/stream, stops at 95%, pauses active goal, never compacts, and serves /provider-usage.json', async () => {
  const listeners = new Map()
  const provided = new Map()
  const paused = []
  let compacted = false
  let registeredRoute
  const agent = { id: 'agent-1' }
  const ctx = {
    logger: { warn() {}, info() {} },
    provide: (key, value) => provided.set(key, value),
    on: (event, handler) => listeners.set(event, handler),
    get: (key) => {
      if (key === 'agents') return { currentInitiator: () => agent }
      if (key === 'goals') return {
        get: () => ({ id: 'g1', revision: 2, phase: 'active' }),
        pause: (_a, ref) => paused.push(ref),
      }
      if (key === 'compaction') return { compactNow: () => { compacted = true } }
      if (key === 'webServer') return { register: (r) => { registeredRoute = r; return () => {} } }
      return undefined
    },
  }
  const future = '2026-12-24T15:00:00Z'
  apply(ctx, {
    now: () => Date.parse('2026-12-24T10:00:00Z'),
    fetchers: {
      commandcode: async () => ({ ok: true, windows: { fiveHour: { percent: 95, resetsAt: future } }, fetchedAtMs: Date.parse('2026-12-24T10:00:00Z'), source: 'commandcode' }),
      'opencode-go': async () => ({ ok: true, windows: { fiveHour: { percent: 10, resetsAt: future }, weekly: { percent: 20, resetsAt: future } }, fetchedAtMs: Date.parse('2026-12-24T10:00:00Z'), source: 'opencode-go' }),
      'claude-code': async () => ({ ok: false, code: 'pending', fetchedAtMs: 0, source: 'claude-code' }),
      'antigravity-native': async () => ({ ok: true, windows: { fiveHour: { percent: 30, resetsAt: future } }, fetchedAtMs: Date.parse('2026-12-24T10:00:00Z'), source: 'antigravity-native' }),
    },
  })

  assert.ok(provided.has('providerUsage'))
  assert.equal(registeredRoute.path, PROVIDER_USAGE_ROUTE)

  const streamHook = listeners.get('llm/stream')
  let nextCalled = false
  const blockedChunks = []
  for await (const chunk of streamHook({ provider: 'commandcode', model: 'x' }, async function* () { nextCalled = true })) {
    blockedChunks.push(chunk)
  }
  assert.equal(nextCalled, false)
  assert.equal(compacted, false)
  assert.deepEqual(paused, [{ id: 'g1', revision: 2 }])
  assert.equal(blockedChunks.at(-1).reason.kind, 'stop')
  assert.match(blockedChunks[1].text, /95%/)
  assert.match(blockedChunks[1].text, /Auto-compaction was skipped/)

  let internalCalled = false
  for await (const _chunk of streamHook({ provider: 'commandcode', purpose: 'title' }, async function* () { internalCalled = true })) {}
  assert.equal(internalCalled, true)

  let okCalled = false
  for await (const _chunk of streamHook({ provider: 'opencode-go', model: 'deepseek-v4.1-flash' }, async function* () { okCalled = true })) {}
  assert.equal(okCalled, true)

  let body = ''
  await registeredRoute.handler({ method: 'GET', url: PROVIDER_USAGE_ROUTE }, { statusCode: 0, setHeader() {}, end: (b) => { body = b } })
  const payload = JSON.parse(body)
  assert.equal(payload.providers.commandcode.blocked, true)
  assert.equal(payload.providers['opencode-go'].remainingPercent, 80)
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
  assert.match(text, /commandcode.*BLOCKED/)
  assert.match(text, /opencode-go.*65% remaining/)
  assert.match(text, /antigravity-native.*76% remaining/)
})
