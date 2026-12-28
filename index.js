/**
 * Provider usage reporting for DSH.
 *
 * Reads 5-hour and weekly usage for Command Code, OpenCode Go, Claude Code,
 * Google Antigravity, and Codex, and exposes it as the `providerUsage` Host
 * service plus `GET /provider-usage.json`. It only reports: no reading ever
 * stops, delays, or pauses work.
 */

import { createProviderUsageService } from './lib/readers.js'

export const name = 'usage-guard'
export const inject = []
export const PROVIDER_USAGE_ROUTE = '/provider-usage.json'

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
  const service = createProviderUsageService(ctx, config)

  if (typeof ctx?.provide === 'function') {
    ctx.provide('providerUsage', service)
  }

  registerRoute(ctx, service)
}

export {
  normalizeAntigravityUsage,
  normalizeClaudeUsage,
  normalizeCodexUsage,
  normalizeCommandCodeUsage,
  normalizeOpenCodeGoUsage,
  summarizeProvider,
  TRACKED_PROVIDERS,
} from './lib/providers.js'
export { createProviderUsageService } from './lib/readers.js'
