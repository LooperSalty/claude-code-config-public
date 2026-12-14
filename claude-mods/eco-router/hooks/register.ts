import type { EngineInterface, Register } from 'claude-code'

import { SCOUT_SPEC, WORKER_SPEC } from './agents'
import { COMMAND_SPEC, runEco } from './command'
import { denyText, isMutating, isScout } from './guard'
import { wantsPolicy, withPolicy } from './policy'
import { QUICK_SPEC, runQuick } from './quick'
import { routeSpawn } from './router'
import {
  loadSettings,
  readSettings,
  recordStats,
  refreshStatus,
  tokenDelta,
  totalTokens,
  trackedTier,
} from './stats'

/** Runs one setup step; a failure is logged and the others still run. */
async function attempt($: EngineInterface, what: string, step: () => Promise<unknown>) {
  try {
    await step()
  } catch (error) {
    $.ui.log(`eco-router: ${what} a échoué (${error instanceof Error ? error.message : String(error)})`)
  }
}

export const register: Register = on => {
  on('session.start', async ($, e, next) => {
    await attempt($, 'la lecture des réglages', () => loadSettings($))
    await attempt($, "l'enregistrement de eco-router:scout", () => $.agent.register(SCOUT_SPEC))
    await attempt($, "l'enregistrement de eco-router:worker", () => $.agent.register(WORKER_SPEC))
    await attempt($, "l'enregistrement de l'outil quick", () => $.tool.register(QUICK_SPEC))
    await attempt($, "l'enregistrement de /eco", () =>
      $.command.register({
        name: 'eco',
        description: COMMAND_SPEC.description,
        argumentHint: COMMAND_SPEC.argumentHint,
      }),
    )
    await attempt($, 'la ligne de statut', () => refreshStatus($))
    return next(e)
  })

  on('agent.spawn', routeSpawn).catch(($, e, next) => next(e))

  on('prompt.compose', async ($, e, next) => {
    const composed = await next(e)
    const { mode } = await readSettings($)
    return wantsPolicy(e, mode) ? withPolicy(composed, mode) : composed
  }).catch(($, e, next) => next(e))

  on('tool.call', { tool: 'mcp__eco-router__quick' }, ($, e) => runQuick($, e)).catch(() => ({
    deny: 'eco-router quick : erreur interne, réessaie ou fais la tâche toi-même.',
  }))

  on('tool.call', { tool: 'Bash' }, async ($, e, next) =>
    // If the scout list cannot be read, a subagent's command is refused rather than let through.
    isMutating(e.command) && (await isScout($, e.agentId).catch(() => true)) ? { deny: denyText(e.command) } : next(e),
  ).catch(($, e, next) => next(e))

  on('turn.complete', async ($, e, next) => {
    if (e.agentId !== undefined && e.usage !== undefined) {
      const tier = await trackedTier($, e.agentId)
      if (tier !== undefined) await recordStats($, tokenDelta(tier, totalTokens(e.usage)))
    }
    return next(e)
  }).catch(($, e, next) => next(e))

  on('command.run', { command: 'eco' }, ($, e) => runEco($, e.args))
}
