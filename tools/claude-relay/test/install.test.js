import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtempSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  withRelay,
  withoutRelay,
  relayEnv,
  previousValues,
  enableInClaudeSettings,
  disableInClaudeSettings,
} from '../src/install.js';
import { tunnelUpgrade } from '../src/passthrough.js';

const config = { host: '127.0.0.1', port: 3789 };

const userSettings = Object.freeze({
  model: 'opus',
  env: { MY_VAR: 'x' },
  hooks: {
    SessionStart: [{ matcher: '', hooks: [{ type: 'command', command: 'node other-hook.js' }] }],
    Stop: [{ matcher: '', hooks: [{ type: 'command', command: 'node stop.js' }] }],
  },
});

test('install : branchement idempotent qui préserve les réglages existants', () => {
  const once = withRelay(userSettings, config);
  const twice = withRelay(once, config);
  assert.deepEqual(twice, once);
  assert.equal(once.model, 'opus');
  assert.equal(once.env.MY_VAR, 'x');
  assert.equal(once.env.ANTHROPIC_BASE_URL, 'http://127.0.0.1:3789');
  assert.equal(once.env._CLAUDE_CODE_ASSUME_FIRST_PARTY_BASE_URL, '1');
  assert.equal(once.hooks.SessionStart.length, 2);
  assert.match(once.hooks.SessionStart[0].hooks[0].command, /claude-relay.*ensure/);
  assert.deepEqual(once.hooks.Stop, userSettings.hooks.Stop);
});

test('install : débranchement = retour à l\'état initial', () => {
  const restored = withoutRelay(withRelay(userSettings, config), config);
  assert.deepEqual(restored, userSettings);
  const noEnv = withoutRelay(withRelay({ hooks: {} }, config), config);
  assert.equal(noEnv.env, undefined);
  assert.deepEqual(Object.keys(relayEnv(config)).sort(), ['ANTHROPIC_BASE_URL', 'ENABLE_TOOL_SEARCH', '_CLAUDE_CODE_ASSUME_FIRST_PARTY_BASE_URL']);
});

test('install : un ANTHROPIC_BASE_URL préexistant est restauré au débranchement', () => {
  const custom = { env: { ANTHROPIC_BASE_URL: 'https://mon-gateway.example' }, hooks: {} };
  const previous = previousValues(custom, config);
  assert.deepEqual(previous, { ANTHROPIC_BASE_URL: 'https://mon-gateway.example' });
  const restored = withoutRelay(withRelay(custom, config), config, previous);
  assert.equal(restored.env.ANTHROPIC_BASE_URL, 'https://mon-gateway.example');
});

test('install : fichiers réels (BOM, sauvegarde unique, aller-retour)', () => {
  const dir = mkdtempSync(join(tmpdir(), 'claude-relay-install-'));
  const file = join(dir, 'settings.json');
  const cfg = { ...config, dataDir: dir };
  writeFileSync(file, `﻿${JSON.stringify(userSettings)}`);
  enableInClaudeSettings(cfg, file);
  enableInClaudeSettings(cfg, file);
  assert.equal(JSON.parse(readFileSync(file, 'utf8')).env.ANTHROPIC_BASE_URL, 'http://127.0.0.1:3789');
  assert.match(readFileSync(`${file}.bak-claude-relay`, 'utf8'), /^﻿/, 'la sauvegarde garde l\'original');
  disableInClaudeSettings(cfg, file);
  assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), userSettings);
  rmSync(dir, { recursive: true, force: true });
});

test('passthrough : tunnel WebSocket (Upgrade) bidirectionnel', async () => {
  const upstream = http.createServer();
  const sockets = [];
  upstream.on('upgrade', (req, socket) => {
    sockets.push(socket);
    socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nX-Path: ${req.url}\r\n\r\n`);
    socket.on('data', (d) => socket.write(d));
  });
  await new Promise((r) => upstream.listen(0, '127.0.0.1', r));
  const upstreamUrl = `http://127.0.0.1:${upstream.address().port}`;
  const relay = http.createServer();
  relay.on('upgrade', (req, socket, head) => tunnelUpgrade(req, socket, head, upstreamUrl));
  await new Promise((r) => relay.listen(0, '127.0.0.1', r));

  const echoed = await new Promise((resolve, reject) => {
    const req = http.request({
      agent: false,
      host: '127.0.0.1',
      port: relay.address().port,
      path: '/api/ws/voice?x=1',
      headers: { Connection: 'Upgrade', Upgrade: 'websocket' },
    });
    req.on('upgrade', (res, socket) => {
      assert.equal(res.headers['x-path'], '/api/ws/voice?x=1');
      socket.once('data', (d) => {
        resolve(d.toString());
        socket.destroy();
      });
      socket.write('ping');
    });
    req.on('error', reject);
    req.end();
  });
  assert.equal(echoed, 'ping');
  sockets.forEach((s) => s.destroy());
  relay.close();
  upstream.close();
});
