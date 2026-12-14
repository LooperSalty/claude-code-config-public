// Vérifie que chaque modèle de secours configuré répond (avec appel d'outil).

const PROBE = {
  messages: [{ role: 'user', content: 'Quelle heure est-il à Paris ? Utilise l\'outil.' }],
  tools: [
    {
      type: 'function',
      function: {
        name: 'get_time',
        description: 'Heure actuelle dans une ville',
        parameters: { type: 'object', properties: { city: { type: 'string' } }, required: ['city'] },
      },
    },
  ],
  max_tokens: 200,
};

async function probe(provider, step) {
  const started = Date.now();
  try {
    const res = await fetch(`${provider.baseUrl}/chat/completions`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        ...(provider.apiKey ? { authorization: `Bearer ${provider.apiKey}` } : {}),
      },
      body: JSON.stringify({ ...PROBE, model: step.model }),
      signal: AbortSignal.timeout(60_000),
    });
    const ms = Date.now() - started;
    if (!res.ok) return { ok: false, detail: `HTTP ${res.status} ${(await res.text()).slice(0, 120)}`, ms };
    const json = await res.json();
    const toolCall = json.choices?.[0]?.message?.tool_calls?.[0];
    return toolCall
      ? { ok: true, detail: `outil appelé (${toolCall.function?.name})`, ms }
      : { ok: true, detail: 'répond, mais sans appel d\'outil', ms };
  } catch (err) {
    return { ok: false, detail: err.message, ms: Date.now() - started };
  }
}

export async function checkProviders(config) {
  const seen = new Set();
  const steps = Object.values(config.chains)
    .flat()
    .filter((step) => {
      const key = `${step.provider}/${step.model}`;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });
  // Séquentiel : certains providers gratuits refusent les requêtes concurrentes.
  const results = [];
  for (const step of steps) {
    const provider = config.providers[step.provider];
    const key = `${step.provider}/${step.model}`;
    results.push(
      provider.enabled
        ? { key, ...(await probe(provider, step)) }
        : { key, ok: null, detail: `clé ${provider.apiKeyEnv} absente` },
    );
  }
  return results;
}
