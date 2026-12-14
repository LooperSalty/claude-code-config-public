import { readFileSync, existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

export const ROOT_DIR = join(dirname(fileURLToPath(import.meta.url)), '..');
export const DATA_DIR = process.env.CLAUDE_RELAY_HOME || join(homedir(), '.claude-relay');

/** Parse un fichier .env minimal (KEY=VALUE, # commentaires). */
export function parseEnv(text) {
  const out = {};
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq <= 0) continue;
    const key = line.slice(0, eq).trim();
    const value = line.slice(eq + 1).trim().replace(/^(['"])(.*)\1$/, '$2');
    if (value) out[key] = value;
  }
  return out;
}

function readJson(path) {
  return JSON.parse(readFileSync(path, 'utf8'));
}

function readEnvFile(path) {
  return existsSync(path) ? parseEnv(readFileSync(path, 'utf8')) : {};
}

function resolveProviders(providers, env) {
  return Object.fromEntries(
    Object.entries(providers).map(([name, p]) => {
      const apiKey = p.apiKeyEnv ? env[p.apiKeyEnv] || null : null;
      const enabled = p.enabled !== false && (Boolean(apiKey) || Boolean(p.keyOptional));
      return [name, Object.freeze({ ...p, name, apiKey, enabled, quirks: p.quirks || [] })];
    }),
  );
}

function validate(config) {
  if (!Number.isInteger(config.port) || config.port <= 0) throw new Error('config.port invalide');
  for (const [chainName, chain] of Object.entries(config.chains)) {
    if (!Array.isArray(chain)) throw new Error(`chaîne "${chainName}" invalide`);
    for (const step of chain) {
      if (!config.providers[step.provider]) {
        throw new Error(`chaîne "${chainName}" : provider inconnu "${step.provider}"`);
      }
    }
  }
  return config;
}

/**
 * Charge config.json (défauts du dépôt) + ~/.claude-relay/config.json (surcharges)
 * + clés API depuis ~/.claude-relay/.env et l'environnement.
 */
export function loadConfig({ dataDir = DATA_DIR, env = process.env } = {}) {
  const base = readJson(join(ROOT_DIR, 'config.json'));
  const userPath = join(dataDir, 'config.json');
  const user = existsSync(userPath) ? readJson(userPath) : {};
  const mergedEnv = { ...readEnvFile(join(dataDir, '.env')), ...env };
  const merged = {
    ...base,
    ...user,
    providers: { ...base.providers, ...(user.providers || {}) },
    chains: { ...base.chains, ...(user.chains || {}) },
  };
  const port = Number(mergedEnv.CLAUDE_RELAY_PORT || merged.port);
  return Object.freeze(
    validate({ ...merged, port, dataDir, providers: resolveProviders(merged.providers, mergedEnv) }),
  );
}
