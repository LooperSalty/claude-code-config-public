// Utilitaires Server-Sent Events.

export function sseEvent(type, data) {
  return `event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`;
}

/** Émis par readOpenAISse quand le provider signale la fin du flux ("data: [DONE]"). */
export const SSE_DONE = Symbol('done');
const DONE = SSE_DONE;

/**
 * Lit un flux SSE OpenAI (ReadableStream web) et produit les objets JSON des lignes "data:",
 * puis SSE_DONE si le flux s'est terminé proprement. Lève une erreur si le provider envoie { error }.
 */
export async function* readOpenAISse(stream) {
  const decoder = new TextDecoder();
  let buffer = '';
  for await (const chunk of stream) {
    buffer += decoder.decode(chunk, { stream: true });
    let newline;
    while ((newline = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, newline).replace(/\r$/, '');
      buffer = buffer.slice(newline + 1);
      const parsed = parseLine(line);
      if (parsed === DONE) {
        yield DONE;
        return;
      }
      if (parsed) yield parsed;
    }
  }
  const tail = parseLine(buffer.trim());
  if (tail) yield tail;
}

function parseLine(line) {
  if (!line.startsWith('data:')) return null;
  const payload = line.slice(5).trim();
  if (!payload) return null;
  if (payload === '[DONE]') return DONE;
  let json;
  try {
    json = JSON.parse(payload);
  } catch {
    return null; // ligne partielle ou commentaire exotique : ignorée
  }
  if (json.error) {
    const message = typeof json.error === 'string' ? json.error : json.error.message || JSON.stringify(json.error);
    throw Object.assign(new Error(`erreur provider en streaming : ${message}`), { retryable: true });
  }
  return json;
}
