import { appendFileSync, mkdirSync, statSync, renameSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { DATA_DIR } from './config.js';

const MAX_LOG_BYTES = 5 * 1024 * 1024;
let logFile = null;

export function initLog(dataDir = DATA_DIR) {
  mkdirSync(dataDir, { recursive: true });
  logFile = join(dataDir, 'relay.log');
}

function rotateIfNeeded() {
  try {
    if (existsSync(logFile) && statSync(logFile).size > MAX_LOG_BYTES) {
      renameSync(logFile, `${logFile}.1`);
    }
  } catch {
    // rotation best effort : ne jamais casser le proxy pour un log
  }
}

export function log(level, message, extra) {
  const line = `${new Date().toISOString()} [${level}] ${message}${extra ? ` ${JSON.stringify(extra)}` : ''}`;
  if (process.env.CLAUDE_RELAY_QUIET !== '1') console.log(line);
  if (!logFile) return;
  try {
    rotateIfNeeded();
    appendFileSync(logFile, `${line}\n`);
  } catch {
    // disque plein / verrou : on garde au moins la sortie console
  }
}

export const info = (m, e) => log('INFO', m, e);
export const warn = (m, e) => log('WARN', m, e);
export const error = (m, e) => log('ERROR', m, e);
