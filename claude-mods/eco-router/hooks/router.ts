import type { AgentSpawnInput, AgentSpawnResult, EngineInterface } from 'claude-code'

import type { EcoSettings, EcoTier } from '../types'
import { OWN_AGENT_TIERS, SCOUT } from './agents'
import { applyMode, classify, isCritical, isDowngrade, parseLlmVerdict, rankOf } from './classify'
import { rememberScout } from './guard'
import { delegationDelta, readSettings, recordStats, track } from './stats'

type $ = EngineInterface

/**
 * The agent types the router may move to a cheaper model. Anything else, a
 * namespaced type above all (`ecc:planner`), keeps the model its definition
 * chose: the allowlist is the guard.
 */
export const ROUTABLE_TYPES: ReadonlySet<string> = new Set(['general-purpose', 'claude', 'Explore'])

/** Explore only ever goes down to Haiku: it reads, it never needs Sonnet. */
const HAIKU_ONLY_TYPES: ReadonlySet<string> = new Set(['Explore'])

const LLM_MODEL = 'haiku'
const LLM_MAX_TOKENS = 8
const LLM_TIMEOUT_MS = 4000
const LLM_TASK_CHARS = 1200
const DESCRIPTION_CHARS = 48

const LLM_SYSTEM =
  'Tu choisis le modèle le moins cher capable de faire une tâche de sous-agent. Réponds par un seul mot : haiku (recherche, lecture, résumé, listing), sonnet (implémentation routinière, tests, docs, scripts) ou opus (raisonnement complexe, architecture, sécurité, débogage difficile).'

/** Whether this spawn is one the router may decide: a fresh, unpinned spawn of an allowlisted type. */
export const isRoutable = (e: AgentSpawnInput): boolean =>
  e.model === undefined &&
  !e.fork &&
  e.isTeammate !== true &&
  e.resume === undefined &&
  e.workflow === undefined &&
  ROUTABLE_TYPES.has(e.subagentType)

/** The cheap tier a model name stands for, if it is one. */
const tierOfModel = (model: string): EcoTier | undefined => {
  const rank = rankOf(model)
  return rank === 1 ? 'haiku' : rank === 2 ? 'sonnet' : undefined
}

const shorten = (text: string): string =>
  text.length > DESCRIPTION_CHARS ? `${text.slice(0, DESCRIPTION_CHARS - 1)}…` : text

/** One cheap Haiku call for a task the keywords could not place; `parent` on any failure. */
async function askLlm($: $, e: AgentSpawnInput): Promise<EcoTier | 'parent'> {
  const task = `${e.description}\n\n${e.prompt.slice(0, LLM_TASK_CHARS)}`
  const reply = await $.model.complete({
    model: LLM_MODEL,
    system: LLM_SYSTEM,
    prompt: `Tâche :\n${task}\n\nModèle ?`,
    maxTokens: LLM_MAX_TOKENS,
    effort: 'low',
    timeoutMs: LLM_TIMEOUT_MS,
  })
  return reply.isAnswered ? parseLlmVerdict(reply.text) : 'parent'
}

/** The cheaper model this spawn should run on, or `undefined` to leave it on the parent's. */
export async function chooseTier(
  $: $,
  e: AgentSpawnInput,
  current: EcoSettings,
): Promise<EcoTier | undefined> {
  if (current.mode === 'off' || !isRoutable(e)) return undefined

  const found = classify(e.description, e.prompt)
  const decided = applyMode(current.mode, found, isCritical(e.description, e.prompt))
  const tier =
    decided === 'ambiguous' ? (current.isLlmClassify ? await askLlm($, e) : 'parent') : decided

  if (tier === 'parent') return undefined
  const capped: EcoTier = HAIKU_ONLY_TYPES.has(e.subagentType) ? 'haiku' : tier
  return isDowngrade(capped, e.parentModel) ? capped : undefined
}

/** Records a started agent that runs on a cheap model, whether routed or of this plugin's own types. */
async function recordStart(
  $: $,
  result: AgentSpawnResult,
  tier: EcoTier,
  isAuto: boolean,
): Promise<void> {
  if (result.deny !== undefined || result.agentId === undefined) return
  await track($, result.agentId, tier)
  await recordStats($, delegationDelta(tier, isAuto))
}

/** A spawn of eco-router:scout or :worker: runs as asked, tracked for the stats and the scout guard. */
async function spawnOwn(
  $: $,
  e: AgentSpawnInput,
  next: (e: AgentSpawnInput) => Promise<AgentSpawnResult>,
  ownTier: EcoTier,
): Promise<AgentSpawnResult> {
  const result = await next(e)
  const tier = e.model === undefined ? ownTier : tierOfModel(e.model)
  if (tier !== undefined) await recordStart($, result, tier, false)
  if (e.subagentType === SCOUT && result.agentId !== undefined) {
    await rememberScout($, result.agentId)
  }
  return result
}

/** The `agent.spawn` hook: routes eligible spawns down, tracks every cheap agent it sees start. */
export async function routeSpawn(
  $: $,
  e: AgentSpawnInput,
  next: (e: AgentSpawnInput) => Promise<AgentSpawnResult>,
): Promise<AgentSpawnResult> {
  const ownTier = OWN_AGENT_TIERS[e.subagentType]
  if (ownTier !== undefined) return spawnOwn($, e, next, ownTier)

  const tier = await chooseTier($, e, await readSettings($))
  if (tier === undefined) return next(e)

  const result = await next({ ...e, model: tier })
  if (result.deny === undefined) $.ui.toast(`💸 ${shorten(e.description)} → ${tier}`)
  await recordStart($, result, tier, true)
  return result
}
