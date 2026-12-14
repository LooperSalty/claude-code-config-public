// Branchement de Claude Code (CLI + extension VS Code) sur le relais, et démarrage automatique Windows.
import { readFileSync, writeFileSync, existsSync, copyFileSync, rmSync, mkdirSync, renameSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { ROOT_DIR } from './config.js';

export const CLAUDE_SETTINGS = join(homedir(), '.claude', 'settings.json');
const RELAY_CLI = join(ROOT_DIR, 'bin', 'relay.js');
const HOOK_MARKER = 'claude-relay';
const STARTUP_DIR = join(process.env.APPDATA || join(homedir(), 'AppData', 'Roaming'), 'Microsoft', 'Windows', 'Start Menu', 'Programs', 'Startup');
const STARTUP_FILE = join(STARTUP_DIR, 'claude-relay.vbs');

/** Variables injectées dans Claude Code. La 2e garde intactes les fonctions "first-party"
 * (outil Advisor, catalogue de modèles, Remote Control…) : le relais est transparent pour Anthropic. */
export function relayEnv(config) {
  return {
    ANTHROPIC_BASE_URL: `http://${config.host}:${config.port}`,
    _CLAUDE_CODE_ASSUME_FIRST_PARTY_BASE_URL: '1',
    ENABLE_TOOL_SEARCH: 'true',
  };
}

function ensureHookCommand() {
  return `node "${RELAY_CLI}" ensure`;
}

function isRelayHook(entry) {
  return (entry.hooks || []).some((h) => String(h.command || '').includes(HOOK_MARKER));
}

export function withRelay(settings, config) {
  const sessionStart = (settings.hooks?.SessionStart || []).filter((e) => !isRelayHook(e));
  return {
    ...settings,
    env: { ...(settings.env || {}), ...relayEnv(config) },
    hooks: {
      ...(settings.hooks || {}),
      SessionStart: [
        { matcher: '', hooks: [{ type: 'command', command: ensureHookCommand(), timeout: 15 }] },
        ...sessionStart,
      ],
    },
  };
}

/** Valeurs que l'utilisateur avait déjà pour nos variables (à restaurer au débranchement). */
export function previousValues(settings, config) {
  const ours = relayEnv(config);
  return Object.fromEntries(
    Object.entries(settings.env || {}).filter(([k, v]) => k in ours && v !== ours[k]),
  );
}

export function withoutRelay(settings, config, previous = {}) {
  const env = {
    ...Object.fromEntries(Object.entries(settings.env || {}).filter(([k]) => !(k in relayEnv(config)))),
    ...previous,
  };
  const sessionStart = (settings.hooks?.SessionStart || []).filter((e) => !isRelayHook(e));
  const { env: _oldEnv, ...rest } = settings;
  return {
    ...rest,
    ...(Object.keys(env).length ? { env } : {}),
    hooks: { ...(settings.hooks || {}), SessionStart: sessionStart },
  };
}

function readSettings(file) {
  if (!existsSync(file)) return {};
  return JSON.parse(readFileSync(file, 'utf8').replace(/^﻿/, ''));
}

/** Réécriture atomique (fichier temporaire + rename) ; sauvegarde de l'original une seule fois. */
function rewriteSettings(transform, file = CLAUDE_SETTINGS) {
  const current = readSettings(file);
  const backup = `${file}.bak-claude-relay`;
  if (existsSync(file) && !existsSync(backup)) copyFileSync(file, backup);
  const tmp = `${file}.tmp-claude-relay`;
  writeFileSync(tmp, `${JSON.stringify(transform(current), null, 2)}\n`);
  renameSync(tmp, file);
}

function previousFile(config) {
  return join(config.dataDir, 'previous-env.json');
}

export function enableInClaudeSettings(config, file = CLAUDE_SETTINGS) {
  const previous = previousValues(readSettings(file), config);
  if (Object.keys(previous).length && !existsSync(previousFile(config))) {
    writeFileSync(previousFile(config), JSON.stringify(previous, null, 2));
  }
  rewriteSettings((s) => withRelay(s, config), file);
}

export function disableInClaudeSettings(config, file = CLAUDE_SETTINGS) {
  const prevPath = previousFile(config);
  const previous = existsSync(prevPath) ? JSON.parse(readFileSync(prevPath, 'utf8')) : {};
  rewriteSettings((s) => withoutRelay(s, config, previous), file);
  rmSync(prevPath, { force: true });
}

export function installStartup() {
  mkdirSync(STARTUP_DIR, { recursive: true });
  const cmd = `""${process.execPath}"" ""${RELAY_CLI}"" ensure`;
  // Fichier VBS en ASCII (WScript lit l'ANSI) : fenêtre cachée, sans attendre.
  writeFileSync(STARTUP_FILE, `' claude-relay: start the Claude Code relay at logon\r\nCreateObject("WScript.Shell").Run "${cmd}", 0, False\r\n`);
  return STARTUP_FILE;
}

export function removeStartup() {
  rmSync(STARTUP_FILE, { force: true });
}
