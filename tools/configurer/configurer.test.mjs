import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { ORIGIN_USER, adaptHome, addMissingKeys, mcpCommand, mergeSettings, serversFor } from '../../configurer.mjs';

const SCRIPT = fileURLToPath(new URL('../../configurer.mjs', import.meta.url));

test('la fusion garde les réglages en plus et ne répète pas les listes', () => {
  const current = { theme: 'dark', permissions: { allow: ['A', 'B'] }, language: 'english' };
  const merged = mergeSettings(current, { language: 'french', permissions: { allow: ['B', 'C'] } });
  assert.deepEqual(merged.permissions.allow, ['A', 'B', 'C']);
  assert.equal(merged.theme, 'dark');
  assert.equal(merged.language, 'french');
});

test('une marketplace déjà déclarée garde sa source', () => {
  const local = { m: { source: { source: 'directory', path: '/x' } } };
  const wanted = { m: { source: { source: 'github', repo: 'a/b' } }, n: { source: {} } };
  const { extraKnownMarketplaces } = mergeSettings({ extraKnownMarketplaces: local }, { extraKnownMarketplaces: wanted });
  assert.deepEqual(extraKnownMarketplaces, { ...wanted, ...local });
});

test('le dossier personnel suit la machine, quel que soit le séparateur', () => {
  const home = 'D:\\Gens\\lea';
  const origin = (sep) => ['C:', 'Users', ORIGIN_USER].join(sep);
  assert.equal(adaptHome(`${origin('\\')}\\a`, home), 'D:\\Gens\\lea\\a');
  assert.equal(adaptHome(`"${origin('\\\\')}\\\\a"`, home), '"D:\\\\Gens\\\\lea\\\\a"');
  assert.equal(adaptHome(`${origin('/')}/a`, home), 'D:/Gens/lea/a');
  assert.equal(adaptHome(`${origin('/')}2/a`, home), `${origin('/')}2/a`);
  assert.equal(adaptHome(`${origin('/')}/a`, '/home/lea'), '/home/lea/a');
});

test('les réglages VS Code gardent commentaires et valeurs existantes', () => {
  const text = '// perso\n{\n  // note\n  "a": 1, // fin\n}\n';
  const result = addMissingKeys(text, { a: 2, b: true });
  assert.deepEqual(result.added, ['b']);
  assert.ok(result.text.includes('// note') && result.text.includes('"a": 1'));
  assert.ok(!result.text.includes('"a": 2'));
  for (const empty of ['', '{}', '{\n  // vide\n}']) {
    const clean = addMissingKeys(empty, { b: 1 }).text.replace(/\/\/.*/g, '');
    assert.deepEqual(JSON.parse(clean), { b: 1 });
  }
  assert.equal(addMissingKeys('{"b":1}', { b: 2 }).text, '{"b":1}');
  assert.throws(() => addMissingKeys('[]', { b: 1 }));
});

test('npx passe par cmd sous Windows seulement', () => {
  const server = { command: 'npx', args: ['-y', 'x'] };
  assert.deepEqual(mcpCommand(server, true), { command: 'cmd', args: ['/c', 'npx', '-y', 'x'] });
  assert.deepEqual(mcpCommand(server, false), server);
});

test('un serveur sans sa clé attend, les autres passent', () => {
  const global = {
    a: { _clients: ['code'], command: 'a' },
    b: { _clients: ['code'], command: 'b', env: { CLE: '${CLE}' } },
    c: { _clients: ['desktop'], command: 'c' },
    d: { command: 'd' },
  };
  const { ready, waiting } = serversFor('code', { global }, {});
  assert.deepEqual(ready.map((r) => r.name), ['a']);
  assert.deepEqual(waiting, [{ name: 'b', absent: ['CLE'] }]);
  assert.equal(serversFor('code', { global }, { CLE: 'x' }).ready.length, 2);
});

test('installe dans un dossier vide, sauvegarde, puis ne change plus rien', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'configurer-'));
  const appData = path.join(home, 'AppData', 'Roaming');
  const desktop = { win32: path.join(appData, 'Claude'), darwin: path.join(home, 'Library', 'Application Support', 'Claude') }[process.platform] ?? path.join(home, '.config', 'Claude');
  const config = path.join(desktop, 'claude_desktop_config.json');
  const settings = path.join(home, '.claude', 'settings.json');
  fs.mkdirSync(desktop, { recursive: true });
  fs.mkdirSync(path.dirname(settings), { recursive: true });
  fs.writeFileSync(config, JSON.stringify({ preferences: { p: 1 }, mcpServers: { moi: { command: 'x' } } }));
  fs.writeFileSync(settings, JSON.stringify({ perso: true }));
  const env = { ...process.env, HOME: home, USERPROFILE: home, APPDATA: appData, LOCALAPPDATA: path.join(home, 'AppData', 'Local'), CLAUDE_CONFIG_DIR: '', XDG_CONFIG_HOME: '' };
  const run = (...args) => spawnSync(process.execPath, [SCRIPT, '--sans-plugins', '--cible=desktop', ...args], { env, encoding: 'utf8' });
  try {
    const before = fs.readFileSync(config, 'utf8');
    assert.equal(run('--simulation').status, 0);
    assert.equal(fs.readFileSync(config, 'utf8'), before, 'la simulation ne modifie rien');
    const first = run();
    assert.equal(first.status, 0, first.stdout + first.stderr);
    const next = JSON.parse(fs.readFileSync(config, 'utf8'));
    assert.deepEqual([next.preferences.p, next.mcpServers.moi.command], [1, 'x']);
    assert.ok(next.mcpServers.context7 && next.mcpServers.playwright);
    assert.equal(JSON.parse(fs.readFileSync(settings, 'utf8')).perso, true);
    assert.ok(!fs.readFileSync(settings, 'utf8').includes(`${ORIGIN_USER}\\\\claude-`), 'chemins adaptés');
    const saved = () => fs.readdirSync(path.join(home, '.claude', 'sauvegardes'), { recursive: true });
    const count = saved().length;
    assert.ok(count > 0);
    assert.equal(run().status, 0);
    assert.equal(saved().length, count, 'un second passage ne change rien');
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});
