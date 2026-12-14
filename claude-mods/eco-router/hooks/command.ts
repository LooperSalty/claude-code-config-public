import type { CommandRunResult, EngineInterface } from 'claude-code'

import type { EcoMode, EcoSettings } from '../types'
import { normalize } from './classify'
import {
  describeStats,
  readLifetime,
  readSessionStats,
  readSettings,
  refreshStatus,
  resetStats,
  saveSettings,
} from './stats'

type $ = EngineInterface

export const COMMAND_SPEC = {
  name: 'eco',
  description: 'eco-router : stats des économies, mode de délégation (off / equilibre / max-eco).',
  argumentHint: '[off|equilibre|max-eco|llm on|llm off|reset]',
} as const

const MODE_ALIASES: Readonly<Record<string, EcoMode>> = {
  off: 'off',
  equilibre: 'equilibre',
  balanced: 'equilibre',
  'max-eco': 'max-eco',
  max: 'max-eco',
  maxeco: 'max-eco',
}

const MODE_LABELS: Readonly<Record<EcoMode, string>> = {
  off: 'off (aucun routage, pas de consigne de délégation)',
  equilibre: 'équilibre (recherche → Haiku, routine → Sonnet, lourd → modèle parent)',
  'max-eco': 'max-eco (tout ce qui n’est ni sécurité ni architecture part sur Sonnet ou Haiku)',
}

const HELP = [
  'Usage : /eco [off|equilibre|max-eco] · /eco llm on|off · /eco reset',
  '  llm : classe les tâches ambiguës avec un appel Haiku de quelques tokens.',
].join('\n')

async function overview($: $): Promise<string> {
  const current = await readSettings($)
  return [
    `💸 eco-router, mode : ${MODE_LABELS[current.mode]}`,
    `Classement LLM des cas ambigus : ${current.isLlmClassify ? 'activé' : 'désactivé'}`,
    describeStats('Cette session :', await readSessionStats($)),
    describeStats('Depuis le début :', await readLifetime($)),
    HELP,
  ].join('\n')
}

async function change($: $, patch: Partial<EcoSettings>, text: string): Promise<CommandRunResult> {
  const current = await readSettings($)
  await saveSettings($, { ...current, ...patch })
  await refreshStatus($)
  return { text }
}

/** Serves `/eco` and its arguments. */
export async function runEco($: $, args: string): Promise<CommandRunResult> {
  const words = normalize(args).trim().split(/\s+/).filter(word => word !== '')
  const [first, second] = words

  if (first === undefined || first === 'stats') return { text: await overview($) }

  const mode = MODE_ALIASES[first]
  if (mode !== undefined && words.length === 1) {
    return change($, { mode }, `💸 Mode eco-router : ${MODE_LABELS[mode]}.`)
  }
  if (first === 'llm' && (second === 'on' || second === 'off')) {
    const isOn = second === 'on'
    return change($, { isLlmClassify: isOn }, `💸 Classement LLM des cas ambigus ${isOn ? 'activé' : 'désactivé'}.`)
  }
  if (first === 'reset' && words.length === 1) {
    await resetStats($)
    return { text: '💸 Statistiques remises à zéro (session et cumul).' }
  }
  return { text: `Argument inconnu : « ${args.trim()} ».\n${HELP}` }
}
