// Traduction des réponses OpenAI Chat Completions -> format Anthropic Messages.
import { sseEvent } from './sse.js';
import { newRelayToolId, newMessageId } from './ids.js';

const FINISH_TO_STOP = { length: 'max_tokens', stop: 'end_turn', content_filter: 'end_turn' };
const PING_INTERVAL_MS = 5000;
const REASONING_COMMIT_MS = 10_000;

/** Parse les arguments d'un tool call, en réparant les défauts courants des petits modèles. */
export function parseToolArguments(raw) {
  const text = (raw || '').trim();
  if (!text) return {};
  const candidates = [
    text,
    text.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, ''),
    text.replace(/,\s*([}\]])/g, '$1'),
  ];
  for (const candidate of candidates) {
    try {
      const value = JSON.parse(candidate);
      return value && typeof value === 'object' && !Array.isArray(value) ? value : { value };
    } catch {
      // essai suivant
    }
  }
  return {};
}

export function relayTagText(tagTemplate, label) {
  return tagTemplate ? `${tagTemplate.replace('{model}', label)}\n\n` : '';
}

function stopReason(finishReason, hasTools) {
  if (hasTools) return 'tool_use';
  return FINISH_TO_STOP[finishReason] || 'end_turn';
}

/**
 * Machine à états qui convertit les chunks de streaming OpenAI en événements SSE Anthropic.
 * Rien n'est émis avant le premier contenu réel : tant que `committed` est faux,
 * l'appelant peut encore basculer sur un autre provider.
 */
export function createStreamTranslator({ model, label, tagTemplate, names, estimatedInputTokens }) {
  let committed = false;
  let blockIndex = -1;
  let textOpen = false;
  let finishReason = null;
  let usage = null;
  let lastPing = 0;
  let toolCalls = [];
  const startedAt = Date.now();

  const messageStart = () =>
    sseEvent('message_start', {
      message: {
        id: newMessageId(),
        type: 'message',
        role: 'assistant',
        model,
        content: [],
        stop_reason: null,
        stop_sequence: null,
        usage: { input_tokens: estimatedInputTokens, output_tokens: 0 },
      },
    });

  function commit() {
    if (committed) return '';
    committed = true;
    return messageStart();
  }

  function openText({ separator = true } = {}) {
    textOpen = true;
    blockIndex += 1;
    const tag = relayTagText(tagTemplate, label);
    return (
      sseEvent('content_block_start', { index: blockIndex, content_block: { type: 'text', text: '' } }) +
      sseEvent('content_block_delta', {
        index: blockIndex,
        delta: { type: 'text_delta', text: separator ? tag : tag.trim() || '⚡' },
      })
    );
  }

  // Un nouvel id = un nouvel appel (certains providers envoient des appels parallèles avec le
  // même index) ; un fragment sans id complète l'appel de même index, sinon le dernier.
  function findTarget(tc) {
    if (tc.id) return toolCalls.findIndex((t) => t.id === tc.id);
    for (let i = toolCalls.length - 1; i >= 0; i -= 1) {
      if (tc.index == null || toolCalls[i].index === tc.index) return i;
    }
    return -1;
  }

  function collectToolDelta(tc) {
    const target = findTarget(tc);
    const name = tc.function?.name || '';
    const args = tc.function?.arguments || '';
    if (target === -1) {
      toolCalls = [...toolCalls, { id: tc.id || null, index: tc.index ?? null, name, args }];
      return;
    }
    toolCalls = toolCalls.map((t, i) => (i === target ? { ...t, name: t.name || name, args: t.args + args } : t));
  }

  function push(chunk) {
    if (chunk.usage) usage = chunk.usage;
    const choice = chunk.choices?.[0];
    if (!choice) return '';
    if (choice.finish_reason) finishReason = choice.finish_reason;
    const delta = choice.delta || {};
    let out = '';
    if (typeof delta.content === 'string' && delta.content.length) {
      out += commit();
      if (!textOpen) out += openText();
      out += sseEvent('content_block_delta', { index: blockIndex, delta: { type: 'text_delta', text: delta.content } });
    }
    for (const tc of delta.tool_calls || []) collectToolDelta(tc);
    if (delta.reasoning || delta.reasoning_content) out += keepAlive();
    return out;
  }

  // Le raisonnement n'est pas retransmis (pas de signature Anthropic valide) : après un
  // délai de grâce (pendant lequel on peut encore changer de provider), on engage le flux
  // et on envoie des pings pour que Claude Code voie qu'il est vivant.
  function keepAlive() {
    const now = Date.now();
    if (!committed && now - startedAt < REASONING_COMMIT_MS) return '';
    if (committed && now - lastPing < PING_INTERVAL_MS) return '';
    lastPing = now;
    return commit() + sseEvent('ping', {});
  }

  function finish({ complete = true } = {}) {
    const toolEntries = toolCalls.filter((t) => t.name).map((t) => [t.index, t]);
    let out = '';
    if (!committed && !toolEntries.length) {
      throw Object.assign(new Error('réponse vide du modèle de relais'), { retryable: true });
    }
    if (!finishReason && !complete) {
      throw Object.assign(new Error('flux du modèle de relais interrompu avant la fin'), { retryable: true });
    }
    out += commit();
    // Toujours un bloc texte marqué : c'est le seul indice visible par Claude à son retour.
    if (blockIndex === -1) {
      out += openText({ separator: !toolEntries.length });
      if (!toolEntries.length) {
        out += sseEvent('content_block_delta', {
          index: blockIndex,
          delta: { type: 'text_delta', text: '(le modèle de relais n\'a rien répondu, relance ta demande)' },
        });
      }
    }
    if (textOpen) out += sseEvent('content_block_stop', { index: blockIndex });
    for (const [, tool] of toolEntries) {
      blockIndex += 1;
      out += sseEvent('content_block_start', {
        index: blockIndex,
        content_block: { type: 'tool_use', id: newRelayToolId(), name: names.decode(tool.name), input: {} },
      });
      out += sseEvent('content_block_delta', {
        index: blockIndex,
        delta: { type: 'input_json_delta', partial_json: JSON.stringify(parseToolArguments(tool.args)) },
      });
      out += sseEvent('content_block_stop', { index: blockIndex });
    }
    out += sseEvent('message_delta', {
      delta: { stop_reason: stopReason(finishReason, toolEntries.length > 0), stop_sequence: null },
      usage: {
        input_tokens: usage?.prompt_tokens ?? estimatedInputTokens,
        output_tokens: usage?.completion_tokens ?? 0,
      },
    });
    out += sseEvent('message_stop', {});
    return out;
  }

  return { push, finish, isCommitted: () => committed };
}

/** Réponse non-streamée OpenAI -> message Anthropic complet. */
export function completionToMessage(completion, { model, label, tagTemplate, names, estimatedInputTokens }) {
  const message = completion.choices?.[0]?.message || {};
  const toolCalls = (message.tool_calls || []).filter((tc) => tc.function?.name);
  const text = typeof message.content === 'string' ? message.content : '';
  if (!text && !toolCalls.length) {
    throw Object.assign(new Error('réponse vide du modèle de relais'), { retryable: true });
  }
  const tag = relayTagText(tagTemplate, label);
  const content = [
    ...(text || tag ? [{ type: 'text', text: (tag + text).trim() }] : []),
    ...toolCalls.map((tc) => ({
      type: 'tool_use',
      id: newRelayToolId(),
      name: names.decode(tc.function.name),
      input: parseToolArguments(tc.function.arguments),
    })),
  ];
  return {
    id: newMessageId(),
    type: 'message',
    role: 'assistant',
    model,
    content,
    stop_reason: stopReason(completion.choices?.[0]?.finish_reason, toolCalls.length > 0),
    stop_sequence: null,
    usage: {
      input_tokens: completion.usage?.prompt_tokens ?? estimatedInputTokens,
      output_tokens: completion.usage?.completion_tokens ?? 0,
    },
  };
}
