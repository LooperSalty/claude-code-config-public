// Tests de bout en bout de mcp-lazy.
// Usage : node test/e2e.mjs <chemin/mcp-lazy.exe> <dossier-temporaire>
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';

const EXE = path.resolve(process.argv[2]);
const ROOT = path.resolve(process.argv[3]);
const FAKE = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fake-server.mjs');
const HOME = path.join(ROOT, 'home');
const LOG = path.join(ROOT, 'fake.log');
const INIT = { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'e2e', version: '0' } };

fs.rmSync(ROOT, { recursive: true, force: true });
fs.mkdirSync(HOME, { recursive: true });

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const spawnLines = () => (fs.existsSync(LOG) ? fs.readFileSync(LOG, 'utf8') : '').split('\n').filter((l) => l.startsWith('SPAWN'));
const lastGrandchild = () => Number(spawnLines().at(-1).split(' ')[3]);
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };

const openProcs = new Set();

function session(env = {}, command = [process.execPath, FAKE], name = 'fake') {
  const proc = spawn(EXE, ['--name', name, '--', ...command], {
    env: { ...process.env, USERPROFILE: HOME, FAKE_LOG: LOG, ...env },
    stdio: ['pipe', 'pipe', 'ignore'],
  });
  openProcs.add(proc);
  proc.on('exit', () => openProcs.delete(proc));
  const waiters = new Map();
  const notes = [];
  let pending = '';
  let nextId = 1;
  proc.stdout.on('data', (chunk) => {
    pending += chunk;
    for (let i = pending.indexOf('\n'); i >= 0; i = pending.indexOf('\n')) {
      const line = pending.slice(0, i).trim();
      pending = pending.slice(i + 1);
      if (!line) continue;
      const msg = JSON.parse(line);
      const key = JSON.stringify(msg.id);
      if (msg.id !== undefined && waiters.has(key)) waiters.get(key)(msg);
      else notes.push(msg);
    }
  });
  const request = (method, params = {}, timeout = 20000) => new Promise((resolve, reject) => {
    const id = nextId++;
    const timer = setTimeout(() => reject(new Error(`délai dépassé : ${method}`)), timeout);
    waiters.set(JSON.stringify(id), (msg) => { clearTimeout(timer); resolve(msg); });
    proc.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
  });
  const notify = (method) => proc.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method })}\n`);
  const close = () => new Promise((resolve) => { proc.on('exit', resolve); proc.stdin.end(); });
  const handshake = async (params = INIT) => {
    const init = await request('initialize', params);
    notify('notifications/initialized');
    return init;
  };
  return { request, notify, close, handshake, notes, proc };
}

const results = [];
async function test(name, fn) {
  if (process.env.E2E_VERBOSE) console.error(`… ${name}`);
  try { await fn(); results.push(`OK   ${name}`); } catch (err) { results.push(`FAIL ${name}\n     ${err.message}`); process.exitCode = 1; }
  for (const proc of openProcs) proc.kill(); // un test en échec ne doit pas bloquer la suite
}

await test('à froid : relais direct + cache rempli', async () => {
  const s = session();
  const init = await s.handshake();
  assert.equal(init.result.serverInfo.name, 'fake');
  const list = await s.request('tools/list');
  assert.equal(list.result.tools.length, 1);
  assert.equal(spawnLines().length, 1);
  await s.close();
  const cacheFiles = fs.readdirSync(path.join(HOME, '.claude', 'mcp-lazy', 'cache'));
  assert.equal(cacheFiles.length, 1);
});

await test('arbre tué à la fermeture (Job Object)', async () => {
  await sleep(300);
  assert.equal(alive(lastGrandchild()), false, 'le petit-enfant survit');
});

await test('à chaud : initialize + tools/list + ping sans lancer le serveur', async () => {
  const s = session();
  const init = await s.handshake();
  assert.equal(init.result.instructions, 'fake instructions');
  assert.equal((await s.request('tools/list')).result.tools.length, 1);
  assert.deepEqual((await s.request('ping')).result, {});
  await sleep(300);
  assert.equal(spawnLines().length, 1, 'le serveur a été lancé alors qu\'il ne devait pas');
  await s.close();
});

await test('réveil sur tools/call puis réponse correcte', async () => {
  const s = session();
  await s.handshake();
  await s.request('tools/list');
  const call = await s.request('tools/call', { name: 'echo', arguments: { text: 'salut' } });
  assert.equal(call.result.content[0].text, 'echo:salut');
  assert.equal(spawnLines().length, 2);
  const second = await s.request('tools/call', { name: 'echo', arguments: { text: 'encore' } });
  assert.equal(second.result.content[0].text, 'echo:encore');
  assert.equal(spawnLines().length, 2, 'un seul lancement par session');
  const grandchild = lastGrandchild();
  await s.close();
  await sleep(300);
  assert.equal(alive(grandchild), false);
});

await test('outils modifiés : notification list_changed + cache mis à jour', async () => {
  const s = session({ FAKE_VARIANT: '2' });
  await s.handshake();
  assert.equal((await s.request('tools/list')).result.tools.length, 1, 'cache v1 attendu');
  await s.request('tools/call', { name: 'echo', arguments: { text: 'x' } });
  for (let i = 0; i < 30 && !s.notes.some((n) => n.method === 'notifications/tools/list_changed'); i++) await sleep(100);
  assert.ok(s.notes.some((n) => n.method === 'notifications/tools/list_changed'), 'pas de list_changed');
  assert.equal((await s.request('tools/list')).result.tools.length, 2);
  await s.close();
  const spawnsBefore = spawnLines().length;
  const warm = session({ FAKE_VARIANT: '2' });
  await warm.handshake();
  assert.equal((await warm.request('tools/list')).result.tools.length, 2, 'cache v2 attendu');
  assert.equal(spawnLines().length, spawnsBefore);
  await warm.close();
});

await test('plantage du serveur : erreur propre, proxy toujours vivant, relance au appel suivant', async () => {
  const s = session({ FAKE_CRASH_ON_CALL: '1', FAKE_VARIANT: '2' });
  await s.handshake();
  const call = await s.request('tools/call', { name: 'echo', arguments: { text: 'x' } });
  assert.match(call.error.message, /arrêté/);
  assert.deepEqual((await s.request('ping')).result, {});
  const before = spawnLines().length;
  const again = await s.request('tools/call', { name: 'echo', arguments: { text: 'x' } });
  assert.ok(again.error);
  assert.equal(spawnLines().length, before + 1);
  await s.close();
});

await test('logging/setLevel reçu pendant le sommeil : rejoué au réveil', async () => {
  const s = session({ FAKE_VARIANT: '2' });
  await s.handshake();
  assert.deepEqual((await s.request('logging/setLevel', { level: 'debug' })).result, {});
  const call = await s.request('tools/call', { name: 'echo', arguments: { text: 'niveau' } });
  assert.equal(call.result.content[0].text, 'echo:niveau');
  await s.close();
  assert.match(fs.readFileSync(LOG, 'utf8'), /RECV logging\/setLevel "mcp-lazy:level"/);
});

await test('sonde server/discover (Claude Code récent) : servie depuis le cache à chaud', async () => {
  const probe = { _meta: { 'io.modelcontextprotocol/protocolVersion': '2026-07-28' } };
  const cold = session({}, undefined, 'probe');
  assert.equal((await cold.request('server/discover', probe)).error.code, -32601);
  await cold.handshake({ ...INIT, protocolVersion: '2025-11-25' });
  await cold.request('tools/list');
  await cold.close();
  const before = spawnLines().length;
  const warm = session({}, undefined, 'probe');
  assert.equal((await warm.request('server/discover', probe)).error.code, -32601);
  await warm.handshake({ ...INIT, protocolVersion: '2025-11-25' });
  assert.equal((await warm.request('tools/list')).result.tools.length, 1);
  await sleep(300);
  assert.equal(spawnLines().length, before, 'la sonde a réveillé le serveur');
  await warm.close();
});

// Doit rester en fin de suite : réécrit le cache avec une autre version de protocole.
await test('version de protocole différente : pas de cache, relais direct', async () => {
  const before = spawnLines().length;
  const s = session({ FAKE_VARIANT: '2' });
  const init = await s.handshake({ ...INIT, protocolVersion: '2024-11-05' });
  assert.equal(init.result.protocolVersion, '2024-11-05');
  assert.equal(spawnLines().length, before + 1);
  await s.close();
});

await test('commande introuvable : erreur JSON-RPC au lieu d\'un blocage', async () => {
  const s = session({}, ['commande-qui-n-existe-pas-xyz']);
  const init = await s.request('initialize', INIT);
  assert.match(init.error.message, /impossible de lancer/);
  await s.close();
});

console.log(results.join('\n'));
console.log(process.exitCode ? '\nÉCHEC' : `\n${results.length}/${results.length} tests OK`);
process.exit(process.exitCode ?? 0);
