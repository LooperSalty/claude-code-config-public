import { atom, read, update } from 'claude-code'
import type { EngineInterface, ModelUsage } from 'claude-code'

import type { EcoMode, EcoSettings, EcoStats, EcoTier } from '../types'

type $ = EngineInterface

export const MODES: readonly EcoMode[] = ['off', 'equilibre', 'max-eco']

export const DEFAULT_SETTINGS: EcoSettings = { mode: 'equilibre', isLlmClassify: true }

export const EMPTY_STATS: EcoStats = {
  delegated: { haiku: 0, sonnet: 0 },
  autoRouted: 0,
  tokens: { haiku: 0, sonnet: 0 },
  quickCalls: 0,
  quickTokens: 0,
}

/** How many delegated agents are remembered for token attribution. */
const TRACKED_LIMIT = 200

const STORE_SETTINGS = 'settings'
const STORE_LIFETIME = 'lifetime'

const settings = atom({ plugin: 'eco-router', key: 'settings' } as const, DEFAULT_SETTINGS)
const stats = atom({ plugin: 'eco-router', key: 'stats' } as const, EMPTY_STATS)
const tracked = atom({ plugin: 'eco-router', key: 'tracked' } as const, {})

export const isMode = (value: unknown): value is EcoMode =>
  typeof value === 'string' && (MODES as readonly string[]).includes(value)

/** Every token the call was billed for, cache reads and writes included. */
export const totalTokens = (usage: ModelUsage): number =>
  usage.input_tokens +
  usage.output_tokens +
  usage.cache_read_input_tokens +
  usage.cache_creation_input_tokens

/** Stored settings checked field by field: anything off falls back to the default. */
export const asSettings = (value: unknown): EcoSettings => {
  const stored = value as Partial<EcoSettings> | undefined
  return {
    mode: isMode(stored?.mode) ? stored.mode : DEFAULT_SETTINGS.mode,
    isLlmClassify:
      typeof stored?.isLlmClassify === 'boolean'
        ? stored.isLlmClassify
        : DEFAULT_SETTINGS.isLlmClassify,
  }
}

/** Settings kept across sessions, loaded into this session's state. */
export async function loadSettings($: $): Promise<EcoSettings> {
  const loaded = asSettings(await $.store.get(STORE_SETTINGS))
  await update($, settings, () => loaded)
  return loaded
}

export async function readSettings($: $): Promise<EcoSettings> {
  return read($, settings)
}

export async function readSessionStats($: $): Promise<EcoStats> {
  return read($, stats)
}

export async function saveSettings($: $, next: EcoSettings): Promise<void> {
  await update($, settings, () => next)
  await $.store.set(STORE_SETTINGS, next)
}

export const addStats = (a: EcoStats, b: EcoStats): EcoStats => ({
  delegated: {
    haiku: a.delegated.haiku + b.delegated.haiku,
    sonnet: a.delegated.sonnet + b.delegated.sonnet,
  },
  autoRouted: a.autoRouted + b.autoRouted,
  tokens: { haiku: a.tokens.haiku + b.tokens.haiku, sonnet: a.tokens.sonnet + b.tokens.sonnet },
  quickCalls: a.quickCalls + b.quickCalls,
  quickTokens: a.quickTokens + b.quickTokens,
})

const num = (n: unknown): number => (typeof n === 'number' && Number.isFinite(n) ? n : 0)

export const asStats = (value: unknown): EcoStats => {
  const v = value as Partial<EcoStats> | undefined
  return {
    delegated: { haiku: num(v?.delegated?.haiku), sonnet: num(v?.delegated?.sonnet) },
    autoRouted: num(v?.autoRouted),
    tokens: { haiku: num(v?.tokens?.haiku), sonnet: num(v?.tokens?.sonnet) },
    quickCalls: num(v?.quickCalls),
    quickTokens: num(v?.quickTokens),
  }
}

export async function readLifetime($: $): Promise<EcoStats> {
  return asStats(await $.store.get(STORE_LIFETIME))
}

/** Adds a delta to this session's stats and to the lifetime totals, then refreshes the status line. */
export async function recordStats($: $, delta: EcoStats): Promise<void> {
  await update($, stats, current => addStats(current, delta))
  const lifetime = await readLifetime($)
  await $.store.set(STORE_LIFETIME, addStats(lifetime, delta))
  await refreshStatus($)
}

export async function resetStats($: $): Promise<void> {
  await update($, stats, () => EMPTY_STATS)
  await $.store.set(STORE_LIFETIME, EMPTY_STATS)
  await refreshStatus($)
}

export const delegationDelta = (tier: EcoTier, isAuto: boolean): EcoStats => ({
  ...EMPTY_STATS,
  delegated: { ...EMPTY_STATS.delegated, [tier]: 1 },
  autoRouted: isAuto ? 1 : 0,
})

export const tokenDelta = (tier: EcoTier, tokens: number): EcoStats => ({
  ...EMPTY_STATS,
  tokens: { ...EMPTY_STATS.tokens, [tier]: tokens },
})

export const quickDelta = (tokens: number): EcoStats => ({
  ...EMPTY_STATS,
  quickCalls: 1,
  quickTokens: tokens,
})

/** Remembers which cheap model an agent runs on, keeping the newest entries only. */
export async function track($: $, agentId: string, tier: EcoTier): Promise<void> {
  await update($, tracked, current => {
    const entries = [...Object.entries(current), [agentId, tier] as const]
    return Object.fromEntries(entries.slice(-TRACKED_LIMIT))
  })
}

export async function trackedTier($: $, agentId: string): Promise<EcoTier | undefined> {
  return (await read($, tracked))[agentId]
}

export const statusText = (mode: EcoMode, current: EcoStats): string =>
  mode === 'off'
    ? '💸 éco: off'
    : `💸 éco: ${current.delegated.haiku}→haiku ${current.delegated.sonnet}→sonnet`

export async function refreshStatus($: $): Promise<void> {
  const { mode } = await read($, settings)
  $.ui.status(statusText(mode, await read($, stats)))
}

const formatTokens = (n: number): string =>
  n >= 1_000_000 ? `${(n / 1_000_000).toFixed(1)}M` : n >= 1000 ? `${(n / 1000).toFixed(1)}k` : `${n}`

export const describeStats = (title: string, s: EcoStats): string =>
  [
    title,
    `  • Haiku  : ${s.delegated.haiku} agent(s), ${formatTokens(s.tokens.haiku)} tokens`,
    `  • Sonnet : ${s.delegated.sonnet} agent(s), ${formatTokens(s.tokens.sonnet)} tokens`,
    `  • Routage auto : ${s.autoRouted} spawn(s) rétrogradé(s)`,
    `  • Outil quick : ${s.quickCalls} appel(s), ${formatTokens(s.quickTokens)} tokens`,
  ].join('\n')
