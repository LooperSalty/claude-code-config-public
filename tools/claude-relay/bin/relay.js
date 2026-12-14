#!/usr/bin/env node
// CLI claude-relay.
import { readFileSync, existsSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { loadConfig, ROOT_DIR } from '../src/config.js';
import { callRelay, isHealthy, startDetached, readPid, killPid } from '../src/control.js';
import { enableInClaudeSettings, disableInClaudeSettings, installStartup, removeStartup, CLAUDE_SETTINGS } from '../src/install.js';
import { checkProviders } from '../src/check.js';

const HELP = `claude-relay — relais Claude Code -> LLM gratuits quand la limite d'usage est atteinte

  claude-relay status            état du relais (Claude ou modèle de secours, providers, événements)
  claude-relay ensure            démarre le relais en arrière-plan s'il ne tourne pas (hook SessionStart)
  claude-relay start             lance le serveur au premier plan
  claude-relay stop              arrête le relais (Claude Code ne pourra plus joindre l'API tant qu'il est branché !)
  claude-relay mode <m>          auto (défaut) | fallback (forcer le relais) | anthropic (jamais de relais)
  claude-relay check             teste chaque modèle de secours configuré
  claude-relay enable            branche Claude Code (CLI + VS Code) sur le relais + démarrage auto Windows
  claude-relay disable           débranche Claude Code du relais (retour à la connexion directe)
  claude-relay keys              crée le fichier des clés API gratuites et affiche son chemin
  claude-relay logs [n]          dernières lignes du journal`;

const config = loadConfig();
mkdirSync(config.dataDir, { recursive: true });
const [command = 'status', arg] = process.argv.slice(2);

function formatTime(iso) {
  return iso ? new Date(iso).toLocaleString('fr-FR') : '—';
}

async function status() {
  if (!(await isHealthy(config))) {
    console.log(`Relais arrêté (http://${config.host}:${config.port}). Lance : claude-relay ensure`);
    process.exitCode = 1;
    return;
  }
  const s = await callRelay(config, '/relay/status');
  const who = s.relayActive ? `⚡ MODÈLE DE SECOURS${s.blockedUntil ? ` jusqu'à ${formatTime(s.blockedUntil)}` : ''}` : 'Claude (normal)';
  console.log(`Réponses servies par : ${who}`);
  console.log(`Mode : ${s.mode} · requêtes relayées au total : ${s.fallbackRequests}`);
  if (s.lastFallback) console.log(`Dernier relais : ${s.lastFallback.provider}/${s.lastFallback.model} (${formatTime(s.lastFallback.at)})`);
  console.log('Providers :');
  for (const [name, state] of Object.entries(s.providers)) console.log(`  - ${name} : ${state}`);
  const cooling = Object.entries(s.coolingDown);
  if (cooling.length) console.log(`En pause : ${cooling.map(([k, t]) => `${k} (jusqu'à ${formatTime(t)})`).join(', ')}`);
  if (s.recentEvents.length) {
    console.log('Événements récents :');
    for (const e of s.recentEvents.slice(-5)) console.log(`  ${formatTime(e.at)} ${e.type}${e.until ? ` -> ${formatTime(e.until)}` : ''}${e.mode ? ` ${e.mode}` : ''}`);
  }
}

async function ensure() {
  if (!(await isHealthy(config)) && !(await startDetached(config))) {
    console.error(`claude-relay : impossible de démarrer le relais (voir ${join(config.dataDir, 'supervisor.log')}). Secours : claude-relay disable`);
    process.exitCode = 1;
    return;
  }
  const s = await callRelay(config, '/relay/status');
  if (s.relayActive) {
    console.log(`⚡ claude-relay : la limite d'usage de Claude est atteinte, les réponses passent par un modèle gratuit${s.blockedUntil ? ` jusqu'à ${formatTime(s.blockedUntil)}` : ''}. Claude reprendra automatiquement la main.`);
  }
}

async function stop() {
  // Le serveur s'arrête avec le code 0, ce qui termine aussi le superviseur.
  try {
    await callRelay(config, '/relay/shutdown', { method: 'POST' });
  } catch {
    // Serveur injoignable : le superviseur est peut-être en attente de redémarrage.
    const pid = readPid(config, 'supervisor');
    if (pid) killPid(pid);
  }
  rmSync(join(config.dataDir, 'supervisor.pid'), { force: true });
  console.log('Relais arrêté.');
}

async function mode() {
  const s = await callRelay(config, `/relay/mode/${arg}`, { method: 'POST' });
  if (s.error) throw new Error(s.error);
  console.log(`Mode ${s.mode} : ${s.relayActive ? 'réponses servies par le modèle de secours' : 'réponses servies par Claude'}`);
}

async function check() {
  for (const r of await checkProviders(config)) {
    const icon = r.ok === null ? '·' : r.ok ? '✔' : '✖';
    console.log(`${icon} ${r.key.padEnd(52)} ${r.detail}${r.ms ? ` (${r.ms} ms)` : ''}`);
  }
}

async function enable() {
  if (!(await isHealthy(config)) && !(await startDetached(config))) {
    throw new Error('le relais ne démarre pas : branchement annulé (Claude Code reste en connexion directe)');
  }
  enableInClaudeSettings(config);
  const startup = installStartup();
  console.log(`Branché : ${CLAUDE_SETTINGS} (env + hook SessionStart), sauvegarde .bak-claude-relay`);
  console.log(`Démarrage automatique : ${startup}`);
  console.log('Les nouvelles sessions Claude Code (terminal et VS Code) passent par le relais.');
}

function disable() {
  disableInClaudeSettings(config);
  removeStartup();
  console.log('Débranché : Claude Code se connecte de nouveau directement à Anthropic (nouvelles sessions).');
}

function keys() {
  const envFile = join(config.dataDir, '.env');
  if (!existsSync(envFile)) writeFileSync(envFile, readFileSync(join(ROOT_DIR, '.env.example'), 'utf8'));
  console.log(`Colle tes clés dans : ${envFile} puis : claude-relay stop && claude-relay ensure`);
}

function logs() {
  const file = join(config.dataDir, 'relay.log');
  if (!existsSync(file)) return console.log('Aucun journal pour le moment.');
  console.log(readFileSync(file, 'utf8').trimEnd().split('\n').slice(-(Number(arg) || 30)).join('\n'));
}

const COMMANDS = {
  status,
  ensure,
  stop,
  mode,
  check,
  enable,
  disable,
  keys,
  logs,
  start: () => import('../src/server.js').then((m) => m.main()),
  help: () => console.log(HELP),
};

const handler = COMMANDS[command];
if (!handler) {
  console.log(HELP);
  process.exitCode = 1;
} else {
  Promise.resolve(handler()).catch((err) => {
    console.error(`claude-relay : ${err.message}`);
    process.exitCode = 1;
  });
}
