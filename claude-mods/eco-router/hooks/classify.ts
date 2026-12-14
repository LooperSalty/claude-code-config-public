import type { EcoMode, EcoTier } from '../types'

/** What the free keyword pass decides about a task. */
export type Verdict = EcoTier | 'parent' | 'ambiguous'

export type Classification = { verdict: Verdict; reason: string }

/** How far into a long prompt the keyword pass looks. */
const PROMPT_SCAN_CHARS = 1500

/** Security and architecture work: never leaves the parent model. */
const CRITICAL =
  /\b(architectur\w*|securi\w*|security|vulnerab\w*|pentest\w*|threat model\w*|cryptograph\w*|auth(entication|entification)?\b)/

/** Heavy reasoning: stays on the parent, except `max-eco` sends it to Sonnet. */
const HEAVY_DESCRIPTION =
  /\b(audit\w*|concept\w*|conception|concevoir|design|plan|planifi\w*|planning|strateg\w*|debug\w*|debogu\w*|diagnosti\w*|root cause|cause racine|race condition|deadlock|tradeoff\w*|compromis|review|revue)\b/
const HEAVY_PROMPT =
  /\b(audit\w*|conception|root cause|cause racine|race condition|deadlock|threat model)\b/

/** Routine implementation: Sonnet. */
const MEDIUM =
  /\b(implement\w*|ecri\w*|write|writing|corrig\w*|fix\w*|refactor\w*|test\w*|document\w*|script\w*|ajout\w*|add|modifi\w*|update|mettre a jour|renomm\w*|rename|migr\w*|convert\w*|gener\w*|generate|format\w*|creer|create)\b/

/** Reading and searching: Haiku. */
const LIGHT =
  /\b(cherch\w*|recherch\w*|search\w*|find|trouv\w*|list\w*|lire|lis|read\w*|explor\w*|resum\w*|summar\w*|locat\w*|localis\w*|grep|inventair\w*|inventory|scan\w*|where|ou est|overview|apercu|compt\w*|count\w*|inspect\w*|look ?up|survey)\b/

/** Lowercase, accents stripped, so `résumer` and `resumer` match alike. */
export const normalize = (text: string): string =>
  text.normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase()

const MEDIUM_HIT: Classification = { verdict: 'sonnet', reason: 'implémentation routinière' }
const LIGHT_HIT: Classification = { verdict: 'haiku', reason: 'recherche/lecture' }

/**
 * Keyword verdict of one text: heavy first, then whichever of the medium and
 * light words comes first (the leading verb names the task); `undefined` when
 * none hits.
 */
const verdictOf = (text: string, heavy: RegExp): Classification | undefined => {
  if (heavy.test(text)) return { verdict: 'parent', reason: 'raisonnement lourd' }

  const medium = text.search(MEDIUM)
  const light = text.search(LIGHT)
  if (medium < 0 && light < 0) return undefined
  if (medium < 0) return LIGHT_HIT
  if (light < 0) return MEDIUM_HIT
  return light < medium ? LIGHT_HIT : MEDIUM_HIT
}

/**
 * The free pass: the short description decides first, the head of the prompt
 * second; a security or architecture word anywhere pins the parent.
 */
export const classify = (description: string, prompt: string): Classification => {
  const desc = normalize(description)
  const head = normalize(prompt.slice(0, PROMPT_SCAN_CHARS))

  if (CRITICAL.test(desc) || CRITICAL.test(head)) {
    return { verdict: 'parent', reason: 'sécurité/architecture' }
  }
  if (HEAVY_PROMPT.test(head)) return { verdict: 'parent', reason: 'raisonnement lourd' }

  return (
    verdictOf(desc, HEAVY_DESCRIPTION) ??
    verdictOf(head, HEAVY_PROMPT) ?? { verdict: 'ambiguous', reason: 'aucun mot-clé' }
  )
}

/** Whether the task names security or architecture work (kept on the parent even in max-eco). */
export const isCritical = (description: string, prompt: string): boolean =>
  CRITICAL.test(normalize(description)) ||
  CRITICAL.test(normalize(prompt.slice(0, PROMPT_SCAN_CHARS)))

/**
 * What the mode makes of a verdict: the model to route to, or `undefined` to
 * leave the spawn on the parent. `ambiguous` comes back for the LLM pass.
 */
export const applyMode = (
  mode: EcoMode,
  found: Classification,
  isCriticalTask: boolean,
): EcoTier | 'parent' | 'ambiguous' => {
  if (mode === 'off') return 'parent'
  if (mode === 'equilibre') return found.verdict

  if (found.verdict === 'ambiguous') return 'sonnet'
  if (found.verdict === 'parent') return isCriticalTask ? 'parent' : 'sonnet'
  return found.verdict
}

const TIER_RANK: Readonly<Record<EcoTier, number>> = { haiku: 1, sonnet: 2 }

/** Rank of a model id or alias: haiku 1, sonnet 2, everything else (opus, fable, unknown) 3. */
export const rankOf = (model: string): number => {
  const name = model.toLowerCase()
  if (name.includes('haiku')) return TIER_RANK.haiku
  if (name.includes('sonnet')) return TIER_RANK.sonnet
  return 3
}

/** A route only ever goes down: never onto a model as costly as the parent's. */
export const isDowngrade = (tier: EcoTier, parentModel: string): boolean =>
  TIER_RANK[tier] < rankOf(parentModel)

/** Reads the one-word answer of the LLM pass. */
export const parseLlmVerdict = (text: string): EcoTier | 'parent' => {
  const word = normalize(text).match(/\b(haiku|sonnet|opus|parent)\b/)?.[1]
  if (word === 'haiku' || word === 'sonnet') return word
  return 'parent'
}
