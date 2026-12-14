import { test } from 'node:test';
import assert from 'node:assert/strict';
import { isUsageLimitResponse, resetTimeFrom } from '../src/limit-detect.js';
import { shouldUseFallback, markBlocked, markAvailable, setMode } from '../src/state.js';
import { providerToolId, createToolNameMap, newRelayToolId } from '../src/ids.js';
import { sanitizeSchema } from '../src/schema.js';
import { parseEnv } from '../src/config.js';
import { historyHasRelayContent, withHandoffNote, stripThinkingIfNeeded, HANDOFF_NOTE } from '../src/handoff.js';

const NOW = Date.parse('2026-10-18T10:00:00Z');

test('limit-detect : 429 avec statut unified rejected = limite', () => {
  assert.equal(isUsageLimitResponse(429, { 'anthropic-ratelimit-unified-status': 'rejected' }, '{}'), true);
});

test('limit-detect : 429 avec message de limite = limite', () => {
  const body = JSON.stringify({ error: { type: 'rate_limit_error', message: 'Claude AI usage limit reached|1792300000' } });
  assert.equal(isUsageLimitResponse(429, {}, body), true);
});

test('limit-detect : 429 transitoire sans indice = pas une limite', () => {
  const body = JSON.stringify({ error: { type: 'rate_limit_error', message: 'Too many requests' } });
  assert.equal(isUsageLimitResponse(429, {}, body), false);
  assert.equal(isUsageLimitResponse(500, { 'anthropic-ratelimit-unified-status': 'rejected' }, ''), false);
});

test('limit-detect : overage rejeté en permanence (en-têtes réels) n\'est pas une limite', () => {
  const realHeaders = {
    'anthropic-ratelimit-unified-status': 'allowed',
    'anthropic-ratelimit-unified-5h-status': 'allowed',
    'anthropic-ratelimit-unified-overage-status': 'rejected',
    'anthropic-ratelimit-unified-overage-disabled-reason': 'org_level_disabled',
    'anthropic-ratelimit-unified-reset': '1792294800',
  };
  assert.equal(isUsageLimitResponse(429, realHeaders, '{"error":{"message":"Too many requests"}}'), false);
});

test('limit-detect : heure de reset depuis les en-têtes de fenêtre rejetée', () => {
  const headers = {
    'anthropic-ratelimit-unified-5h-status': 'rejected',
    'anthropic-ratelimit-unified-5h-reset': String(NOW / 1000 + 3600),
    'anthropic-ratelimit-unified-7d-status': 'allowed',
    'anthropic-ratelimit-unified-7d-reset': String(NOW / 1000 + 86400),
  };
  assert.equal(resetTimeFrom(headers, '', NOW), NOW + 3_600_000);
});

test('limit-detect : message de quota seul, en-têtes unified non rejetés = transitoire', () => {
  const body = JSON.stringify({ error: { message: 'Number of requests has exceeded your rate limit' } });
  assert.equal(isUsageLimitResponse(429, {}, body), false);
  const allowed = { 'anthropic-ratelimit-unified-status': 'allowed' };
  assert.equal(isUsageLimitResponse(429, allowed, JSON.stringify({ error: { message: 'usage limit' } })), false);
});

test('limit-detect : reset unifié (si rejeté), puis message, puis retry-after, puis défaut', () => {
  const unifiedReset = { 'anthropic-ratelimit-unified-reset': String(NOW / 1000 + 60) };
  assert.equal(resetTimeFrom({ ...unifiedReset, 'anthropic-ratelimit-unified-status': 'rejected' }, '', NOW), NOW + 60_000);
  assert.equal(resetTimeFrom({ ...unifiedReset, 'retry-after': '30' }, '', NOW), NOW + 30_000, 'reset unifié ignoré si non rejeté');
  const msg = JSON.stringify({ error: { message: `limit reached|${NOW / 1000 + 120}` } });
  assert.equal(resetTimeFrom({}, msg, NOW), NOW + 120_000);
  assert.equal(resetTimeFrom({ 'retry-after': '30' }, '', NOW), NOW + 30_000);
  assert.equal(resetTimeFrom({}, '', NOW, 10), NOW + 600_000);
});

test('state : bascule et retour sans muter l\'état d\'origine', () => {
  const initial = Object.freeze({ mode: 'auto', blockedUntil: null, fallbackRequests: 0, events: [] });
  const blocked = markBlocked(initial, { until: NOW + 1000, reason: 'test' });
  assert.equal(initial.blockedUntil, null);
  assert.equal(shouldUseFallback(blocked, NOW), true);
  assert.equal(shouldUseFallback(blocked, NOW + 2000), false);
  const back = markAvailable(blocked);
  assert.equal(back.blockedUntil, null);
  assert.equal(back.events.at(-1).type, 'claude-back');
});

test('state : modes forcés', () => {
  const base = { mode: 'auto', blockedUntil: NOW + 1000, events: [] };
  assert.equal(shouldUseFallback(setMode(base, 'anthropic'), NOW), false);
  assert.equal(shouldUseFallback(setMode({ ...base, blockedUntil: null }, 'fallback'), NOW), true);
  assert.throws(() => setMode(base, 'n_importe_quoi'));
});

test('ids : id provider stable, 9 caractères alphanumériques', () => {
  const id = providerToolId('toolu_01ABC');
  assert.match(id, /^[a-zA-Z0-9]{9}$/);
  assert.equal(providerToolId('toolu_01ABC'), id);
  assert.notEqual(providerToolId('toolu_01ABD'), id);
  assert.match(newRelayToolId(), /^toolu_relay_[a-zA-Z0-9]{22}$/);
});

test('ids : noms d\'outils trop longs raccourcis puis décodés', () => {
  const names = createToolNameMap();
  const long = 'mcp__claude_ai_Vercel__create_sandboxes_sessions_by_session_id_snapshot_v2';
  const encoded = names.encode(long);
  assert.ok(encoded.length <= 64);
  assert.match(encoded, /^[a-zA-Z0-9_-]+$/);
  assert.equal(names.decode(encoded), long);
  assert.equal(names.encode('Bash'), 'Bash');
  assert.equal(names.decode('Inconnu'), 'Inconnu');
});

test('schema : nettoyage strict récursif', () => {
  const schema = {
    $schema: 'http://json-schema.org/draft-07/schema#',
    type: 'object',
    additionalProperties: false,
    properties: {
      title: { type: 'string', format: 'uri', minLength: 1 },
      kind: { const: 'a' },
      nested: { type: 'object', properties: { x: { type: 'number', exclusiveMinimum: 0 } } },
    },
  };
  const loose = sanitizeSchema(schema);
  assert.equal(loose.$schema, undefined);
  assert.equal(loose.additionalProperties, false);
  const strict = sanitizeSchema(schema, { strict: true });
  assert.equal(strict.additionalProperties, undefined);
  assert.deepEqual(strict.properties.title, { type: 'string' });
  assert.deepEqual(strict.properties.kind, { enum: ['a'] });
  assert.deepEqual(strict.properties.nested.properties.x, { type: 'number' });
  assert.ok(strict.properties.title, 'une propriété nommée "title" est conservée');
});

test('config : parseEnv', () => {
  const env = parseEnv('# commentaire\nMISTRAL_API_KEY="abc"\nVIDE=\n  GROQ_API_KEY = xyz \n');
  assert.deepEqual(env, { MISTRAL_API_KEY: 'abc', GROQ_API_KEY: 'xyz' });
});

test('handoff : détection du contenu relais et note ajoutée au système', () => {
  const messages = [
    { role: 'user', content: 'salut' },
    { role: 'assistant', content: [{ type: 'tool_use', id: 'toolu_relay_x', name: 'Bash', input: {} }] },
  ];
  assert.equal(historyHasRelayContent(messages), true);
  assert.equal(historyHasRelayContent([{ role: 'assistant', content: [{ type: 'text', text: 'normal' }] }]), false);
  const body = { system: [{ type: 'text', text: 'sys', cache_control: { type: 'ephemeral' } }], messages };
  const out = withHandoffNote(body);
  assert.equal(out.system.length, 2);
  assert.equal(out.system[1].text, HANDOFF_NOTE);
  assert.equal(body.system.length, 1, 'pas de mutation');
});

test('handoff : thinking retiré seulement en reprise de boucle d\'outils du relais', () => {
  const relayTurn = {
    thinking: { type: 'enabled', budget_tokens: 1000 },
    context_management: { edits: [{ type: 'clear_thinking_20251015' }] },
    messages: [
      { role: 'user', content: 'go' },
      { role: 'assistant', content: [{ type: 'tool_use', id: 'toolu_relay_a', name: 'Bash', input: {} }] },
      { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_relay_a', content: 'ok' }] },
    ],
  };
  const stripped = stripThinkingIfNeeded(relayTurn);
  assert.equal(stripped.thinking, undefined);
  assert.equal(stripped.context_management, undefined);

  const newUserTurn = { ...relayTurn, messages: [...relayTurn.messages, { role: 'assistant', content: 'fin' }, { role: 'user', content: 'suite' }] };
  assert.equal(stripThinkingIfNeeded(newUserTurn), newUserTurn);
});
