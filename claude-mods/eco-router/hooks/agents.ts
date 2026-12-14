import type { EcoTier } from '../types'

export const SCOUT = 'eco-router:scout'
export const WORKER = 'eco-router:worker'

/** The cheap model each of this plugin's agent types runs on. */
export const OWN_AGENT_TIERS: Readonly<Record<string, EcoTier>> = {
  [SCOUT]: 'haiku',
  [WORKER]: 'sonnet',
}

/** The tools the scout reads with; Bash is held to read-only commands by guard.ts. */
export const SCOUT_TOOLS = ['Read', 'Grep', 'Glob', 'Bash', 'WebFetch', 'WebSearch'] as const

const SCOUT_PROMPT = [
  'Tu es un éclaireur en lecture seule, rapide et économe.',
  "Mission : trouver et rapporter l'information demandée, rien de plus.",
  'Règles :',
  '- ne modifie aucun fichier ; Bash uniquement pour des commandes de lecture (ls, cat, rg, git log/status/diff…) ;',
  '- cible tes lectures : Grep/Glob d’abord, puis seulement les passages utiles ;',
  '- arrête-toi dès que tu as la réponse.',
  'Réponds en français, de façon compacte : la conclusion d’abord, puis les preuves en `chemin:ligne` avec des extraits courts. Pas de préambule.',
].join('\n')

const WORKER_PROMPT = [
  'Tu es un exécutant fiable et économe.',
  'Tu réalises exactement la tâche décrite, sans élargir le périmètre.',
  'Lis le code environnant avant d’éditer et respecte son style ; fais des changements minimaux.',
  'Vérifie ton travail (tests, build ou lint) quand c’est possible.',
  'Si la consigne est ambiguë ou demande une décision d’architecture, arrête-toi et explique ce qui bloque au lieu de deviner.',
  'Rapport final en français, compact : ce qui a été fait, les fichiers modifiés, le résultat des vérifications.',
].join('\n')

export const SCOUT_SPEC = {
  name: 'scout',
  description:
    "Éclaireur économe (Haiku) : recherche dans le code ou le web, lecture et résumé de fichiers volumineux, exploration, inventaires et listings. Lecture seule. À préférer pour toute collecte d'information.",
  prompt: SCOUT_PROMPT,
  tools: SCOUT_TOOLS,
  model: 'haiku',
  omitClaudeMd: true,
} as const

export const WORKER_SPEC = {
  name: 'worker',
  description:
    'Exécutant économe (Sonnet) : implémentation routinière bien spécifiée, éditions mécaniques, renommages, tests, documentation, scripts. Donne-lui des consignes précises (fichiers, comportement attendu).',
  prompt: WORKER_PROMPT,
  model: 'sonnet',
} as const
