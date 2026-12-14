// Nettoyage des JSON Schemas d'outils pour les providers OpenAI-compatibles.

const ALWAYS_DROP = new Set(['$schema', '$id', '$comment']);
// Mots-clés refusés par les implémentations strictes (ex. Gemini OpenAI-compat).
const STRICT_DROP = new Set([
  'additionalProperties',
  'propertyNames',
  'patternProperties',
  'exclusiveMinimum',
  'exclusiveMaximum',
  'examples',
  'default',
  'title',
  'minLength',
  'maxLength',
  'pattern',
]);
const STRICT_STRING_FORMATS = new Set(['enum', 'date-time']);

function sanitizeNode(node, strict) {
  if (Array.isArray(node)) return node.map((n) => sanitizeNode(n, strict));
  if (!node || typeof node !== 'object') return node;
  const out = {};
  for (const [key, value] of Object.entries(node)) {
    if (ALWAYS_DROP.has(key)) continue;
    if (strict && STRICT_DROP.has(key)) continue;
    if (strict && key === 'format' && !STRICT_STRING_FORMATS.has(value)) continue;
    if (strict && key === 'const') {
      out.enum = [value];
      continue;
    }
    // "properties" est une map nom -> schéma : on nettoie les valeurs, pas les clés
    out[key] =
      key === 'properties' && value && typeof value === 'object'
        ? Object.fromEntries(Object.entries(value).map(([k, v]) => [k, sanitizeNode(v, strict)]))
        : sanitizeNode(value, strict);
  }
  return out;
}

export function sanitizeSchema(schema, { strict = false } = {}) {
  const cleaned = sanitizeNode(schema || {}, strict);
  return { type: 'object', properties: {}, ...cleaned };
}
