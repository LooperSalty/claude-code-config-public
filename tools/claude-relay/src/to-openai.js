// Traduction d'une requête Anthropic Messages -> OpenAI Chat Completions.
import { providerToolId, createToolNameMap } from './ids.js';
import { sanitizeSchema } from './schema.js';

const IMAGE_PLACEHOLDER = "[image omise : le modèle de relais ne voit pas les images]";

export const RELAY_PREAMBLE = [
  'NOTE DU RELAIS : tu remplaces temporairement Claude, dont la limite d\'usage est atteinte.',
  'Continue la conversation et la tâche en cours exactement là où elles en sont, en respectant',
  'les instructions ci-dessous. Appelle les outils avec des arguments JSON valides qui respectent',
  'leur schéma. Sois prudent : pas d\'action destructive ou irréversible sans confirmation explicite.',
].join(' ');

function blocksToText(blocks) {
  if (typeof blocks === 'string') return blocks;
  if (!Array.isArray(blocks)) return '';
  return blocks
    .filter((b) => b && b.type === 'text')
    .map((b) => b.text)
    .join('\n\n');
}

function imagePart(block, vision) {
  if (!vision) return { type: 'text', text: IMAGE_PLACEHOLDER };
  const src = block.source || {};
  const url = src.type === 'url' ? src.url : `data:${src.media_type};base64,${src.data}`;
  return { type: 'image_url', image_url: { url } };
}

function toolResultText(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return content == null ? '' : JSON.stringify(content);
  return content
    .map((b) => {
      if (b.type === 'text') return b.text;
      if (b.type === 'image') return IMAGE_PLACEHOLDER;
      if (b.type === 'tool_reference') return `[outil chargé : ${b.tool_name}]`;
      return `[bloc ${b.type} omis]`;
    })
    .join('\n');
}

/** Noms des outils "différés" que Claude Code a chargés via ToolSearch (blocs tool_reference). */
export function loadedToolNames(messages) {
  const names = new Set();
  for (const msg of messages || []) {
    if (!Array.isArray(msg.content)) continue;
    for (const block of msg.content) {
      if (block.type !== 'tool_result' || !Array.isArray(block.content)) continue;
      for (const inner of block.content) {
        if (inner.type === 'tool_reference' && inner.tool_name) names.add(inner.tool_name);
      }
    }
  }
  return names;
}

function convertUser(msg, ctx) {
  if (typeof msg.content === 'string') return [{ role: 'user', content: msg.content }];
  const toolMessages = [];
  const parts = [];
  for (const block of msg.content) {
    if (block.type === 'tool_result') {
      const text = toolResultText(block.content);
      toolMessages.push({
        role: 'tool',
        tool_call_id: providerToolId(block.tool_use_id),
        content: block.is_error ? `[ERREUR] ${text}` : text || '(vide)',
      });
    } else if (block.type === 'text') {
      parts.push({ type: 'text', text: block.text });
    } else if (block.type === 'image') {
      parts.push(imagePart(block, ctx.vision));
    } else if (block.type === 'document') {
      const text = block.source?.type === 'text' ? block.source.data : '[document omis]';
      parts.push({ type: 'text', text });
    }
  }
  const out = [...toolMessages];
  if (parts.length) {
    const allText = parts.every((p) => p.type === 'text');
    out.push({ role: 'user', content: allText ? parts.map((p) => p.text).join('\n\n') : parts });
  }
  return out;
}

function convertAssistant(msg, ctx) {
  if (typeof msg.content === 'string') return [{ role: 'assistant', content: msg.content }];
  const texts = [];
  const toolCalls = [];
  for (const block of msg.content) {
    if (block.type === 'text' && block.text) texts.push(block.text);
    if (block.type === 'tool_use') {
      toolCalls.push({
        id: providerToolId(block.id),
        type: 'function',
        function: { name: ctx.names.encode(block.name), arguments: JSON.stringify(block.input ?? {}) },
      });
    }
    // thinking / redacted_thinking : volontairement ignorés (signatures propres à Anthropic)
  }
  const out = { role: 'assistant', content: texts.join('\n\n') || (toolCalls.length ? null : '…') };
  return [toolCalls.length ? { ...out, tool_calls: toolCalls } : out];
}

/** Mistral refuse un message "user" juste après un message "tool" : on fusionne. */
function mergeUserAfterTool(messages) {
  const out = [];
  for (const msg of messages) {
    const prev = out[out.length - 1];
    if (msg.role === 'user' && prev?.role === 'tool') {
      const text = typeof msg.content === 'string' ? msg.content : blocksToText(msg.content);
      out[out.length - 1] = { ...prev, content: `${prev.content}\n\n[Message utilisateur]\n${text}` };
    } else {
      out.push(msg);
    }
  }
  return out;
}

function convertTools(tools, ctx) {
  const loaded = ctx.loadedNames;
  return (tools || [])
    .filter((t) => t.input_schema && (!t.defer_loading || loaded.has(t.name)))
    .map((t) => ({
      type: 'function',
      function: {
        name: ctx.names.encode(t.name),
        description: (t.description || '').slice(0, ctx.maxDescriptionChars),
        parameters: sanitizeSchema(t.input_schema, { strict: ctx.strictSchema }),
      },
    }));
}

function convertToolChoice(choice, names) {
  if (!choice) return undefined;
  if (choice.type === 'any') return 'required';
  if (choice.type === 'none') return 'none';
  if (choice.type === 'tool') return { type: 'function', function: { name: names.encode(choice.name) } };
  return 'auto';
}

/**
 * @returns {{ body: object, names: ReturnType<typeof createToolNameMap> }}
 */
export function toOpenAIRequest(req, { step, provider, maxDescriptionChars = 8000, stream }) {
  const quirks = provider.quirks || [];
  const ctx = {
    names: createToolNameMap(),
    vision: Boolean(step.vision),
    strictSchema: quirks.includes('strictSchema'),
    loadedNames: loadedToolNames(req.messages),
    maxDescriptionChars,
  };
  const system = [RELAY_PREAMBLE, blocksToText(req.system)].filter(Boolean).join('\n\n');
  const converted = (req.messages || []).flatMap((m) =>
    m.role === 'assistant' ? convertAssistant(m, ctx) : convertUser(m, ctx),
  );
  const messages = [
    { role: 'system', content: system },
    ...(quirks.includes('noUserAfterTool') ? mergeUserAfterTool(converted) : converted),
  ];
  const tools = convertTools(req.tools, ctx);
  const body = {
    model: step.model,
    messages,
    max_tokens: Math.min(req.max_tokens || 4096, step.maxTokens || 8192),
    stream: Boolean(stream),
    ...(stream && !quirks.includes('noStreamUsage') ? { stream_options: { include_usage: true } } : {}),
    ...(req.temperature != null ? { temperature: req.temperature } : {}),
    ...(req.stop_sequences?.length ? { stop: req.stop_sequences.slice(0, 4) } : {}),
    ...(tools.length ? { tools, tool_choice: convertToolChoice(req.tool_choice, ctx.names) ?? 'auto' } : {}),
  };
  return { body, names: ctx.names };
}
