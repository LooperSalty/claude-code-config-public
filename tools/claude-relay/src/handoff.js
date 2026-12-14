// Reprise par Claude d'une conversation dont une partie a été servie par un modèle de secours.
import { RELAY_TOOL_ID_PREFIX } from './ids.js';

const RELAY_TEXT_PREFIX = '⚡ [Relais';

export const HANDOFF_NOTE = [
  '[Note claude-relay] Pendant que ta limite d\'usage était atteinte, un modèle gratuit de secours a pris le relais',
  'dans cette conversation. Chacun de ses messages commence par « ⚡ [Relais <modèle>] » (les appels d\'outils',
  'de ces messages sont aussi les siens). Tu as repris la main : si tu ne l\'as pas encore fait depuis ton retour, vérifie brièvement ce',
  'qu\'il a fait (fichiers modifiés, commandes lancées, affirmations) et corrige si besoin avant de poursuivre.',
].join(' ');

function isRelayBlock(block) {
  if (block.type === 'tool_use') return String(block.id).startsWith(RELAY_TOOL_ID_PREFIX);
  if (block.type === 'text') return block.text.startsWith(RELAY_TEXT_PREFIX);
  return false;
}

/** La conversation contient-elle des tours produits par le relais ? */
export function historyHasRelayContent(messages) {
  return (messages || []).some(
    (m) => m.role === 'assistant' && Array.isArray(m.content) && m.content.some(isRelayBlock),
  );
}

/** Ajoute la note de reprise en fin de prompt système (après les points de cache existants). */
export function withHandoffNote(body) {
  const note = { type: 'text', text: HANDOFF_NOTE };
  if (Array.isArray(body.system)) return { ...body, system: [...body.system, note] };
  if (typeof body.system === 'string' && body.system) {
    return { ...body, system: [{ type: 'text', text: body.system }, note] };
  }
  return { ...body, system: [note] };
}

function lastAssistant(messages) {
  for (let i = messages.length - 1; i >= 0; i -= 1) if (messages[i].role === 'assistant') return messages[i];
  return null;
}

function startsWithThinking(message) {
  const first = Array.isArray(message.content) ? message.content[0] : null;
  return Boolean(first && (first.type === 'thinking' || first.type === 'redacted_thinking'));
}

function withoutThinkingEdits(contextManagement) {
  if (!contextManagement?.edits) return contextManagement;
  const edits = contextManagement.edits.filter((e) => !String(e.type).startsWith('clear_thinking'));
  return edits.length ? { ...contextManagement, edits } : undefined;
}

/**
 * Si Claude reprend au milieu d'une boucle d'outils démarrée par le relais, le dernier message
 * assistant n'a pas de bloc thinking : l'API Anthropic refuserait la requête avec thinking actif.
 * On désactive alors le thinking pour cette seule requête.
 */
export function stripThinkingIfNeeded(body) {
  if (!body.thinking || body.thinking.type === 'disabled') return body;
  const messages = body.messages || [];
  const last = lastAssistant(messages);
  const tail = messages[messages.length - 1];
  const continuingToolLoop =
    tail?.role === 'user' && Array.isArray(tail.content) && tail.content.some((b) => b.type === 'tool_result');
  if (!last || !continuingToolLoop || startsWithThinking(last)) return body;
  const { thinking, context_management: cm, ...rest } = body;
  const nextCm = withoutThinkingEdits(cm);
  return nextCm ? { ...rest, context_management: nextCm } : rest;
}

/** Prépare une requête destinée à Claude quand l'historique contient du contenu du relais. */
export function prepareForClaude(body) {
  return stripThinkingIfNeeded(withHandoffNote(body));
}
