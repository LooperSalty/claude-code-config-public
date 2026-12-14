#!/usr/bin/env node
// Configure Claude dans le terminal, VS Code et l'application Desktop.
// Usage : node configurer.mjs [--simulation] [--avec-skills] [--sans-plugins]
//                             [--sans-mcp] [--cible=code,vscode,desktop]
// Relançable : ce qui existe déjà est gardé ou sauvegardé avant modification.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO = path.dirname(fileURLToPath(import.meta.url));
const WINDOWS = process.platform === 'win32';
const HOME = os.homedir();
/** Compte Windows dont les chemins figurent dans le dépôt. */
export const ORIGIN_USER = 'UTILISATEUR';
const ORIGIN_HOME = new RegExp(String.raw`C:(\\\\|\\|/)Users\1${ORIGIN_USER}(?![\w-])`, 'gi');
const EXTENSION = 'anthropic.claude-code';
const OFFICIAL_MARKETPLACE = 'anthropics/claude-plugins-official';
const TARGETS = ['code', 'vscode', 'desktop'];
const CLAUDE_HOME_DIRS = ['rules', 'agents', 'commands', 'hooks', 'skills', 'workflows'];

const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

/** Le dépôt l'emporte, les listes s'additionnent, les clés absentes du dépôt restent. */
export function merge(current, wanted) {
  if (Array.isArray(current) && Array.isArray(wanted)) {
    const seen = new Set(current.map((v) => JSON.stringify(v)));
    return [...current, ...wanted.filter((v) => !seen.has(JSON.stringify(v)))];
  }
  if (!isObject(current) || !isObject(wanted)) return wanted;
  const merged = Object.entries(wanted).map(([key, value]) => [
    key,
    Object.hasOwn(current, key) ? merge(current[key], value) : value,
  ]);
  return { ...current, ...Object.fromEntries(merged) };
}

/** Une marketplace déjà déclarée garde sa source : elle peut viser un dossier local. */
export function mergeSettings(current, wanted) {
  const { extraKnownMarketplaces: known = {} } = current;
  const merged = merge(current, wanted);
  return { ...merged, extraKnownMarketplaces: { ...wanted.extraKnownMarketplaces, ...known } };
}

/** Remplace le dossier personnel d'origine par celui de cette machine. */
export function adaptHome(text, home = HOME) {
  return text.replace(ORIGIN_HOME, (_, sep) =>
    home.startsWith('/') ? home : home.split(/[\\/]/).join(sep),
  );
}

/**
 * Ajoute les clés manquantes à un JSON avec commentaires, sans toucher au reste :
 * le relire puis le réécrire effacerait les commentaires de l'utilisateur.
 */
export function addMissingKeys(text, settings) {
  const source = text.trim() ? text : '{\n}\n';
  const has = (key) => source.includes(`"${key}"`);
  const missing = Object.entries(settings).filter(([key]) => !has(key));
  if (!missing.length) return { text, added: [] };
  const blank = /^(?:\s|\/\/[^\n]*(?:\n|$)|\/\*[\s\S]*?\*\/)*/;
  const open = source.match(blank)[0].length + (source.startsWith('﻿') ? 1 : 0);
  if (source[open] !== '{') throw new Error("le fichier ne commence pas par « { »");
  const rest = source.slice(open + 1);
  const empty = rest.slice(rest.match(blank)[0].length).startsWith('}');
  const lines = missing.map(([key, value]) => `    ${JSON.stringify(key)}: ${JSON.stringify(value)}`);
  return {
    text: `${source.slice(0, open + 1)}\n${lines.join(',\n')}${empty ? '' : ','}${rest}`,
    added: missing.map(([key]) => key),
  };
}

/** Commande d'un serveur MCP ; sous Windows, npx n'est lançable que par cmd. */
export function mcpCommand(server, windows = WINDOWS) {
  const args = server.args ?? [];
  return windows && server.command === 'npx'
    ? { command: 'cmd', args: ['/c', 'npx', ...args] }
    : { command: server.command, args };
}

/** Serveurs du dépôt destinés à ce client et dont les clés secrètes sont renseignées. */
export function serversFor(client, inventory, env = process.env) {
  const ready = [];
  const waiting = [];
  for (const [name, server] of Object.entries(inventory.global ?? {})) {
    if (!server._clients?.includes(client)) continue;
    const secrets = Object.keys(server.env ?? {});
    const absent = secrets.filter((key) => !env[key]);
    if (absent.length) waiting.push({ name, absent });
    else ready.push({ name, server, secrets });
  }
  return { ready, waiting };
}

/** Git peut changer les fins de ligne : ce n'est pas une modification. */
function sameText(file, next) {
  const unify = (text) => text.replaceAll('\r\n', '\n');
  return typeof next === 'string' && fs.existsSync(file) && unify(fs.readFileSync(file, 'utf8')) === unify(next);
}

function parseOptions(argv) {
  const options = { dryRun: false, skills: false, plugins: true, mcp: true, targets: TARGETS };
  for (const arg of argv) {
    if (arg === '--simulation') options.dryRun = true;
    else if (arg === '--avec-skills') options.skills = true;
    else if (arg === '--sans-plugins') options.plugins = false;
    else if (arg === '--sans-mcp') options.mcp = false;
    else if (arg.startsWith('--cible=')) options.targets = arg.slice(8).split(',');
    else throw new Error(`option inconnue : ${arg}`);
  }
  const unknown = options.targets.filter((t) => !TARGETS.includes(t));
  if (unknown.length) throw new Error(`cible inconnue : ${unknown.join(', ')} (${TARGETS.join(', ')})`);
  return options;
}

class Installer {
  constructor(options) {
    this.options = options;
    this.failures = 0;
    const stamp = new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-');
    this.claudeDir = process.env.CLAUDE_CONFIG_DIR || path.join(HOME, '.claude');
    this.backups = path.join(this.claudeDir, 'sauvegardes', stamp);
  }

  step(title) { console.log(`\n=== ${title} ===`); }
  ok(message) { console.log(`  [ok] ${message}`); }
  info(message) { console.log(`  [..] ${message}`); }
  fail(message) { this.failures += 1; console.log(`  [!!] ${message}`); }

  /** Écrit un fichier si son contenu change, après avoir sauvegardé l'ancien. */
  write(file, content) {
    const next = Buffer.from(content);
    const exists = fs.existsSync(file);
    if (exists && fs.readFileSync(file).equals(next)) return false;
    if (this.options.dryRun) return true;
    if (exists) {
      const copy = path.join(this.backups, file.replace(/^([A-Za-z]):/, '$1').replace(/^[\\/]+/, ''));
      fs.mkdirSync(path.dirname(copy), { recursive: true });
      fs.copyFileSync(file, copy);
    }
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, next);
    return true;
  }

  /** Copie un dossier du dépôt ; les fichiers en plus à l'arrivée sont gardés. */
  copyDir(from, to, skip = () => false) {
    let changed = 0;
    for (const entry of fs.readdirSync(from, { recursive: true, withFileTypes: true })) {
      if (!entry.isFile()) continue;
      const source = path.join(entry.parentPath ?? entry.path, entry.name);
      const target = path.join(to, path.relative(from, source));
      if (skip(target)) continue;
      const raw = fs.readFileSync(source);
      const next = raw.includes(0) ? raw : adaptHome(raw.toString('utf8'));
      if (sameText(target, next)) continue;
      if (this.write(target, next)) changed += 1;
    }
    return changed;
  }

  /** Lance une commande. Les arguments viennent du dépôt, jamais d'une saisie. */
  run(command, args, { quiet = true } = {}) {
    if (this.options.dryRun) {
      this.info(`simulation : ${command} ${args.join(' ')}`);
      return { ok: true, output: '' };
    }
    const options = { encoding: 'utf8', stdio: quiet ? 'pipe' : 'inherit' };
    let result = spawnSync(command, args, options);
    // Sous Windows, les commandes .cmd (code, npx) ne démarrent que par un shell.
    if (result.error?.code === 'ENOENT' && WINDOWS) {
      const line = [command, ...args].map((arg) => (/[\s&|<>^"]/.test(arg) ? `"${arg}"` : arg)).join(' ');
      result = spawnSync(line, { ...options, shell: true });
    }
    const output = `${result.stdout ?? ''}${result.stderr ?? ''}`.trim();
    return { ok: !result.error && result.status === 0, output };
  }

  has(command) {
    return spawnSync(WINDOWS ? 'where.exe' : 'which', [command], { stdio: 'ignore' }).status === 0;
  }

  /** ~/.claude est lu par le terminal, par VS Code et par l'onglet Code de Desktop. */
  configureClaudeDir(settings) {
    this.step(`Réglages communs (${this.claudeDir})`);
    const file = path.join(this.claudeDir, 'settings.json');
    try {
      const current = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : {};
      const changed = this.write(file, `${JSON.stringify(mergeSettings(current, settings), null, 2)}\n`);
      this.ok(`settings.json ${changed ? 'mis à jour' : 'déjà à jour'}`);
    } catch (error) {
      this.fail(`settings.json laissé tel quel : ${error.message}`);
    }
    const home = path.join(REPO, 'claude-home');
    const memory = adaptHome(fs.readFileSync(path.join(home, 'CLAUDE.md'), 'utf8'));
    this.ok(`CLAUDE.md ${this.write(path.join(this.claudeDir, 'CLAUDE.md'), memory) ? 'mis à jour' : 'déjà à jour'}`);
    for (const name of CLAUDE_HOME_DIRS) {
      const from = path.join(home, name);
      if (!fs.existsSync(from)) continue;
      this.ok(`${name} : ${this.copyDir(from, path.join(this.claudeDir, name))} fichier(s) modifié(s)`);
    }
  }

  installPlugins(settings) {
    this.step('Plugins');
    if (!this.has('claude')) return this.info('Claude Code absent : plugins ignorés');
    for (const [name, { source }] of Object.entries(settings.extraKnownMarketplaces ?? {})) {
      if (source.source === 'directory') this.copyLocalMarketplace(source.path);
      this.addMarketplace(name, source.repo ?? source.path);
    }
    this.addMarketplace('claude-plugins-official', OFFICIAL_MARKETPLACE);
    const registry = path.join(this.claudeDir, 'plugins', 'installed_plugins.json');
    const installed = fs.existsSync(registry) ? JSON.parse(fs.readFileSync(registry, 'utf8')).plugins ?? {} : {};
    const wanted = Object.entries(settings.enabledPlugins ?? {}).filter(([, on]) => on);
    for (const [plugin] of wanted) {
      if (Object.hasOwn(installed, plugin)) continue;
      const result = this.run('claude', ['plugin', 'install', plugin, '--scope', 'user']);
      if (result.ok) this.ok(plugin);
      else this.fail(`${plugin} : ${result.output.split('\n').at(-1)}`);
    }
    this.ok(`${wanted.length} plugin(s) demandés par le dépôt`);
  }

  addMarketplace(name, source) {
    const registry = path.join(this.claudeDir, 'plugins', 'known_marketplaces.json');
    if (fs.existsSync(registry) && Object.hasOwn(JSON.parse(fs.readFileSync(registry, 'utf8')), name)) return;
    const result = this.run('claude', ['plugin', 'marketplace', 'add', source]);
    if (!result.ok && !/already/i.test(result.output)) this.fail(`marketplace ${name} : ${result.output.split('\n').at(-1)}`);
  }

  /** Les mods locaux sont lus en place ; ceux que l'utilisateur a ajoutés restent dans la liste. */
  copyLocalMarketplace(target) {
    const from = path.join(REPO, 'claude-mods');
    if (!fs.existsSync(from)) return;
    const list = path.join(target, '.claude-plugin', 'marketplace.json');
    const exists = fs.existsSync(list);
    if (exists) {
      const current = JSON.parse(fs.readFileSync(list, 'utf8'));
      const { plugins } = JSON.parse(fs.readFileSync(path.join(from, '.claude-plugin', 'marketplace.json'), 'utf8'));
      const missing = plugins.filter(({ name }) => !current.plugins.some((p) => p.name === name));
      const next = { ...current, plugins: [...current.plugins, ...missing] };
      if (missing.length) this.write(list, `${JSON.stringify(next, null, 2)}\n`);
    }
    const changed = this.copyDir(from, target, (file) => exists && file === list);
    this.ok(`mods locaux : ${changed} fichier(s) modifié(s) dans ${target}`);
  }

  installSkills() {
    this.step('Skills tiers');
    if (!this.has('npx')) return this.fail('npx absent : installe Node.js');
    process.env.DISABLE_TELEMETRY = '1';
    const sources = JSON.parse(fs.readFileSync(path.join(REPO, 'claude-home', 'skills-sources.json'), 'utf8'));
    for (const [repo, skills] of Object.entries(sources)) {
      const args = ['-y', 'skills', 'add', repo, '--skill', ...skills, '-g', '-a', 'claude-code', '-y', '--copy'];
      const result = this.run('npx', args);
      if (result.ok) this.ok(repo);
      else this.fail(`${repo} : ${result.output.split('\n').at(-1)}`);
    }
  }

  reportWaiting(waiting) {
    for (const { name, absent } of waiting) this.info(`${name} ignoré : renseigne ${absent.join(', ')} dans .env`);
  }

  registerCodeServers(inventory) {
    this.step('Serveurs MCP : terminal et VS Code');
    if (!this.has('claude')) return this.info('Claude Code absent : serveurs ignorés');
    const { ready, waiting } = serversFor('code', inventory);
    for (const { name, server, secrets } of ready) {
      const { command, args } = mcpCommand(server);
      const env = secrets.flatMap((key) => ['--env', `${key}=${process.env[key]}`]);
      // En simulation, ne pas afficher la valeur des clés.
      const shown = this.options.dryRun ? [] : env;
      const result = this.run('claude', ['mcp', 'add', '--scope', 'user', name, ...shown, '--', command, ...args]);
      if (result.ok || /already exists/i.test(result.output)) this.ok(name);
      else this.fail(`${name} : ${result.output.split('\n').at(-1)}`);
    }
    this.reportWaiting(waiting);
  }

  configureVsCode() {
    this.step('VS Code');
    const bases = {
      win32: process.env.APPDATA ?? path.join(HOME, 'AppData', 'Roaming'),
      darwin: path.join(HOME, 'Library', 'Application Support'),
    };
    const base = bases[process.platform] ?? process.env.XDG_CONFIG_HOME ?? path.join(HOME, '.config');
    if (!this.has('code')) return this.info('commande « code » absente : VS Code ignoré');
    const result = this.run('code', ['--install-extension', EXTENSION]);
    if (result.ok) this.ok(`extension ${EXTENSION}`);
    else this.fail(`extension ${EXTENSION} : ${result.output.split('\n').at(-1)}`);
    const file = path.join(base, 'Code', 'User', 'settings.json');
    const wanted = JSON.parse(fs.readFileSync(path.join(REPO, 'clients', 'vscode.json'), 'utf8'));
    try {
      const current = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
      const { text, added } = addMissingKeys(current, wanted);
      if (added.length) this.write(file, text);
      this.ok(added.length ? `réglages ajoutés : ${added.join(', ')}` : 'réglages déjà présents');
    } catch (error) {
      this.fail(`réglages VS Code laissés tels quels : ${error.message}`);
    }
  }

  configureDesktop(inventory) {
    this.step('Claude Desktop');
    const dir = desktopDir();
    if (!fs.existsSync(dir)) return this.info('Claude Desktop absent ou jamais ouvert : ignoré');
    const file = path.join(dir, 'claude_desktop_config.json');
    const { ready, waiting } = serversFor('desktop', inventory);
    try {
      const current = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : {};
      const known = current.mcpServers ?? {};
      const added = ready.filter(({ name }) => !Object.hasOwn(known, name));
      const entries = added.map(({ name, server, secrets }) => {
        const env = Object.fromEntries(secrets.map((key) => [key, process.env[key]]));
        return [name, { ...mcpCommand(server), ...(secrets.length ? { env } : {}) }];
      });
      const next = { ...current, mcpServers: { ...known, ...Object.fromEntries(entries) } };
      if (added.length) this.write(file, `${JSON.stringify(next, null, 2)}\n`);
      this.ok(added.length ? `serveurs MCP ajoutés : ${added.map((a) => a.name).join(', ')}` : 'serveurs MCP déjà présents');
      if (added.length) this.info('quitte puis rouvre Claude Desktop (clic droit sur son icône, Quitter)');
    } catch (error) {
      this.fail(`configuration Desktop laissée telle quelle : ${error.message}`);
    }
    this.reportWaiting(waiting);
  }
}

/** L'application du Microsoft Store range ses fichiers dans son propre dossier. */
function desktopDir() {
  if (process.platform === 'darwin') return path.join(HOME, 'Library', 'Application Support', 'Claude');
  if (!WINDOWS) return path.join(process.env.XDG_CONFIG_HOME ?? path.join(HOME, '.config'), 'Claude');
  const packages = path.join(process.env.LOCALAPPDATA ?? path.join(HOME, 'AppData', 'Local'), 'Packages');
  const store = fs.existsSync(packages) ? fs.readdirSync(packages).filter((n) => n.startsWith('Claude_')) : [];
  const inside = store.map((n) => path.join(packages, n, 'LocalCache', 'Roaming', 'Claude'));
  return inside.find((d) => fs.existsSync(d)) ?? path.join(process.env.APPDATA ?? path.join(HOME, 'AppData', 'Roaming'), 'Claude');
}

function main() {
  const options = parseOptions(process.argv.slice(2));
  // Les variables déjà définies sur la machine gardent la priorité sur .env.
  const envFile = path.join(REPO, '.env');
  if (fs.existsSync(envFile)) process.loadEnvFile(envFile);
  const installer = new Installer(options);
  const read = (name) => JSON.parse(adaptHome(fs.readFileSync(path.join(REPO, name), 'utf8')));
  const settings = read('settings.json');
  const inventory = read('mcp-servers.json');
  const wants = (target) => options.targets.includes(target);
  if (options.dryRun) console.log('Simulation : rien ne sera modifié.');
  // VS Code et l'onglet Code de Desktop lisent aussi ~/.claude : étape toujours faite.
  installer.configureClaudeDir(settings);
  if (options.plugins) installer.installPlugins(settings);
  if (options.skills) installer.installSkills();
  if (options.mcp && (wants('code') || wants('vscode'))) installer.registerCodeServers(inventory);
  if (wants('vscode')) installer.configureVsCode();
  if (wants('desktop') && options.mcp) installer.configureDesktop(inventory);
  installer.step('Terminé');
  if (fs.existsSync(installer.backups)) installer.info(`anciens fichiers gardés dans ${installer.backups}`);
  if (installer.failures) installer.info(`${installer.failures} échec(s) signalé(s) par [!!] : corrige puis relance`);
  process.exitCode = installer.failures ? 1 : 0;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    main();
  } catch (error) {
    console.error(`Erreur : ${error.message}`);
    process.exitCode = 2;
  }
}
