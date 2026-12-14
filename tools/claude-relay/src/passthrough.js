// Transmission transparente vers l'API Anthropic (les requêtes de Claude Code ne sont pas modifiées).
import https from 'node:https';
import http from 'node:http';
import net from 'node:net';
import tls from 'node:tls';
import { pipeline } from 'node:stream';
import { gunzipSync, brotliDecompressSync, inflateSync } from 'node:zlib';

const HOP_BY_HOP = new Set([
  'host',
  'connection',
  'keep-alive',
  'proxy-connection',
  'proxy-authorization',
  'transfer-encoding',
  'upgrade',
  'te',
  'trailer',
]);

function forwardHeaders(headers, { dropLength }) {
  return Object.fromEntries(
    Object.entries(headers).filter(([k]) => !HOP_BY_HOP.has(k) && !(dropLength && k === 'content-length')),
  );
}

/** URL upstream d'un chemin client. `//hote`, `/\\hote` ou une URL absolue changeraient de serveur : refusés. */
function upstreamUrl(path, upstream) {
  const url = new URL(path, upstream);
  if (url.origin !== new URL(upstream).origin) throw new Error('chemin hors de l\'upstream');
  return url;
}

/**
 * Envoie une requête à l'upstream Anthropic.
 * @param {object} opts
 * @param {Buffer|import('node:stream').Readable} opts.body Buffer (corps connu) ou flux à relayer
 * @returns {Promise<http.IncomingMessage>}
 */
export function requestUpstream({ upstream, method, path, headers, body, clientRes }) {
  const url = upstreamUrl(path, upstream);
  const isBuffer = Buffer.isBuffer(body);
  const outHeaders = {
    ...forwardHeaders(headers, { dropLength: isBuffer }),
    host: url.host,
    ...(isBuffer ? { 'content-length': String(body.length) } : {}),
  };
  const transport = url.protocol === 'http:' ? http : https;
  return new Promise((resolve, reject) => {
    const upstreamReq = transport.request(url, { method, headers: outHeaders }, resolve);
    upstreamReq.on('error', reject);
    clientRes?.once('close', () => {
      if (!clientRes.writableFinished) upstreamReq.destroy();
    });
    if (isBuffer) upstreamReq.end(body);
    else if (body) body.pipe(upstreamReq);
    else upstreamReq.end();
  });
}

/** Relaie la réponse upstream telle quelle au client (coupure upstream => coupure client). */
export function pipeResponse(upstreamRes, clientRes) {
  clientRes.writeHead(upstreamRes.statusCode, forwardHeaders(upstreamRes.headers, { dropLength: false }));
  pipeline(upstreamRes, clientRes, (err) => {
    if (err && !clientRes.destroyed) clientRes.destroy(err);
  });
}

/** Lit entièrement une réponse upstream (décompressée) — pour les erreurs à inspecter. */
export async function readUpstreamBody(upstreamRes) {
  const chunks = [];
  for await (const chunk of upstreamRes) chunks.push(chunk);
  const raw = Buffer.concat(chunks);
  return { raw, text: decode(raw, upstreamRes.headers['content-encoding']) };
}

function decode(raw, encoding) {
  try {
    if (encoding === 'gzip') return gunzipSync(raw).toString('utf8');
    if (encoding === 'br') return brotliDecompressSync(raw).toString('utf8');
    if (encoding === 'deflate') return inflateSync(raw).toString('utf8');
  } catch {
    // corps non décodable : on renvoie la version brute
  }
  return raw.toString('utf8');
}

/** Tunnel brut pour les connexions "Upgrade" (WebSocket) vers l'upstream. */
export function tunnelUpgrade(req, clientSocket, head, upstream) {
  const url = upstreamUrl(req.url, upstream);
  const secure = url.protocol === 'https:';
  const port = Number(url.port) || (secure ? 443 : 80);
  const upstreamSocket = secure
    ? tls.connect({ host: url.hostname, port, servername: url.hostname })
    : net.connect({ host: url.hostname, port });
  const destroyBoth = () => {
    clientSocket.destroy();
    upstreamSocket.destroy();
  };
  upstreamSocket.once(secure ? 'secureConnect' : 'connect', () => {
    const headers = { ...req.headers, host: url.host };
    const lines = Object.entries(headers).flatMap(([k, v]) => (Array.isArray(v) ? v : [v]).map((x) => `${k}: ${x}`));
    upstreamSocket.write(`${req.method} ${url.pathname}${url.search} HTTP/1.1\r\n${lines.join('\r\n')}\r\n\r\n`);
    if (head?.length) upstreamSocket.write(head);
    upstreamSocket.pipe(clientSocket);
    clientSocket.pipe(upstreamSocket);
  });
  upstreamSocket.on('error', destroyBoth);
  clientSocket.on('error', destroyBoth);
  upstreamSocket.on('close', () => clientSocket.destroy());
  clientSocket.on('close', () => upstreamSocket.destroy());
}

/** Renvoie au client une réponse déjà lue (corps brut, en-têtes d'origine). */
export function replayResponse(upstreamRes, raw, clientRes) {
  clientRes.writeHead(upstreamRes.statusCode, forwardHeaders(upstreamRes.headers, { dropLength: true }));
  clientRes.end(raw);
}
