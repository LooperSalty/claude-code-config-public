#!/usr/bin/env node
// Superviseur : garde le serveur claude-relay en vie (redémarrage avec backoff).
import { spawn } from 'node:child_process';
import { writeFileSync, readFileSync, mkdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { loadConfig, ROOT_DIR } from '../src/config.js';
import { isHealthy } from '../src/control.js';

const MAX_BACKOFF_MS = 30_000;
const STABLE_RUN_MS = 60_000;

const config = loadConfig();
mkdirSync(config.dataDir, { recursive: true });
const pidFile = join(config.dataDir, 'supervisor.pid');

if (await isHealthy(config)) {
  console.log(`${new Date().toISOString()} relais déjà actif sur le port ${config.port}, superviseur inutile`);
  process.exit(0);
}

let child = null;
let backoff = 1000;

writeFileSync(pidFile, String(process.pid));
// Ne supprime le fichier que s'il nous appartient encore (plusieurs "ensure" simultanés possibles).
const cleanup = () => {
  try {
    if (readFileSync(pidFile, 'utf8').trim() === String(process.pid)) rmSync(pidFile, { force: true });
  } catch {
    // fichier déjà supprimé
  }
};
process.on('exit', cleanup);
for (const signal of ['SIGINT', 'SIGTERM', 'SIGBREAK']) {
  process.on(signal, () => {
    child?.kill();
    process.exit(0);
  });
}

function run() {
  const startedAt = Date.now();
  child = spawn(process.execPath, [join(ROOT_DIR, 'src', 'server.js')], {
    stdio: 'inherit',
    windowsHide: true,
    env: process.env,
  });
  child.on('exit', async (code) => {
    if (code === 0) {
      console.log(`${new Date().toISOString()} arrêt demandé (code 0) : fin du superviseur`);
      process.exit(0);
    }
    if (await isHealthy(config)) {
      console.log(`${new Date().toISOString()} un autre relais répond déjà : arrêt du superviseur`);
      process.exit(0);
    }
    backoff = Date.now() - startedAt > STABLE_RUN_MS ? 1000 : Math.min(backoff * 2, MAX_BACKOFF_MS);
    console.log(`${new Date().toISOString()} serveur arrêté (code ${code}), redémarrage dans ${backoff} ms`);
    setTimeout(run, backoff);
  });
}

run();
