/**
 * Standalone DSH usage guard plugin.
 *
 * Monitors 5-hour and weekly usage for Command Code, OpenCode Go, Claude Code,
 * and Google Antigravity. Stops work at 95% (configurable) without
 * auto-compaction, ignores monthly limits, pauses any active goal, and exposes
 * the `providerUsage` Host service plus `GET /provider-usage.json`.
 */

import { DEFAULT_THRESHOLD_PERCENT, formatStopMessage, GUARDED_PROVIDERS } from './lib/providers.js'
import { createProviderUsageService } from './lib/readers.js'

export const name = 'usage-guard'
export const inject = []
export const PROVIDER_USAGE_ROUTE = '/provider-usage.json'

const INTERNAL_PURPOSES = new Set(['title', 'compaction', 'summary'])

function pauseGoal(ctx, options) {
  try {
    const goals = ctx?.get?.('goals')
    const agents = ctx?.get?.('agents')
    const agent = agents?.currentInitiator?.() ?? (options?.sessionId ? agents?.get?.(options.sessionId) : undefined)
    if (!agent || typeof goals?.pause !== 'function') return false
    const goal = typeof goals.get === 'function' ? goals.get(agent) : undefined
    if (!goal || goal.phase !== 'active') return false
    goals.pause(agent, { id: goal.id, revision: goal.revision })
    return true
  } catch (error) {
    ctx?.logger?.warn?.(`usage-guard: could not pause active goal: ${String(error?.message ?? error)}`)
    return false
  }
}

function registerRoute(ctx, service) {
  let registered = false
  const mount = (hostCtx) => {
    if (registered) return
    const server = hostCtx?.get?.('webServer')
    if (!server || typeof server.register !== 'function') return
    registered = true
    const register = () =>
      server.register({
        kind: 'exact',
        path: PROVIDER_USAGE_ROUTE,
        handler: async (req, res) => {
          const method = req?.method ?? 'GET'
          if (method !== 'GET' && method !== 'HEAD') {
            res.statusCode = 405
            res.setHeader('allow', 'GET, HEAD')
            res.end()
            return
          }
          const force = /(?:^|[?&])refresh=1(?:&|$)/.test(req?.url ?? '')
          const providers = await service.refreshAll(force)
          const body = JSON.stringify({
            now: Date.now(),
            thresholdPercent: service.thresholdPercent,
            providers,
          })
          res.statusCode = 200
          res.setHeader('content-type', 'application/json; charset=utf-8')
          res.setHeader('cache-control', 'no-store')
          res.setHeader('content-length', Buffer.byteLength(body))
          if (method === 'HEAD') res.end()
          else res.end(body)
        },
      })
    if (typeof hostCtx?.effect === 'function') hostCtx.effect(register)
    else register()
  }
  if (typeof ctx?.inject === 'function') {
    ctx.inject(['webServer'], (webCtx) => mount(webCtx))
    mount(ctx)
  } else {
    mount(ctx)
  }
}

export function apply(ctx, config = {}) {
  if (config?.enabled === false) return
  const thresholdPercent = typeof config?.thresholdPercent === 'number' && Number.isFinite(config.thresholdPercent)
    ? config.thresholdPercent
    : DEFAULT_THRESHOLD_PERCENT
  const service = createProviderUsageService(ctx, { ...config, thresholdPercent })

  if (typeof ctx?.provide === 'function') {
    ctx.provide('providerUsage', service)
  }

  registerRoute(ctx, service)

  if (typeof ctx?.on === 'function') {
    ctx.on('llm/stream', async function* (options, next) {
      const provider = options?.provider
      if (GUARDED_PROVIDERS.includes(provider) && !INTERNAL_PURPOSES.has(options?.purpose)) {
        const decision = await service.ensureEvaluate(provider, false)
        if (decision.blocked) {
          pauseGoal(ctx, options)
          const notice = formatStopMessage(provider, decision)
          ctx?.logger?.warn?.(notice)
          yield { type: 'block-start', index: 0, blockType: 'text' }
          yield { type: 'text-delta', index: 0, text: notice }
          yield { type: 'block-end', index: 0, block: { type: 'text', text: notice } }
          yield { type: 'usage', usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 } }
          yield { type: 'finish', reason: { kind: 'stop' } }
          return
        }
      }
      yield* next()
    })
  }
}

export {
  DEFAULT_THRESHOLD_PERCENT,
  evaluateGuard,
  GUARDED_PROVIDERS,
  normalizeAntigravityUsage,
  normalizeClaudeUsage,
  normalizeCommandCodeUsage,
  normalizeOpenCodeGoUsage,
  summarizeProvider,
} from './lib/providers.js'
export { createProviderUsageService } from './lib/readers.js'
