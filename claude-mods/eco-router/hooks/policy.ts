import type { PromptComposeInput, PromptComposeResult } from 'claude-code'

import type { EcoMode } from '../types'
import { SCOUT, WORKER } from './agents'
import { QUICK_TOOL } from './quick'

export const POLICY_ID = 'eco-router:policy'

/** The tool whose presence makes the delegation policy relevant. */
const AGENT_TOOL = 'Agent'

const BASE_POLICY = [
  '# Délégation économe (eco-router)',
  'Pour économiser les tokens, délègue avec l’outil Agent :',
  `- recherches, lectures volumineuses, exploration du code, listings, résumés → subagent_type \`${SCOUT}\` (Haiku) ;`,
  `- implémentation routinière, éditions mécaniques, tests, docs, scripts → \`${WORKER}\` (Sonnet), avec des consignes précises ;`,
  `- micro-tâche sur un texte déjà en main (reformuler, classer, extraire, résumer) → outil \`${QUICK_TOOL}\`.`,
  'Garde pour toi le raisonnement complexe, l’architecture, la sécurité, le débogage difficile et la synthèse finale. Ne délègue pas ce qui tient en un ou deux appels d’outil.',
].join('\n')

const MAX_ECO_LINE = `Mode max-eco : délègue aussi les tâches moyennes à \`${WORKER}\` ; n’agis toi-même que pour l’architecture, la sécurité et l’arbitrage final.`

export const policyText = (mode: EcoMode): string =>
  mode === 'max-eco' ? `${BASE_POLICY}\n${MAX_ECO_LINE}` : BASE_POLICY

/** Whether this render of the system prompt gets the policy: a mode on, the Agent tool offered, no teammate or bare prompt. */
export const wantsPolicy = (e: PromptComposeInput, mode: EcoMode): boolean =>
  mode !== 'off' &&
  e.tools.includes(AGENT_TOOL) &&
  !e.traits.includes('teammate') &&
  !e.traits.includes('bare')

/** Appends the policy as the last `session` section, replacing an earlier copy of it. */
export const withPolicy = (composed: PromptComposeResult, mode: EcoMode): PromptComposeResult => ({
  sections: [
    ...composed.sections.filter(section => section.id !== POLICY_ID),
    { id: POLICY_ID, text: policyText(mode), scope: 'session' },
  ],
})
