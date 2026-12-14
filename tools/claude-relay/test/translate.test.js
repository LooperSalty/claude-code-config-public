import { test } from 'node:test';
import assert from 'node:assert/strict';
import { toOpenAIRequest, loadedToolNames } from '../src/to-openai.js';
import { createStreamTranslator, completionToMessage, parseToolArguments } from '../src/from-openai.js';
import { createToolNameMap, providerToolId } from '../src/ids.js';

const provider = { name: 'test', quirks: [] };
const step = { provider: 'test', model: 'm', maxTokens: 1000 };

const anthropicRequest = {
  model: 'claude-opus-5-5',
  max_tokens: 32000,
  stream: true,
  system: [{ type: 'text', text: 'Tu es Claude Code.' }],
  thinking: { type: 'enabled', budget_tokens: 5000 },
  tools: [
    { name: 'Bash', description: 'Lance une commande', input_schema: { type: 'object', properties: { command: { type: 'string' } } } },
    { name: 'mcp__x__deferred', description: 'différé', input_schema: { type: 'object' }, defer_loading: true },
    { name: 'mcp__x__loaded', description: 'chargé', input_schema: { type: 'object' }, defer_loading: true },
    { type: 'web_search_20250305', name: 'web_search' },
  ],
  messages: [
    { role: 'user', content: 'Liste les fichiers' },
    {
      role: 'assistant',
      content: [
        { type: 'thinking', thinking: 'je réfléchis', signature: 'sig' },
        { type: 'text', text: 'Je lance ls.' },
        { type: 'tool_use', id: 'toolu_01', name: 'Bash', input: { command: 'ls' } },
      ],
    },
    {
      role: 'user',
      content: [
        { type: 'tool_result', tool_use_id: 'toolu_01', content: [{ type: 'text', text: 'a.txt' }] },
        { type: 'tool_result', tool_use_id: 'toolu_02', content: [{ type: 'tool_reference', tool_name: 'mcp__x__loaded' }] },
        { type: 'text', text: 'Et maintenant ?' },
      ],
    },
  ],
};

test('to-openai : messages, outils et ids convertis', () => {
  const { body } = toOpenAIRequest(anthropicRequest, { step, provider, stream: true });
  assert.equal(body.model, 'm');
  assert.equal(body.max_tokens, 1000);
  assert.equal(body.messages[0].role, 'system');
  assert.match(body.messages[0].content, /Tu es Claude Code\./);
  assert.match(body.messages[0].content, /NOTE DU RELAIS/);

  const assistant = body.messages[2];
  assert.equal(assistant.content, 'Je lance ls.');
  assert.equal(assistant.tool_calls[0].id, providerToolId('toolu_01'));
  assert.equal(assistant.tool_calls[0].function.arguments, '{"command":"ls"}');

  assert.deepEqual(body.messages[3], { role: 'tool', tool_call_id: providerToolId('toolu_01'), content: 'a.txt' });
  assert.match(body.messages[4].content, /outil chargé : mcp__x__loaded/);
  assert.deepEqual(body.messages[5], { role: 'user', content: 'Et maintenant ?' });

  const toolNames = body.tools.map((t) => t.function.name);
  assert.deepEqual(toolNames, ['Bash', 'mcp__x__loaded']);
  assert.equal(body.stream_options.include_usage, true);
  assert.equal(body.thinking, undefined);
});

test('to-openai : quirk noUserAfterTool fusionne le texte utilisateur', () => {
  const { body } = toOpenAIRequest(anthropicRequest, {
    step,
    provider: { name: 'mistral', quirks: ['noUserAfterTool'] },
    stream: false,
  });
  const last = body.messages.at(-1);
  assert.equal(last.role, 'tool');
  assert.match(last.content, /\[Message utilisateur\]\nEt maintenant \?/);
  assert.equal(body.stream_options, undefined);
});

test('to-openai : images remplacées sauf si le modèle a la vision', () => {
  const req = {
    model: 'x',
    messages: [{ role: 'user', content: [{ type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'AAA' } }] }],
  };
  const blind = toOpenAIRequest(req, { step, provider, stream: false }).body.messages[1];
  assert.match(blind.content, /image omise/);
  const seeing = toOpenAIRequest(req, { step: { ...step, vision: true }, provider, stream: false }).body.messages[1];
  assert.equal(seeing.content[0].image_url.url, 'data:image/png;base64,AAA');
});

test('to-openai : loadedToolNames', () => {
  assert.deepEqual([...loadedToolNames(anthropicRequest.messages)], ['mcp__x__loaded']);
});

function parseSse(text) {
  return text
    .split('\n\n')
    .filter(Boolean)
    .map((chunk) => JSON.parse(chunk.split('\n').find((l) => l.startsWith('data: ')).slice(6)));
}

test('from-openai : flux texte + appel d\'outil -> événements Anthropic', () => {
  const names = createToolNameMap();
  const encoded = names.encode('mcp__claude_ai_Vercel__create_sandboxes_sessions_by_session_id_snapshot_v2');
  const t = createStreamTranslator({ model: 'claude-opus-5-5', label: 'p/m', tagTemplate: '⚡ [Relais {model}]', names, estimatedInputTokens: 10 });
  let out = '';
  out += t.push({ choices: [{ delta: { reasoning: 'hmm' } }] });
  out += t.push({ choices: [{ delta: { content: 'Bon' } }] });
  out += t.push({ choices: [{ delta: { content: 'jour' } }] });
  out += t.push({ choices: [{ delta: { tool_calls: [{ index: 0, id: 'c1', function: { name: encoded, arguments: '{"a":' } }] } }] });
  out += t.push({ choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: '1,}' } }] }, finish_reason: 'tool_calls' }] });
  out += t.push({ choices: [], usage: { prompt_tokens: 50, completion_tokens: 7 } });
  out += t.finish();

  const events = parseSse(out);
  const types = events.map((e) => e.type);
  assert.equal(types[0], 'message_start');
  assert.equal(events[0].message.model, 'claude-opus-5-5');
  assert.ok(!types.includes('ping'), 'raisonnement bref : pas d\'engagement anticipé');
  const texts = events.filter((e) => e.delta?.type === 'text_delta').map((e) => e.delta.text).join('');
  assert.equal(texts, '⚡ [Relais p/m]\n\nBonjour');
  const toolStart = events.find((e) => e.content_block?.type === 'tool_use');
  assert.equal(toolStart.content_block.name, 'mcp__claude_ai_Vercel__create_sandboxes_sessions_by_session_id_snapshot_v2');
  assert.match(toolStart.content_block.id, /^toolu_relay_/);
  const json = events.find((e) => e.delta?.type === 'input_json_delta');
  assert.deepEqual(JSON.parse(json.delta.partial_json), { a: 1 });
  const delta = events.find((e) => e.type === 'message_delta');
  assert.equal(delta.delta.stop_reason, 'tool_use');
  assert.equal(delta.usage.output_tokens, 7);
  assert.equal(types.at(-1), 'message_stop');
});

test('from-openai : flux vide -> erreur réessayable sans rien émettre', () => {
  const t = createStreamTranslator({ model: 'x', label: 'p/m', tagTemplate: '', names: createToolNameMap(), estimatedInputTokens: 1 });
  assert.equal(t.push({ choices: [{ delta: {} }] }), '');
  assert.equal(t.isCommitted(), false);
  assert.throws(() => t.finish(), /réponse vide/);
});

test('from-openai : appels parallèles partageant le même index séparés par id', () => {
  const t = createStreamTranslator({ model: 'x', label: 'p/m', tagTemplate: '', names: createToolNameMap(), estimatedInputTokens: 1 });
  t.push({ choices: [{ delta: { tool_calls: [{ index: 0, id: 'a', function: { name: 'Read', arguments: '{"file_path":' } }] } }] });
  t.push({ choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: '"/a"}' } }] } }] });
  t.push({ choices: [{ delta: { tool_calls: [{ index: 0, id: 'b', function: { name: 'Read', arguments: '{"file_path":"/b"}' } }] } }] });
  t.push({ choices: [{ delta: {}, finish_reason: 'tool_calls' }] });
  const inputs = parseSse(t.finish())
    .filter((e) => e.delta?.type === 'input_json_delta')
    .map((e) => JSON.parse(e.delta.partial_json));
  assert.deepEqual(inputs, [{ file_path: '/a' }, { file_path: '/b' }]);
});

test('from-openai : flux coupé sans finish_reason ni [DONE] -> erreur réessayable', () => {
  const t = createStreamTranslator({ model: 'x', label: 'p/m', tagTemplate: '', names: createToolNameMap(), estimatedInputTokens: 1 });
  t.push({ choices: [{ delta: { content: 'début' } }] });
  assert.throws(() => t.finish({ complete: false }), /interrompu/);
});

test('from-openai : tour 100 % outils -> bloc texte marqué avant le tool_use', () => {
  const t = createStreamTranslator({ model: 'x', label: 'p/m', tagTemplate: '⚡ [Relais {model}]', names: createToolNameMap(), estimatedInputTokens: 1 });
  t.push({ choices: [{ delta: { tool_calls: [{ index: 0, id: 'c', function: { name: 'Read', arguments: '{}' } }] }, finish_reason: 'tool_calls' }] });
  const events = parseSse(t.finish());
  const blocks = events.filter((e) => e.type === 'content_block_start').map((e) => e.content_block.type);
  assert.deepEqual(blocks, ['text', 'tool_use']);
  const text = events.filter((e) => e.delta?.type === 'text_delta').map((e) => e.delta.text).join('');
  assert.match(text, /^⚡ \[Relais p\/m\]/);
});

test('from-openai : réponse non streamée', () => {
  const msg = completionToMessage(
    {
      choices: [{ finish_reason: 'stop', message: { content: 'Salut', tool_calls: [] } }],
      usage: { prompt_tokens: 3, completion_tokens: 2 },
    },
    { model: 'claude-haiku', label: 'p/m', tagTemplate: '⚡ [Relais {model}]', names: createToolNameMap(), estimatedInputTokens: 1 },
  );
  assert.equal(msg.content[0].text, '⚡ [Relais p/m]\n\nSalut');
  assert.equal(msg.stop_reason, 'end_turn');
  assert.equal(msg.usage.input_tokens, 3);
});

test('from-openai : réparation des arguments JSON', () => {
  assert.deepEqual(parseToolArguments('```json\n{"x":1}\n```'), { x: 1 });
  assert.deepEqual(parseToolArguments('{"x":[1,2,],}'), { x: [1, 2] });
  assert.deepEqual(parseToolArguments(''), {});
  assert.deepEqual(parseToolArguments('pas du json'), {});
});
