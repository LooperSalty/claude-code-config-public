// Pilotage du relais en cours d'exécution (via ses routes /relay/*) et démarrage en arrière-plan.
import { spawn } from 'node:child_process';
import { readFileSync, existsSync, openSync } from 'node:fs';
import { join } from 'node:path';
import { ROOT_DIR } from './config.js';

export function relayUrl(config) {
  return `http://${config.host}:${config.port}`;
}

export async function callRelay(config, path, { method = 'GET', timeoutMs = 2000 } = {}) {
  const res = await fetch(`${relayUrl(config)}${path}`, {
    method,
    headers: { 'x-claude-relay': '1' },
    signal: AbortSignal.timeout(timeoutMs),
  });
  return res.json();
}

export async function isHealthy(config) {
  try {
    return (await callRelay(config, '/relay/health', { timeoutMs: 1500 })).ok === true;
  } catch {
    return false;
  }
}

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** Lance le superviseur détaché (fenêtre cachée) et attend que le relais réponde. */
export async function startDetached(config, { waitMs = 8000 } = {}) {
  const logFd = openSync(join(config.dataDir, 'supervisor.log'), 'a');
  const child = spawn(process.execPath, [join(ROOT_DIR, 'bin', 'supervise.js')], {
    detached: true,
    windowsHide: true,
    stdio: ['ignore', logFd, logFd],
    env: { ...process.env, CLAUDE_RELAY_QUIET: '1' },
  });
  child.unref();
  const deadline = Date.now() + waitMs;
  while (Date.now() < deadline) {
    if (await isHealthy(config)) return true;
    await wait(250);
  }
  return false;
}

export function readPid(config, name) {
  const file = join(config.dataDir, `${name}.pid`);
  if (!existsSync(file)) return null;
  const pid = Number(readFileSync(file, 'utf8').trim());
  return Number.isInteger(pid) && pid > 0 ? pid : null;
}

export function killPid(pid) {
  try {
    process.kill(pid);
    return true;
  } catch {
    return false;
  }
}
