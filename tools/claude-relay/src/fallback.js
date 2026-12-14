// Sert une requête Anthropic via la chaîne de LLM gratuits, avec bascule entre providers.
import { toOpenAIRequest } from './to-openai.js';
import { createStreamTranslator, completionToMessage } from './from-openai.js';
import { readOpenAISse, SSE_DONE } from './sse.js';
import { info, warn } from './log.js';

const SSE_HEADERS = {
  'content-type': 'text/event-stream; charset=utf-8',
  'cache-control': 'no-cache',
  connection: 'keep-alive',
};
const AUTH_FAILURE_COOLDOWN_S = 600;
const SERVER_ERROR_COOLDOWN_S = 30;
const STREAM_IDLE_TIMEOUT_MS = 120_000;

/** Disponibilité des providers : clé "provider/modèle" -> timestamp de fin de pause. */
export function createCooldowns() {
  const until = new Map();
  return {
    isCooling: (key, now = Date.now()) => (until.get(key) || 0) > now,
    pause: (key, seconds) => until.set(key, Date.now() + seconds * 1000),
    snapshot: () => Object.fromEntries([...until].filter(([, t]) => t > Date.now())),
  };
}

export function pickChain(config, model) {
  const fast = /haiku/i.test(model || '') ? config.chains.fast || [] : [];
  return [...fast, ...(config.chains.main || [])];
}

function stepKey(step) {
  return `${step.provider}/${step.model}`;
}

// 400/413/422 dépendent de la requête (trop longue, schéma refusé…), pas du provider : pas de pause.
const REQUEST_SPECIFIC_STATUSES = new Set([400, 413, 422]);

function cooldownFor(status, headers, config) {
  if (status === 429) return Number(headers.get('retry-after')) || config.providerCooldownSeconds;
  if (status === 401 || status === 403 || status === 404) return AUTH_FAILURE_COOLDOWN_S;
  if (REQUEST_SPECIFIC_STATUSES.has(status)) return 0;
  return SERVER_ERROR_COOLDOWN_S;
}

function estimateTokens(body) {
  return Math.ceil(JSON.stringify(body).length / 4);
}

async function callProvider({ provider, body, clientRes, timeoutMs }) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new Error('timeout provider')), timeoutMs);
  const onClientClose = () => controller.abort(new Error('client déconnecté'));
  clientRes.once('close', onClientClose);
  const cleanup = () => {
    clearTimeout(timer);
    clientRes.off('close', onClientClose);
  };
  try {
    const response = await fetch(`${provider.baseUrl}/chat/completions`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        ...(provider.apiKey ? { authorization: `Bearer ${provider.apiKey}` } : {}),
        ...(provider.name === 'openrouter' ? { 'x-title': 'claude-relay' } : {}),
      },
      body: JSON.stringify(body),
      signal: controller.signal,
    });
    // Le délai global reste actif jusqu'à la lecture du corps ; en streaming, le délai
    // d'inactivité prend le relais (clearDeadline).
    return { response, controller, cleanup, clearDeadline: () => clearTimeout(timer) };
  } catch (err) {
    cleanup();
    throw err;
  }
}

async function pipeStream({ response, controller, clientRes, translator }) {
  let idle = setTimeout(() => controller.abort(new Error('flux inactif')), STREAM_IDLE_TIMEOUT_MS);
  const write = (text) => {
    if (!text) return;
    if (!clientRes.headersSent) clientRes.writeHead(200, SSE_HEADERS);
    clientRes.write(text);
  };
  let sawDone = false;
  try {
    for await (const chunk of readOpenAISse(response.body)) {
      clearTimeout(idle);
      idle = setTimeout(() => controller.abort(new Error('flux inactif')), STREAM_IDLE_TIMEOUT_MS);
      if (chunk === SSE_DONE) sawDone = true;
      else write(translator.push(chunk));
    }
    write(translator.finish({ complete: sawDone }));
    clientRes.end();
  } finally {
    clearTimeout(idle);
  }
}

function sendStreamError(clientRes, err) {
  const event = `event: error\ndata: ${JSON.stringify({
    type: 'error',
    error: { type: 'api_error', message: `claude-relay : ${err.message}` },
  })}\n\n`;
  if (!clientRes.writableEnded) clientRes.end(event);
}

async function tryStep({ step, provider, req, clientRes, config }) {
  const label = stepKey(step);
  const { body, names } = toOpenAIRequest(req, {
    step,
    provider,
    maxDescriptionChars: config.maxToolDescriptionChars,
    stream: Boolean(req.stream),
  });
  const timeoutMs = (config.providerTimeoutSeconds || 180) * 1000;
  const { response, controller, cleanup, clearDeadline } = await callProvider({ provider, body, clientRes, timeoutMs });
  try {
    if (!response.ok) {
      const detail = (await response.text().catch(() => '')).slice(0, 400);
      return { ok: false, status: response.status, headers: response.headers, detail };
    }
    const common = {
      model: req.model,
      label,
      tagTemplate: config.relayTag,
      names,
      estimatedInputTokens: estimateTokens(body),
    };
    if (req.stream) {
      clearDeadline();
      const translator = createStreamTranslator(common);
      try {
        await pipeStream({ response, controller, clientRes, translator });
      } catch (err) {
        if (!translator.isCommitted()) throw err;
        warn(`flux interrompu après engagement (${label}) : ${err.message}`);
        sendStreamError(clientRes, err);
      }
    } else {
      const message = completionToMessage(await response.json(), common);
      clientRes.writeHead(200, { 'content-type': 'application/json' });
      clientRes.end(JSON.stringify(message));
    }
    return { ok: true };
  } finally {
    cleanup();
  }
}

/**
 * Parcourt la chaîne de providers jusqu'à ce que l'un réponde.
 * @returns {Promise<{provider: string, model: string}>} l'étape qui a servi la requête
 * @throws si aucun provider n'a pu répondre (aucun octet n'a alors été envoyé au client)
 */
export async function serveWithFallback({ req, clientRes, config, cooldowns }) {
  const failures = [];
  for (const step of pickChain(config, req.model)) {
    const provider = config.providers[step.provider];
    const key = stepKey(step);
    if (!provider?.enabled || cooldowns.isCooling(key)) continue;
    try {
      const result = await tryStep({ step, provider, req, clientRes, config });
      if (result.ok) {
        info(`relais servi par ${key}`, { requested: req.model, stream: Boolean(req.stream) });
        return { provider: step.provider, model: step.model };
      }
      cooldowns.pause(key, cooldownFor(result.status, result.headers, config));
      failures.push(`${key}: HTTP ${result.status}`);
      warn(`provider ${key} a échoué (HTTP ${result.status})`, { detail: result.detail });
    } catch (err) {
      if (clientRes.headersSent || clientRes.destroyed) throw err;
      cooldowns.pause(key, SERVER_ERROR_COOLDOWN_S);
      failures.push(`${key}: ${err.message}`);
      warn(`provider ${key} a échoué : ${err.message}`);
    }
  }
  throw new Error(`aucun modèle de secours disponible (${failures.join(' ; ') || 'aucun provider actif'})`);
}
