#!/usr/bin/env node
// Branche (ou débranche) mcp-lazy devant tous les serveurs MCP stdio :
//   ~/.claude.json (global + projets), .mcp.json des plugins, config Claude Desktop.
// Usage : node apply.mjs [--dry-run] [--undo] [--exclude nom1,nom2]
// Idempotent : relancer après l'ajout d'un MCP ou la mise à jour d'un plugin.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const HOME = os.homedir();
const LAZY_DIR = path.join(HOME, '.claude', 'mcp-lazy');
const EXE = path.join(LAZY_DIR, 'mcp-lazy.exe').replaceAll('\\', '/');
const BACKUP_DIR = path.join(LAZY_DIR, 'backups');

const argv = process.argv.slice(2);
const UNDO = argv.includes('--undo');
const DRY_RUN = argv.includes('--dry-run');
const excludeAt = argv.indexOf('--exclude');
const EXCLUDE = new Set(excludeAt >= 0 ? (argv[excludeAt + 1] || '').split(',').filter(Boolean) : []);

const isWrapped = (server) => /mcp-lazy(\.exe)?$/i.test(server?.command || '');
const isStdio = (server) => typeof server?.command === 'string' && (!server.type || server.type === 'stdio');

const wrap = (name, server) => ({
  ...server,
  command: EXE,
  args: ['--name', name, '--', server.command, ...(server.args || [])],
});

const unwrap = (server) => {
  const args = server.args || [];
  const sep = args.indexOf('--');
  return sep < 0 || sep + 1 >= args.length ? server : { ...server, command: args[sep + 1], args: args.slice(sep + 2) };
};

/** Renvoie une nouvelle map de serveurs + la liste des noms modifiés. */
function transform(servers, namePrefix) {
  if (!servers || typeof servers !== 'object') return { servers, changed: [] };
  const changed = [];
  const next = Object.fromEntries(Object.entries(servers).map(([name, server]) => {
    const updated = UNDO
      ? (isWrapped(server) ? unwrap(server) : server)
      : (isStdio(server) && !isWrapped(server) && !EXCLUDE.has(name) ? wrap(`${namePrefix}${name}`, server) : server);
    if (updated !== server) changed.push(name);
    return [name, updated];
  }));
  return { servers: next, changed };
}

function writeWithBackup(file, original, nextText) {
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const safeName = file.replace(/^[A-Za-z]:/, '').replace(/[\\/]+/g, '_');
  fs.mkdirSync(BACKUP_DIR, { recursive: true });
  fs.writeFileSync(path.join(BACKUP_DIR, `${safeName}.${stamp}.bak`), original);
  const tmp = `${file}.mcp-lazy-${process.pid}.tmp`;
  fs.writeFileSync(tmp, nextText);
  fs.renameSync(tmp, file);
}

/** Lit un JSON, applique `edit` (pure) et réécrit seulement s'il y a des changements. */
function updateJsonFile(file, label, edit) {
  if (!fs.existsSync(file)) return [];
  const original = fs.readFileSync(file, 'utf8');
  let data;
  try {
    data = JSON.parse(original);
  } catch (err) {
    console.error(`  ! ${label} : JSON illisible (${err.message}), ignoré`);
    return [];
  }
  const { next, changed } = edit(data);
  if (changed.length && !DRY_RUN) writeWithBackup(file, original, `${JSON.stringify(next, null, 2)}\n`);
  return changed.map((name) => `${label} :: ${name}`);
}

function editClaudeJson(data) {
  const user = transform(data.mcpServers, '');
  const projectEntries = Object.entries(data.projects || {}).map(([dir, project]) => {
    const result = transform(project.mcpServers, '');
    return { dir, project: result.changed.length ? { ...project, mcpServers: result.servers } : project, changed: result.changed.map((n) => `${path.basename(dir)}/${n}`) };
  });
  const changed = [...user.changed, ...projectEntries.flatMap((p) => p.changed)];
  const next = {
    ...data,
    ...(user.changed.length ? { mcpServers: user.servers } : {}),
    ...(data.projects ? { projects: Object.fromEntries(projectEntries.map((p) => [p.dir, p.project])) } : {}),
  };
  return { next, changed };
}

const editMcpMap = (prefix) => (data) => {
  if (data.mcpServers) {
    const result = transform(data.mcpServers, prefix);
    return { next: { ...data, mcpServers: result.servers }, changed: result.changed };
  }
  const result = transform(data, prefix);
  return { next: result.servers, changed: result.changed };
};

/** Extension Claude Desktop : la commande vit dans manifest.json → server.mcp_config. */
const editExtensionManifest = (id) => (data) => {
  const config = data.server?.mcp_config;
  if (!config) return { next: data, changed: [] };
  const result = transform({ [id]: config }, 'desktop-ext-');
  return result.changed.length
    ? { next: { ...data, server: { ...data.server, mcp_config: result.servers[id] } }, changed: result.changed }
    : { next: data, changed: [] };
};

function desktopExtensionManifests() {
  const root = path.join(process.env.APPDATA || '', 'Claude', 'Claude Extensions');
  if (!fs.existsSync(root)) return [];
  return fs.readdirSync(root, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => ({ file: path.join(root, entry.name, 'manifest.json'), id: entry.name }))
    .filter(({ file }) => fs.existsSync(file));
}

function pluginMcpFiles() {
  const cacheDir = path.join(HOME, '.claude', 'plugins', 'cache');
  const dirs = (p) => (fs.existsSync(p) ? fs.readdirSync(p, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => path.join(p, d.name)) : []);
  return dirs(cacheDir).flatMap(dirs).flatMap(dirs)
    .map((versionDir) => ({ file: path.join(versionDir, '.mcp.json'), plugin: path.basename(path.dirname(versionDir)) }))
    .filter(({ file }) => fs.existsSync(file));
}

if (!UNDO && !fs.existsSync(EXE)) {
  console.error(`mcp-lazy.exe introuvable : ${EXE}`);
  process.exit(1);
}

const report = [
  ...updateJsonFile(path.join(HOME, '.claude.json'), 'Claude Code', editClaudeJson),
  ...pluginMcpFiles().flatMap(({ file, plugin }) => updateJsonFile(file, `plugin ${plugin}`, editMcpMap(`plugin-${plugin}-`))),
  ...updateJsonFile(path.join(process.env.APPDATA || '', 'Claude', 'claude_desktop_config.json'), 'Claude Desktop', editMcpMap('desktop-')),
  ...desktopExtensionManifests().flatMap(({ file, id }) => updateJsonFile(file, 'extension Desktop', editExtensionManifest(id))),
];

const verb = UNDO ? 'débranché' : 'branché';
console.log(report.length ? report.map((line) => `  ${verb} : ${line}`).join('\n') : '  rien à changer (déjà à jour)');
console.log(DRY_RUN ? '\n(simulation : aucun fichier modifié)' : `\n${report.length} serveur(s) ${verb}(s). Sauvegardes : ${BACKUP_DIR}`);
console.log('Effet : nouvelles sessions Claude Code ; redémarrer Claude Desktop.');
