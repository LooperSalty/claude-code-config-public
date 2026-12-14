import type { EngineInterface, ModelCompleteResult } from 'claude-code'

import { quickDelta, recordStats, totalTokens } from './stats'

type $ = EngineInterface

export const QUICK_TOOL = 'mcp__eco-router__quick'

const QUICK_MODEL = 'haiku'
const DEFAULT_MAX_TOKENS = 1024
const MAX_MAX_TOKENS = 8192
const MAX_TASK_CHARS = 2000
const MAX_TEXT_CHARS = 200_000
const QUICK_TIMEOUT_MS = 90_000

const QUICK_SYSTEM =
  'Tu exécutes une micro-tâche textuelle sur le texte fourni : reformuler, classer, extraire, résumer, traduire. Réponds directement avec le résultat, sans préambule ni commentaire. Garde la langue demandée (français par défaut).'

export const QUICK_SPEC = {
  name: 'quick',
  description:
    "Micro-tâche textuelle sur Haiku, sans lancer d'agent : reformuler, classer, extraire, résumer ou traduire un texte que tu as déjà en main. Beaucoup moins cher que de le faire toi-même sur un long texte. Pas d'accès aux fichiers ni aux outils : passe le texte dans `text`.",
  inputSchema: {
    type: 'object',
    properties: {
      task: { type: 'string', description: "L'instruction, ex. « résume en 5 puces », « extrais les URLs en JSON »." },
      text: { type: 'string', description: 'Le texte sur lequel travailler.' },
      maxTokens: { type: 'integer', minimum: 1, maximum: MAX_MAX_TOKENS, description: 'Plafond de la réponse (1024 par défaut).' },
    },
    required: ['task', 'text'],
  },
  isDeferred: false,
} as const

export type QuickArgs = { task: string; text: string; maxTokens: number }

/** Checks the model's arguments; a string is the refusal to send back. */
export const parseQuickArgs = (e: Record<string, unknown>): QuickArgs | string => {
  const { task, text, maxTokens } = e
  if (typeof task !== 'string' || task.trim() === '') return '`task` doit être une instruction non vide.'
  if (typeof text !== 'string' || text.trim() === '') return '`text` doit être un texte non vide.'
  if (task.length > MAX_TASK_CHARS) return `\`task\` dépasse ${MAX_TASK_CHARS} caractères.`
  if (text.length > MAX_TEXT_CHARS) {
    return `\`text\` dépasse ${MAX_TEXT_CHARS} caractères : découpe-le ou délègue à eco-router:scout.`
  }
  if (maxTokens !== undefined && (!Number.isInteger(maxTokens) || (maxTokens as number) < 1)) {
    return '`maxTokens` doit être un entier positif.'
  }
  const cap = Math.min((maxTokens as number | undefined) ?? DEFAULT_MAX_TOKENS, MAX_MAX_TOKENS)
  return { task: task.trim(), text, maxTokens: cap }
}

const failureText = (reply: Exclude<ModelCompleteResult, { isAnswered: true }>): string => {
  if (reply.reason === 'api-error') return `erreur API (${reply.error}, statut ${reply.status ?? '—'})`
  if (reply.reason === 'empty-reply') return 'réponse vide'
  return 'appel interrompu ou délai dépassé'
}

/** Serves one `quick` call: `{ result }` with the answer and its cost, or `{ deny }` saying why not. */
export async function runQuick(
  $: $,
  e: Record<string, unknown>,
): Promise<{ result: string } | { deny: string }> {
  const args = parseQuickArgs(e)
  if (typeof args === 'string') return { deny: `eco-router quick : ${args}` }

  const reply = await $.model.complete({
    model: QUICK_MODEL,
    system: QUICK_SYSTEM,
    prompt: `Tâche : ${args.task}\n\nTexte :\n${args.text}`,
    maxTokens: args.maxTokens,
    timeoutMs: QUICK_TIMEOUT_MS,
  })
  const spent = totalTokens(reply.usage)
  await recordStats($, quickDelta(spent))

  if (!reply.isAnswered) return { deny: `eco-router quick : échec, ${failureText(reply)}.` }
  const footer = `[haiku · ${reply.usage.input_tokens} in / ${reply.usage.output_tokens} out tokens]`
  return { result: `${reply.text}\n\n${footer}` }
}
