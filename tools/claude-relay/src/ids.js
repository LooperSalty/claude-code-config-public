import { createHash, randomBytes } from 'node:crypto';

const BASE62 = '0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ';
const MAX_TOOL_NAME = 64;
const VALID_TOOL_NAME = /^[a-zA-Z0-9_-]{1,64}$/;

export const RELAY_TOOL_ID_PREFIX = 'toolu_relay_';

function base62(bytes, length) {
  let out = '';
  for (let i = 0; i < length; i += 1) out += BASE62[bytes[i] % 62];
  return out;
}

/**
 * Id d'appel d'outil compatible avec tous les providers (9 caractères alphanumériques,
 * contrainte la plus stricte : Mistral). Déterministe pour garder l'appariement
 * tool_call <-> tool_result d'une requête à l'autre.
 */
export function providerToolId(anthropicId) {
  return base62(createHash('sha256').update(String(anthropicId)).digest(), 9);
}

/** Nouvel id Anthropic pour un tool_use produit par un modèle de secours. */
export function newRelayToolId() {
  return RELAY_TOOL_ID_PREFIX + base62(randomBytes(22), 22);
}

export function newMessageId() {
  return `msg_relay_${base62(randomBytes(22), 22)}`;
}

/**
 * Table de correspondance des noms d'outils : les providers OpenAI limitent à 64
 * caractères [a-zA-Z0-9_-]. Les noms MCP trop longs sont raccourcis de façon stable.
 */
export function createToolNameMap() {
  const toProvider = new Map();
  const toAnthropic = new Map();
  return {
    encode(name) {
      if (toProvider.has(name)) return toProvider.get(name);
      let encoded = name;
      if (!VALID_TOOL_NAME.test(name)) {
        const hash = base62(createHash('sha256').update(name).digest(), 8);
        const safe = name.replace(/[^a-zA-Z0-9_-]/g, '_');
        encoded = `${safe.slice(0, MAX_TOOL_NAME - hash.length - 1)}_${hash}`;
      }
      toProvider.set(name, encoded);
      toAnthropic.set(encoded, name);
      return encoded;
    },
    decode(encoded) {
      return toAnthropic.get(encoded) ?? encoded;
    },
  };
}
