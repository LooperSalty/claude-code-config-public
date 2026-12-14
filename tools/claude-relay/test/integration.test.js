import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createRelayServer } from '../src/server.js';
import { markBlocked } from '../src/state.js';
import { HANDOFF_NOTE } from '../src/handoff.js';

process.env.CLAUDE_RELAY_QUIET = '1';

// Faux Anthropic : comportement piloté par `anthropicMode`.
let anthropicMode = 'ok';
const anthropicBodies = [];
const fakeAnthropic = http.createServer((req, res) => {
  const chunks = [];
  req.on('data', (c) => chunks.push(c));
  req.on('end', () => {
    anthropicBodies.push({ url: req.url, auth: req.headers.authorization, body: Buffer.concat(chunks).toString() });
    if (anthropicMode === 'drop') {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write('event: ping\ndata: {"type":"ping"}\n\n');
      setTimeout(() => res.socket.destroy(), 50);
      return undefined;
    }
    if (anthropicMode === 'limit') {
      res.writeHead(429, {
        'content-type': 'application/json',
        'anthropic-ratelimit-unified-status': 'rejected',
        'anthropic-ratelimit-unified-reset': String(Math.floor(Date.now() / 1000) + 3600),
      });
      return res.end(JSON.stringify({ type: 'error', error: { type: 'rate_limit_error', message: 'limit' } }));
    }
    res.writeHead(200, { 'content-type': 'application/json', 'anthropic-ratelimit-unified-status': 'allowed' });
    res.end(JSON.stringify({ id: 'msg_claude', content: [{ type: 'text', text: 'réponse Claude' }] }));
  });
});

// Faux providers OpenAI : "busy" répond 429, "good" répond en streaming.
const providerHits = [];
const fakeProvider = http.createServer((req, res) => {
  const chunks = [];
  req.on('data', (c) => chunks.push(c));
  req.on('end', () => {
    const body = JSON.parse(Buffer.concat(chunks).toString());
    providerHits.push({ url: req.url, model: body.model, auth: req.headers.authorization });
    if (body.model === 'busy') {
      res.writeHead(429, { 'content-type': 'application/json', 'retry-after': '5' });
      return res.end('{"error":"rate"}');
    }
    if (!body.stream) {
      res.writeHead(200, { 'content-type': 'application/json' });
      return res.end(JSON.stringify({ choices: [{ finish_reason: 'stop', message: { content: 'non-stream ok' } }] }));
    }
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.write('data: {"choices":[{"delta":{"content":"Relais "}}]}\n\n');
    res.write('data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"x","function":{"name":"Bash","arguments":"{\\"command\\":\\"ls\\"}"}}]},"finish_reason":"tool_calls"}]}\n\n');
    res.end('data: [DONE]\n\n');
  });
});

let relay;
let relayUrl;
let dataDir;

function listen(server) {
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server.address().port)));
}

before(async () => {
  const anthropicPort = await listen(fakeAnthropic);
  const providerPort = await listen(fakeProvider);
  dataDir = mkdtempSync(join(tmpdir(), 'claude-relay-test-'));
  const config = {
    host: '127.0.0.1',
    port: 0,
    dataDir,
    anthropicUpstream: `http://127.0.0.1:${anthropicPort}`,
    defaultBlockMinutes: 30,
    providerCooldownSeconds: 60,
    providerTimeoutSeconds: 10,
    maxToolDescriptionChars: 1000,
    relayTag: '⚡ [Relais {model}]',
    providers: {
      fake: { name: 'fake', baseUrl: `http://127.0.0.1:${providerPort}/v1`, apiKey: 'k', enabled: true, quirks: [] },
      off: { name: 'off', baseUrl: 'http://127.0.0.1:1/v1', apiKey: null, enabled: false, quirks: [] },
    },
    chains: {
      main: [
        { provider: 'off', model: 'never' },
        { provider: 'fake', model: 'busy' },
        { provider: 'fake', model: 'good' },
      ],
      fast: [],
    },
  };
  relay = createRelayServer(config);
  relayUrl = `http://127.0.0.1:${await listen(relay.server)}`;
});

after(() => {
  relay.server.close();
  fakeAnthropic.close();
  fakeProvider.close();
  rmSync(dataDir, { recursive: true, force: true });
});

const request = (body, extraHeaders = {}) =>
  fetch(`${relayUrl}/v1/messages?beta=true`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: 'Bearer oauth-token', ...extraHeaders },
    body: JSON.stringify(body),
  });

const baseBody = { model: 'claude-opus-5-5', max_tokens: 100, stream: true, messages: [{ role: 'user', content: 'hello' }] };

test('1. Claude disponible : réponse transmise telle quelle', async () => {
  anthropicMode = 'ok';
  const res = await request(baseBody);
  assert.equal(res.status, 200);
  assert.equal((await res.json()).id, 'msg_claude');
  const last = anthropicBodies.at(-1);
  assert.equal(last.url, '/v1/messages?beta=true');
  assert.equal(last.auth, 'Bearer oauth-token', 'le jeton OAuth est transmis');
  assert.deepEqual(JSON.parse(last.body), baseBody, 'corps non modifié');
});

test('2. limite atteinte : bascule sur le relais (avec failover provider)', async () => {
  anthropicMode = 'limit';
  providerHits.length = 0;
  const res = await request(baseBody);
  assert.equal(res.status, 200);
  assert.match(res.headers.get('content-type'), /text\/event-stream/);
  const text = await res.text();
  assert.match(text, /event: message_start/);
  assert.match(text, /⚡ \[Relais fake\/good\]/);
  assert.match(text, /"type":"tool_use","id":"toolu_relay_/);
  assert.match(text, /"stop_reason":"tool_use"/);
  assert.deepEqual(providerHits.map((h) => h.model), ['busy', 'good']);
  assert.equal(providerHits[0].auth, 'Bearer k');
  assert.ok(relay.deps.store.get().blockedUntil > Date.now());
});

test('3. pendant le blocage : Claude n\'est plus sollicité', async () => {
  const before = anthropicBodies.length;
  providerHits.length = 0;
  const res = await request({ ...baseBody, stream: false });
  assert.equal(res.status, 200);
  const msg = await res.json();
  assert.equal(msg.content[0].text, '⚡ [Relais fake/good]\n\nnon-stream ok');
  assert.equal(anthropicBodies.length, before);
  assert.deepEqual(providerHits.map((h) => h.model), ['good'], '"busy" est en pause après son 429');
});

test('4. count_tokens estimé localement pendant le blocage', async () => {
  const res = await fetch(`${relayUrl}/v1/messages/count_tokens`, { method: 'POST', body: JSON.stringify(baseBody) });
  assert.equal(res.status, 200);
  assert.ok((await res.json()).input_tokens > 0);
});

test('5. au reset : retour à Claude avec la note de reprise', async () => {
  anthropicMode = 'ok';
  relay.deps.store.update((s) => markBlocked(s, { until: Date.now() - 1000, reason: 'expiré' }));
  const withRelayHistory = {
    ...baseBody,
    system: 'sys',
    messages: [
      { role: 'user', content: 'go' },
      { role: 'assistant', content: [{ type: 'text', text: '⚡ [Relais fake/good]\n\nfait' }] },
      { role: 'user', content: 'merci' },
    ],
  };
  const res = await request(withRelayHistory);
  assert.equal(res.status, 200);
  const sent = JSON.parse(anthropicBodies.at(-1).body);
  assert.equal(sent.system.at(-1).text, HANDOFF_NOTE);
  assert.equal(relay.deps.store.get().blockedUntil, null);
  assert.equal(relay.deps.store.get().events.at(-1).type, 'claude-back');
});

test('6. routes de contrôle (en-tête dédié obligatoire)', async () => {
  const control = { method: 'POST', headers: { 'x-claude-relay': '1' } };
  const forced = await fetch(`${relayUrl}/relay/mode/fallback`, control);
  assert.equal((await forced.json()).relayActive, true);
  const auto = await fetch(`${relayUrl}/relay/mode/auto`, control);
  assert.equal((await auto.json()).relayActive, false);
  const noHeader = await fetch(`${relayUrl}/relay/mode/fallback`, { method: 'POST' });
  assert.equal(noHeader.status, 403);
  const health = await fetch(`${relayUrl}/relay/health`);
  assert.equal((await health.json()).ok, true);
});

test('8. sécurité : navigateur (Origin) et hôte étranger refusés', async () => {
  const fromBrowser = await fetch(`${relayUrl}/v1/messages`, {
    method: 'POST',
    headers: { origin: 'https://evil.example', 'content-type': 'application/json' },
    body: JSON.stringify(baseBody),
  });
  assert.equal(fromBrowser.status, 403);
  const port = new URL(relayUrl).port;
  const rebinding = await new Promise((resolve) => {
    http
      .request({ host: '127.0.0.1', port, path: '/relay/status', headers: { host: `evil.example:${port}` } }, (res) => {
        res.resume();
        resolve(res.statusCode);
      })
      .end();
  });
  assert.equal(rebinding, 403);
});

test('9. mode "anthropic" : jamais de relais, même à la limite', async () => {
  const control = { method: 'POST', headers: { 'x-claude-relay': '1' } };
  await fetch(`${relayUrl}/relay/mode/anthropic`, control);
  anthropicMode = 'limit';
  providerHits.length = 0;
  const res = await request(baseBody);
  assert.equal(res.status, 429);
  await res.text();
  assert.equal(providerHits.length, 0);
  anthropicMode = 'ok';
  await fetch(`${relayUrl}/relay/mode/auto`, control);
  relay.deps.store.update((s) => ({ ...s, blockedUntil: null }));
});

test('10. coupure d\'Anthropic en plein flux : le client est coupé aussi (pas de blocage)', async () => {
  anthropicMode = 'drop';
  const res = await request(baseBody);
  assert.equal(res.status, 200);
  const outcome = await Promise.race([
    res.text().then(() => 'terminé', () => 'erreur'),
    new Promise((resolve) => setTimeout(() => resolve('bloqué'), 3000)),
  ]);
  assert.notEqual(outcome, 'bloqué');
  anthropicMode = 'ok';
});

test('7. autres routes : passthrough brut', async () => {
  const res = await fetch(`${relayUrl}/api/oauth/profile`, { headers: { authorization: 'Bearer t' } });
  assert.equal(res.status, 200);
  assert.equal(anthropicBodies.at(-1).url, '/api/oauth/profile');
});

/** Requête brute : fetch normaliserait le chemin. */
function rawRequest(path, { method = 'GET', headers = {} } = {}) {
  const { port } = new URL(relayUrl);
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path, method, headers }, (res) => {
      res.resume();
      resolve(res.statusCode);
    });
    req.on('error', reject);
    req.end();
  });
}

test('sécurité : le client ne peut pas choisir un autre serveur que l\'upstream', async () => {
  let hits = 0;
  const evil = http.createServer((req, res) => { hits += 1; res.end('evil'); });
  const port = await listen(evil);
  for (const path of [`//127.0.0.1:${port}/x`, `/\\127.0.0.1:${port}/x`, `http://127.0.0.1:${port}/x`]) {
    assert.equal(await rawRequest(path), 403, path);
  }
  evil.close();
  assert.equal(hits, 0);
});

test('sécurité : requêtes de page web sans Origin et contournement des routes de contrôle refusés', async () => {
  assert.equal(await rawRequest('/v1/models', { headers: { 'sec-fetch-site': 'cross-site' } }), 403);
  assert.equal(await rawRequest('/relay/health', { headers: { 'sec-fetch-site': 'none' } }), 200);
  assert.equal(await rawRequest('/x/../relay/reset', { method: 'POST' }), 403);
});
