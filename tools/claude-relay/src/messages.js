// Gestion de POST /v1/messages : Claude d'abord, relais gratuit quand la limite est atteinte.
import { requestUpstream, pipeResponse, readUpstreamBody, replayResponse } from './passthrough.js';
import { isUsageLimitResponse, resetTimeFrom, unifiedStatus, quotaHeaders } from './limit-detect.js';
import { shouldUseFallback, markBlocked, markAvailable, recordFallback } from './state.js';
import { historyHasRelayContent, prepareForClaude } from './handoff.js';
import { serveWithFallback } from './fallback.js';
import { info, warn, error } from './log.js';

const MIXED_HISTORY_ERROR_RE = /thinking|signature|tool_use|tool_result/i;

function sendJsonError(res, status, type, message) {
  if (res.headersSent) {
    if (!res.writableEnded) res.end();
    return;
  }
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify({ type: 'error', error: { type, message } }));
}

async function tryFallback(ctx, body) {
  const { res, config, store, cooldowns } = ctx;
  try {
    const step = await serveWithFallback({ req: body, clientRes: res, config, cooldowns });
    store.update((s) => recordFallback(s, step));
    return true;
  } catch (err) {
    if (res.headersSent || res.destroyed) {
      warn(`relais interrompu : ${err.message}`);
      if (!res.writableEnded) res.end();
      return true;
    }
    error(err.message);
    return false;
  }
}

function payloadForClaude(raw, body) {
  if (!body || !historyHasRelayContent(body.messages)) return raw;
  return Buffer.from(JSON.stringify(prepareForClaude(body)));
}

async function handleLimit(ctx, upstreamRes, raw, text, body) {
  const { res, config, store } = ctx;
  const until = resetTimeFrom(upstreamRes.headers, text, Date.now(), config.defaultBlockMinutes);
  store.update((s) => markBlocked(s, { until, reason: 'limite d\'usage Claude' }));
  info(`limite Claude atteinte -> relais gratuit jusqu'à ${new Date(until).toLocaleString('fr-FR')}`, {
    quota: quotaHeaders(upstreamRes.headers),
  });
  if (body && (await tryFallback(ctx, body))) return;
  replayResponse(upstreamRes, raw, res);
}

/** Envoie la requête à Claude ; bascule sur le relais si la limite est atteinte. */
async function viaClaude(ctx, raw, body, { allowFallback }) {
  const { req, res, config, store } = ctx;
  const upstreamRes = await requestUpstream({
    upstream: config.anthropicUpstream,
    method: 'POST',
    path: req.url,
    headers: req.headers,
    body: payloadForClaude(raw, body),
    clientRes: res,
  });
  const status = upstreamRes.statusCode;

  if (status === 429 || (status === 400 && body && historyHasRelayContent(body.messages))) {
    const { raw: errRaw, text } = await readUpstreamBody(upstreamRes);
    if (status === 429) warn('429 reçu d\'Anthropic', { quota: quotaHeaders(upstreamRes.headers), body: text.slice(0, 300) });
    if (allowFallback && status === 429 && isUsageLimitResponse(status, upstreamRes.headers, text)) {
      return handleLimit(ctx, upstreamRes, errRaw, text, body);
    }
    // Seules les erreurs de validation liées à l'historique mixte sont reroutées : un
    // "prompt is too long" doit revenir à Claude Code pour qu'il compacte.
    if (allowFallback && status === 400 && MIXED_HISTORY_ERROR_RE.test(text)) {
      warn('Claude a refusé un historique mixte : ce tour passe par le relais', { body: text.slice(0, 300) });
      if (await tryFallback(ctx, body)) return;
    }
    return replayResponse(upstreamRes, errRaw, res);
  }

  if (process.env.CLAUDE_RELAY_DEBUG === '1') info(`réponse Claude ${status}`, { quota: quotaHeaders(upstreamRes.headers) });
  if (status < 400 && store.get().blockedUntil) {
    store.update((s) => markAvailable(s));
    info('Claude est de retour : fin du relais', { unified: unifiedStatus(upstreamRes.headers) });
  }
  return pipeResponse(upstreamRes, res);
}

export async function handleMessages(ctx, raw) {
  const { res, store } = ctx;
  let body = null;
  try {
    body = JSON.parse(raw.toString('utf8'));
  } catch {
    // corps illisible : on laisse Anthropic répondre
  }
  if (body && process.env.CLAUDE_RELAY_DEBUG === '1') debugSummary(body);

  if (body && shouldUseFallback(store.get())) {
    if (await tryFallback(ctx, body)) return;
    info('relais indisponible : tentative directe auprès de Claude');
    return viaClaude(ctx, raw, body, { allowFallback: false }).catch((err) =>
      sendJsonError(res, 529, 'overloaded_error', `claude-relay : ${err.message}`),
    );
  }

  try {
    await viaClaude(ctx, raw, body, { allowFallback: store.get().mode !== 'anthropic' });
  } catch (err) {
    error(`upstream Anthropic injoignable : ${err.message}`);
    sendJsonError(res, 529, 'overloaded_error', `claude-relay : Anthropic injoignable (${err.message})`);
  }
}

function debugSummary(body) {
  const tools = body.tools || [];
  info('requête /v1/messages', {
    model: body.model,
    stream: body.stream,
    messages: body.messages?.length,
    tools: tools.length,
    deferred: tools.filter((t) => t.defer_loading).length,
    serverTools: tools.filter((t) => !t.input_schema).map((t) => t.type || t.name),
    thinking: body.thinking?.type,
    keys: Object.keys(body),
  });
}

/** count_tokens : estimation locale quand Claude est indisponible. */
export function estimateCountTokens(raw) {
  try {
    const body = JSON.parse(raw.toString('utf8'));
    const size = JSON.stringify({ s: body.system, m: body.messages, t: body.tools }).length;
    return { input_tokens: Math.ceil(size / 4) };
  } catch {
    return { input_tokens: Math.ceil(raw.length / 4) };
  }
}
