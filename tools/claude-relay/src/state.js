import { readFileSync, writeFileSync, mkdirSync, existsSync, renameSync } from 'node:fs';
import { join } from 'node:path';

export const MODES = Object.freeze(['auto', 'fallback', 'anthropic']);
const MAX_EVENTS = 50;

const INITIAL_STATE = Object.freeze({
  mode: 'auto',
  blockedUntil: null,
  blockedSince: null,
  blockReason: null,
  fallbackRequests: 0,
  lastFallback: null,
  events: [],
});

/** Faut-il servir cette requête via les LLM gratuits ? */
export function shouldUseFallback(state, now = Date.now()) {
  if (state.mode === 'fallback') return true;
  if (state.mode === 'anthropic') return false;
  return Boolean(state.blockedUntil && now < state.blockedUntil);
}

function withEvent(state, type, details) {
  const event = { at: new Date().toISOString(), type, ...details };
  return { ...state, events: [...state.events, event].slice(-MAX_EVENTS) };
}

export function markBlocked(state, { until, reason }) {
  const alreadyBlocked = Boolean(state.blockedUntil);
  const next = {
    ...state,
    blockedUntil: until,
    blockedSince: alreadyBlocked ? state.blockedSince : Date.now(),
    blockReason: reason,
  };
  return withEvent(next, alreadyBlocked ? 'block-extended' : 'blocked', {
    until: new Date(until).toISOString(),
    reason,
  });
}

export function markAvailable(state) {
  if (!state.blockedUntil) return state;
  const next = { ...state, blockedUntil: null, blockedSince: null, blockReason: null };
  return withEvent(next, 'claude-back', { fallbackRequests: state.fallbackRequests });
}

export function recordFallback(state, { provider, model }) {
  return {
    ...state,
    fallbackRequests: state.fallbackRequests + 1,
    lastFallback: { at: new Date().toISOString(), provider, model },
  };
}

export function setMode(state, mode) {
  if (!MODES.includes(mode)) throw new Error(`mode invalide : ${mode} (attendu : ${MODES.join(', ')})`);
  return withEvent({ ...state, mode }, 'mode', { mode });
}

/** Store persistant (~/.claude-relay/state.json) qui remplace l'état à chaque mise à jour. */
export function createStateStore(dataDir) {
  const file = join(dataDir, 'state.json');
  mkdirSync(dataDir, { recursive: true });
  let current = load(file);

  return {
    get: () => current,
    update(fn) {
      const next = Object.freeze(fn(current));
      if (next !== current) {
        current = next;
        persist(file, current);
      }
      return current;
    },
  };
}

function load(file) {
  if (!existsSync(file)) return INITIAL_STATE;
  try {
    return Object.freeze({ ...INITIAL_STATE, ...JSON.parse(readFileSync(file, 'utf8')) });
  } catch {
    return INITIAL_STATE;
  }
}

function persist(file, state) {
  const tmp = `${file}.tmp`;
  try {
    writeFileSync(tmp, JSON.stringify(state, null, 2));
    renameSync(tmp, file);
  } catch {
    // persistance best effort : l'état en mémoire reste la source de vérité
  }
}
