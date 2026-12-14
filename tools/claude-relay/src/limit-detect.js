// Détection de la limite d'usage de l'abonnement Claude dans les réponses Anthropic.

const UNIFIED_PREFIX = 'anthropic-ratelimit-unified-';
const LIMIT_MESSAGE_RE = /usage limit|limit will reset|out of (extra )?usage|weekly limit|session limit/i;

function header(headers, name) {
  const value = headers[name.toLowerCase()];
  return Array.isArray(value) ? value[0] : value;
}

function parseEpoch(value) {
  if (value == null || value === '') return null;
  const n = Number(value);
  if (Number.isFinite(n) && n > 0) return n < 1e12 ? n * 1000 : n; // secondes ou ms
  const date = Date.parse(value);
  return Number.isNaN(date) ? null : date;
}

function extractMessage(bodyText) {
  try {
    const body = JSON.parse(bodyText);
    return body?.error?.message || '';
  } catch {
    return typeof bodyText === 'string' ? bodyText.slice(0, 500) : '';
  }
}

/** true si la réponse 429 correspond à la limite de l'abonnement (5h / hebdo…). */
export function isUsageLimitResponse(status, headers, bodyText) {
  if (status !== 429) return false;
  const unified = header(headers, `${UNIFIED_PREFIX}status`);
  if (unified === 'rejected' || rejectedWindowResets(headers).length > 0) return true;
  // Quota "unified" présent mais non rejeté : 429 transitoire, Claude Code réessaie seul.
  if (unified) return false;
  return LIMIT_MESSAGE_RE.test(extractMessage(bodyText));
}

// "overage" (crédits d'usage supplémentaire) est souvent "rejected" en permanence : ce n'est pas une fenêtre.
const NON_WINDOW_STATUSES = new Set(['overage']);

function rejectedWindowResets(headers) {
  const resets = [];
  for (const [key, value] of Object.entries(headers)) {
    const match = key.toLowerCase().match(/^anthropic-ratelimit-unified-(.+)-status$/);
    if (!match || value !== 'rejected' || NON_WINDOW_STATUSES.has(match[1])) continue;
    const reset = parseEpoch(header(headers, `${UNIFIED_PREFIX}${match[1]}-reset`));
    if (reset) resets.push(reset);
  }
  return resets;
}

/** Heure (ms epoch) à laquelle Claude redevient disponible. */
export function resetTimeFrom(headers, bodyText, now = Date.now(), defaultMinutes = 30) {
  const windowResets = rejectedWindowResets(headers).filter((t) => t > now);
  if (windowResets.length) return Math.max(...windowResets);

  // L'en-tête "unified-reset" figure sur toutes les réponses : ne s'y fier que si le statut est rejeté.
  if (header(headers, `${UNIFIED_PREFIX}status`) === 'rejected') {
    const unified = parseEpoch(header(headers, `${UNIFIED_PREFIX}reset`));
    if (unified && unified > now) return unified;
  }

  const pipeEpoch = extractMessage(bodyText).match(/\|(\d{10,13})\b/);
  const fromMessage = pipeEpoch ? parseEpoch(pipeEpoch[1]) : null;
  if (fromMessage && fromMessage > now) return fromMessage;

  const retryAfter = Number(header(headers, 'retry-after'));
  if (Number.isFinite(retryAfter) && retryAfter > 0) return now + retryAfter * 1000;

  return now + defaultMinutes * 60 * 1000;
}

/** Statut "unified" d'une réponse réussie : 'allowed' | 'allowed_warning' | null. */
export function unifiedStatus(headers) {
  return header(headers, `${UNIFIED_PREFIX}status`) || null;
}

/** Sous-ensemble non sensible des en-têtes de quota, pour le diagnostic. */
export function quotaHeaders(headers) {
  return Object.fromEntries(
    Object.entries(headers).filter(([k]) => {
      const key = k.toLowerCase();
      return key.startsWith(UNIFIED_PREFIX) || key === 'retry-after' || key.startsWith('anthropic-ratelimit-');
    }),
  );
}
