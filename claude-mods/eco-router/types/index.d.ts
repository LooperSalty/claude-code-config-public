export type EcoMode = 'off' | 'equilibre' | 'max-eco'

export type EcoTier = 'haiku' | 'sonnet'

export type EcoTierCounts = { haiku: number; sonnet: number }

export type EcoStats = {
  /** Sous-agents lancés sur un modèle économe (routage auto + types eco-router). */
  delegated: EcoTierCounts
  /** Parmi eux, ceux que le routage automatique a rétrogradés. */
  autoRouted: number
  /** Tokens consommés par ces sous-agents, par modèle. */
  tokens: EcoTierCounts
  quickCalls: number
  quickTokens: number
}

export type EcoSettings = { mode: EcoMode; isLlmClassify: boolean }

declare module 'claude-code' {
  interface PluginState {
    'eco-router': {
      settings: EcoSettings
      stats: EcoStats
      /** agentId → modèle économe sur lequel il tourne, pour attribuer ses tokens. */
      tracked: Record<string, EcoTier>
      /** Les agentId des scouts lancés, tenus en lecture seule. */
      scouts: string[]
    }
  }
}
