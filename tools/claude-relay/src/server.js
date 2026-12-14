// claude-relay : proxy local entre Claude Code et l'API Anthropic.
import http from 'node:http';
import { pathToFileURL } from 'node:url';
import { loadConfig } from './config.js';
import { createStateStore, shouldUseFallback, setMode, markAvailable, MODES } from './state.js';
import { createCooldowns } from './fallback.js';
import { handleMessages, estimateCountTokens } from './messages.js';
import { requestUpstream, pipeResponse, tunnelUpgrade } from './passthrough.js';
import { initLog, info, error } from './log.js';

const MAX_BODY_BYTES = 64 * 1024 * 1024;

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        reject(new Error('corps de requête trop volumineux'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

function sendJson(res, status, data) {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(data, null, 2));
}

export function statusReport(config, store, cooldowns) {
  const state = store.get();
  return {
    relayActive: shouldUseFallback(state),
    mode: state.mode,
    blockedUntil: state.blockedUntil ? new Date(state.blockedUntil).toISOString() : null,
    fallbackRequests: state.fallbackRequests,
    lastFallback: state.lastFallback,
    providers: Object.fromEntries(
      Object.values(config.providers).map((p) => [p.name, p.enabled ? 'actif' : `inactif (clé ${p.apiKeyEnv} absente)`]),
    ),
    coolingDown: cooldowns.snapshot(),
    recentEvents: state.events.slice(-10),
  };
}

function handleControl(req, res, ctx) {
  const { config, store, cooldowns } = ctx;
  const path = new URL(req.url, 'http://relay').pathname;
  if (path === '/relay/health') return sendJson(res, 200, { ok: true, pid: process.pid });
  if (path === '/relay/status') return sendJson(res, 200, statusReport(config, store, cooldowns));
  if (req.method === 'POST' && path.startsWith('/relay/mode/')) {
    const mode = path.slice('/relay/mode/'.length);
    if (!MODES.includes(mode)) return sendJson(res, 400, { error: `mode attendu : ${MODES.join(', ')}` });
    store.update((s) => setMode(s, mode));
    info(`mode forcé : ${mode}`);
    return sendJson(res, 200, statusReport(config, store, cooldowns));
  }
  if (req.method === 'POST' && path === '/relay/shutdown') {
    info('arrêt demandé via /relay/shutdown');
    sendJson(res, 200, { ok: true });
    setTimeout(() => process.exit(0), 100);
    return undefined;
  }
  if (req.method === 'POST' && path === '/relay/reset') {
    store.update((s) => markAvailable(s));
    return sendJson(res, 200, statusReport(config, store, cooldowns));
  }
  return sendJson(res, 404, { error: 'route inconnue' });
}

export const CONTROL_HEADER = 'x-claude-relay';

/**
 * Le relais n'accepte que des clients locaux non-navigateurs : pas d'en-tête Origin (requêtes
 * cross-site) ni Sec-Fetch-Site (images, liens), chemin simple (pas de `//hote`), Host local (anti DNS-rebinding), en-tête dédié pour les routes de contrôle POST.
 */
export function rejectReason(req) {
  const fetchSite = req.headers['sec-fetch-site'];
  // `none` = adresse tapée à la main (ex. /relay/status) : une page web ne peut pas l'envoyer.
  if (req.headers.origin || (fetchSite && fetchSite !== 'none')) return 'requêtes de navigateur refusées';
  if (!/^\/(?![/\\])/.test(req.url)) return 'chemin non autorisé';
  const port = req.socket.localPort;
  const allowedHosts = [`127.0.0.1:${port}`, `localhost:${port}`, `[::1]:${port}`];
  if (!allowedHosts.includes(String(req.headers.host).toLowerCase())) return 'hôte non autorisé';
  const isControlPost = req.method !== 'GET' && new URL(req.url, 'http://relay').pathname.startsWith('/relay/');
  if (isControlPost && req.headers[CONTROL_HEADER] !== '1') return `en-tête ${CONTROL_HEADER} manquant`;
  return null;
}

async function route(req, res, deps) {
  const ctx = { ...deps, req, res };
  const rejected = rejectReason(req);
  if (rejected) return sendJson(res, 403, { type: 'error', error: { type: 'permission_error', message: `claude-relay : ${rejected}` } });
  const path = new URL(req.url, 'http://relay').pathname;
  if (path.startsWith('/relay/')) return handleControl(req, res, ctx);

  if (req.method === 'POST' && path === '/v1/messages') {
    return handleMessages(ctx, await readBody(req));
  }
  if (req.method === 'POST' && path === '/v1/messages/count_tokens' && shouldUseFallback(deps.store.get())) {
    return sendJson(res, 200, estimateCountTokens(await readBody(req)));
  }
  // Tout le reste (OAuth, profil, modèles, count_tokens…) passe tel quel.
  const upstreamRes = await requestUpstream({
    upstream: deps.config.anthropicUpstream,
    method: req.method,
    path: req.url,
    headers: req.headers,
    body: req.method === 'GET' || req.method === 'HEAD' ? null : req,
    clientRes: res,
  });
  pipeResponse(upstreamRes, res);
}

export function createRelayServer(config = loadConfig()) {
  const deps = { config, store: createStateStore(config.dataDir), cooldowns: createCooldowns() };
  const server = http.createServer((req, res) => {
    route(req, res, deps).catch((err) => {
      error(`erreur sur ${req.method} ${req.url} : ${err.message}`);
      if (!res.headersSent) {
        sendJson(res, 502, { type: 'error', error: { type: 'api_error', message: `claude-relay : ${err.message}` } });
      } else if (!res.writableEnded) {
        res.end();
      }
    });
  });
  server.on('upgrade', (req, socket, head) => {
    if (rejectReason(req)) return socket.destroy();
    return tunnelUpgrade(req, socket, head, config.anthropicUpstream);
  });
  server.requestTimeout = 0; // les générations longues ne doivent pas être coupées
  server.headersTimeout = 60_000;
  return { server, deps };
}

export function main() {
  const config = loadConfig();
  initLog(config.dataDir);
  process.on('uncaughtException', (err) => error(`exception non gérée : ${err.stack || err.message}`));
  process.on('unhandledRejection', (err) => error(`promesse rejetée : ${err?.stack || err}`));
  const { server } = createRelayServer(config);
  server.on('error', (err) => {
    error(`impossible d'écouter sur ${config.host}:${config.port} : ${err.message}`);
    process.exit(1);
  });
  server.listen(config.port, config.host, () => {
    const active = Object.values(config.providers).filter((p) => p.enabled).map((p) => p.name);
    info(`claude-relay prêt sur http://${config.host}:${config.port}`, { providersActifs: active });
  });
}

if (import.meta.url === pathToFileURL(process.argv[1] || '').href) main();
